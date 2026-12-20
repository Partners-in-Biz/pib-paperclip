/**
 * PAR-20676 (plan PAR-20665 rev 2, section a): pen names on a real Postgres with the host's SQL rules. Covers the
 * 0005 backfill (exact matches only), read-time authors, the authorName rule on linked books, name_taken, the rename
 * cache, the profile money (per currency, 90-day text boundary, campaign spend apart, unattributed rows), the old insert
 * on the new schema, and every runtime statement through the sql-guard copy. CI sets BOOKS_REQUIRE_PG
 * (pib-plugins-ci.yml), so this file fails there instead of skipping without embedded Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { runFor } from "@partnersinbiz/pib-plugin-kit/access-testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { getBook, listBooks, penNameProfile, searchBooks } from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, migrationSql, startPg, type PgHarness } from "./helpers/pg.js";
import { splitSqlStatements, validateRuntimeExecute, validateRuntimeQuery } from "./helpers/sql-guard.js";

const available = await embeddedAvailable();
const N = NAMESPACE;
const CO = "co-1";
const CO2 = "co-2";
const OWNER = "user-owner";

describe("embedded Postgres is there when CI needs it", () => {
  it.runIf(Boolean(process.env.BOOKS_REQUIRE_PG))("has embedded Postgres when it is required", () => expect(available).toBe(true));
});

type Q = <T = Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<T[]>;
const query = (pg: PgHarness): Q => async (sql, values = []) => (await pg.client.query(sql, values)).rows as never;

const imprint = (q: Q, id: string, co: string, penName: string, createdAt: string, bio = "") =>
  q(`INSERT INTO ${N}.imprints (id, company_id, name, pen_name, bio, created_at) VALUES ($1, $2, $3, $4, $5, $6)`, [id, co, `Imprint ${id}`, penName, bio, createdAt]);
const rawBook = (q: Q, id: string, co: string, imprintId: string | null, authorName: string) =>
  q(`INSERT INTO ${N}.books (id, company_id, imprint_id, title, author_name) VALUES ($1, $2, $3, $4, $5)`, [id, co, imprintId, `Book ${id}`, authorName]);
const bookRow = async (q: Q, id: string) => (await q<{ pen_name_id: string | null; author_name: string }>(`SELECT pen_name_id, author_name FROM ${N}.books WHERE id = $1`, [id]))[0]!;

describe.skipIf(!available)("0005_pen_names backfill (exact matches only)", () => {
  let pg: PgHarness;
  let q: Q;
  beforeAll(async () => {
    pg = await startPg({ upTo: 4 });
    q = query(pg);
    await imprint(q, "imp-a", CO, "Jane Doe", "2026-01-01T00:00:00Z", "Jane writes cosy mysteries.");
    await imprint(q, "imp-b", CO, "  jane DOE ", "2026-02-01T00:00:00Z");
    await imprint(q, "imp-c", CO, "", "2026-03-01T00:00:00Z");
    await imprint(q, "imp-z", CO2, "Jane Doe", "2026-01-01T00:00:00Z");
    await rawBook(q, "b-blank", CO, "imp-a", "");
    await rawBook(q, "b-padded", CO, "imp-b", " JANE doe  ");
    await rawBook(q, "b-mismatch", CO, "imp-a", "Someone Else");
    await rawBook(q, "b-noimp-one", CO, null, " jane doe");
    await rawBook(q, "b-noimp-none", CO, null, "Nobody");
    await rawBook(q, "b-noimp-blank", CO, null, "");
    await rawBook(q, "b-other-co", CO2, null, "Jane Doe");
    await pg.migrate("0005_pen_names.sql");
  }, 120_000);
  afterAll(async () => pg?.stop());

  it("two imprints with one pen name share one profile: the oldest imprint, its bio in bio_long, trimmed name", async () => {
    const rows = await q<{ id: string; company_id: string; imprint_id: string; name: string; bio_long: string; status: string }>(
      `SELECT id, company_id, imprint_id, name, bio_long, status FROM ${N}.pen_names ORDER BY company_id, id`,
    );
    expect(rows).toEqual([
      { id: "pn_imp-a", company_id: CO, imprint_id: "imp-a", name: "Jane Doe", bio_long: "Jane writes cosy mysteries.", status: "active" },
      { id: "pn_imp-z", company_id: CO2, imprint_id: "imp-z", name: "Jane Doe", bio_long: "", status: "active" },
    ]);
  });

  it("links blank and padded or cased authors by imprint, writes the cache only into blank authors, leaves a mismatch unlinked", async () => {
    expect(await bookRow(q, "b-blank")).toEqual({ pen_name_id: "pn_imp-a", author_name: "Jane Doe" });
    expect(await bookRow(q, "b-padded")).toEqual({ pen_name_id: "pn_imp-a", author_name: " JANE doe  " });
    expect(await bookRow(q, "b-mismatch")).toEqual({ pen_name_id: null, author_name: "Someone Else" });
  });

  it("no imprint: one match in the company links, no match or a blank author stays unlinked, never across companies", async () => {
    expect((await bookRow(q, "b-noimp-one")).pen_name_id).toBe("pn_imp-a");
    expect((await bookRow(q, "b-noimp-none")).pen_name_id).toBeNull();
    expect((await bookRow(q, "b-noimp-blank")).pen_name_id).toBeNull();
    expect((await bookRow(q, "b-other-co")).pen_name_id).toBe("pn_imp-z");
  });

  it("is idempotent: a second run changes nothing", async () => {
    const snapshot = async () => ({
      pens: await q(`SELECT * FROM ${N}.pen_names ORDER BY id`),
      books: await q(`SELECT id, pen_name_id, author_name FROM ${N}.books ORDER BY id`),
    });
    const before = await snapshot();
    await pg.migrate("0005_pen_names.sql");
    expect(await snapshot()).toEqual(before);
  });

  it("no imprint, two active matches: stays unlinked (backfill 3 needs exactly one)", async () => {
    // The unique index forbids two active names, so drop it for this case only and put it back afterwards.
    await q(`DROP INDEX ${N}.pen_names_active_name_uq`);
    await q(`INSERT INTO ${N}.pen_names (id, company_id, name) VALUES ('pn-dup', $1, 'JANE DOE')`, [CO]);
    await q(`UPDATE ${N}.books SET pen_name_id = NULL WHERE id = 'b-noimp-one'`);
    const backfill3 = splitSqlStatements(migrationSql("0005_pen_names.sql")).find((s) => /b\.imprint_id IS NULL/.test(s))!;
    await q(backfill3);
    expect((await bookRow(q, "b-noimp-one")).pen_name_id).toBeNull();
    await q(`UPDATE ${N}.pen_names SET status = 'archived' WHERE id = 'pn-dup'`);
    await q(backfill3);
    expect((await bookRow(q, "b-noimp-one")).pen_name_id).toBe("pn_imp-a");
    await pg.migrate("0005_pen_names.sql");
    expect((await q(`SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = 'pen_names_active_name_uq'`, [N])).length).toBe(1);
  });

  it("the old createBook insert (no pen_name_id) still runs on the new schema and reads back unlinked", async () => {
    await pg.ctx.db.execute(
      `INSERT INTO ${N}.books (id, company_id, imprint_id, series_id, series_order, title, subtitle, author_name, format, status, language,
         description_html, categories, keywords, trim_size, paper_stock, bleed, target_pages, list_price_cents, ebook_price_cents, currency,
         ai_disclosure, cover_asset_id, wrap_cover_asset_id, aplus_asset_ids, bundle_book_ids, asin, isbn, kdp_url, kdp_select_enrolled,
         canvas_board_id, project_id, pipeline_issue_ids, client_kind, client_ref, client_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,$16,$17,$18,$19,$20,$21,$22::jsonb,$23,$24,$25::jsonb,$26::jsonb,$27,$28,$29,$30,$31,$32,$33::jsonb,$34,$35,$36)`,
      ["b-old", CO, null, null, null, "Old Code Book", "", "Legacy Author", "fiction", "idea", "en", "", "[]", "[]", "6x9", "white", false, 160, 1299, 499, "USD", "{}", null, null, "[]", "[]", null, null, null, false, null, null, "[]", null, null, null],
    );
    const book = await getBook(pg.ctx, CO, "b-old");
    expect(book).toMatchObject({ penNameId: null, authorName: "Legacy Author" });
  });
});

describe.skipIf(!available)("pen names: actions, tools, read-time author and profile money", () => {
  let pg: PgHarness;
  let q: Q;
  let harness: ReturnType<typeof createTestHarness>;
  beforeAll(async () => {
    pg = await startPg();
    q = query(pg);
    harness = createTestHarness({ manifest });
    (harness.ctx as unknown as { db: unknown }).db = pg.ctx.db;
    await plugin.definition.setup(harness.ctx);
  }, 120_000);
  afterAll(async () => pg?.stop());
  beforeEach(async () => pg.reset());

  const act = <T = Record<string, any>>(key: string, params: Record<string, unknown>, companyId = CO) =>
    harness.performAction<T>(key, { companyId, ...params }, { companyId, actor: { type: "user" as const, userId: OWNER } });
  const tool = (name: string, params: Record<string, unknown>) =>
    harness.executeTool<{ data?: Record<string, any>; error?: string }>(name, params, { companyId: CO, agentId: "agent-1", runId: "run-1", ...runFor(OWNER) } as never);
  const pen = (name: string, extra: Record<string, unknown> = {}, companyId = CO) => act<{ id: string; name: string; status: string }>("create-pen-name", { name, ...extra }, companyId);
  const book = (params: Record<string, unknown>) => act<{ book: { id: string; penNameId: string | null; authorName: string } }>("create-book", params).then((r) => r.book);

  it("create, rename and restore refuse name_taken (case and spaces ignored); archive frees the name", async () => {
    const jane = await pen("Jane Doe", { genres: ["Mystery"], websiteUrl: "https://jane.example" });
    expect(jane).toMatchObject({ name: "Jane Doe", status: "active" });
    await expect(pen("  jane DOE ")).rejects.toThrow(/name_taken/);
    expect((await pen("Jane Doe", {}, CO2)).name).toBe("Jane Doe");

    const other = await pen("Other");
    await expect(act("update-pen-name", { penNameId: other.id, name: " JANE doe" })).rejects.toThrow(/name_taken/);
    expect((await act("update-pen-name", { penNameId: other.id, name: "Other Two" })).name).toBe("Other Two");

    await act("archive-pen-name", { penNameId: jane.id });
    const jane2 = await pen("jane doe");
    await expect(act("restore-pen-name", { penNameId: jane.id })).rejects.toThrow(/name_taken/);
    await act("update-pen-name", { penNameId: jane2.id, name: "Jane D." });
    expect((await act("restore-pen-name", { penNameId: jane.id })).status).toBe("active");
    const listed = await act<Array<{ id: string }>>("pen-names.list", {});
    expect(listed.map((p) => p.id).sort()).toEqual([jane.id, jane2.id, other.id].sort());
  });

  it("refuses unknown fields, non-http URLs, too many socials and a foreign imprint", async () => {
    const p = await pen("Field Test");
    await expect(act("update-pen-name", { penNameId: p.id, palette: "#fff" })).rejects.toThrow(/unknown_field/);
    await expect(act("update-pen-name", { penNameId: p.id, websiteUrl: "javascript:alert(1)" })).rejects.toThrow(/invalid_value/);
    await expect(act("update-pen-name", { penNameId: p.id, authorCentralUrls: { XX: "https://a.example" } })).rejects.toThrow(/invalid_value/);
    const socials = Array.from({ length: 13 }, (_, i) => ({ platform: `p${i}`, url: "https://s.example" }));
    await expect(act("update-pen-name", { penNameId: p.id, socials })).rejects.toThrow(/invalid_value/);
    await expect(act("update-pen-name", { penNameId: p.id, bioShort: "x".repeat(401) })).rejects.toThrow(/invalid_value/);
    await expect(pen("Foreign", { imprintId: "imp-not-mine" })).rejects.toThrow(/invalid_value/);
    const ok = await act("update-pen-name", { penNameId: p.id, authorCentralUrls: { US: "https://author.amazon.com/x" }, socials: socials.slice(0, 2) });
    expect(ok.authorCentralUrls).toEqual({ US: "https://author.amazon.com/x" });
    expect(ok.socials).toHaveLength(2);
  });

  it("a linked book reads its pen name as author even with a stale cache, and author search matches the pen name", async () => {
    const p = await pen("Mara Quill");
    const b = await book({ title: "Quiet Harbour", penNameId: p.id, authorName: "Ignored Name" });
    expect(b).toMatchObject({ penNameId: p.id, authorName: "Mara Quill" });
    expect((await bookRow(q, b.id)).author_name).toBe("Mara Quill");
    await q(`UPDATE ${N}.books SET author_name = 'Stale Cache' WHERE id = $1`, [b.id]);
    expect((await getBook(pg.ctx, CO, b.id))!.authorName).toBe("Mara Quill");
    expect((await listBooks(pg.ctx, CO, { penNameId: p.id })).map((x) => x.authorName)).toEqual(["Mara Quill"]);
    expect((await searchBooks(pg.ctx, CO, "quill")).map((x) => x.id)).toEqual([b.id]);
    expect(await searchBooks(pg.ctx, CO2, "quill")).toEqual([]);
  });

  it("update-book ignores authorName on a linked book; links, relinks and unlinks through penNameId", async () => {
    const p = await pen("Ana Ruiz");
    const p2 = await pen("Ben Ode");
    const b = await book({ title: "Unlinked", authorName: "Free Text" });
    expect(b).toMatchObject({ penNameId: null, authorName: "Free Text" });
    let out = (await act("update-book", { bookId: b.id, penNameId: p.id, authorName: "Hacker" })).book;
    expect(out).toMatchObject({ penNameId: p.id, authorName: "Ana Ruiz" });
    out = (await act("update-book", { bookId: b.id, authorName: "Hacker Again", title: "Linked" })).book;
    expect(out).toMatchObject({ penNameId: p.id, authorName: "Ana Ruiz", title: "Linked" });
    expect((await bookRow(q, b.id)).author_name).toBe("Ana Ruiz");
    out = (await act("update-book", { bookId: b.id, penNameId: p2.id })).book;
    expect(out).toMatchObject({ penNameId: p2.id, authorName: "Ben Ode" });
    out = (await act("update-book", { bookId: b.id, penNameId: null, authorName: "Back To Free" })).book;
    expect(out).toMatchObject({ penNameId: null, authorName: "Back To Free" });
  });

  it("refuses a pen name of another company or an archived one on create-book and update-book", async () => {
    const foreign = await pen("Foreign Pen", {}, CO2);
    await expect(book({ title: "X", penNameId: foreign.id })).rejects.toThrow(/pen_name_not_found/);
    const gone = await pen("Gone Pen");
    await act("archive-pen-name", { penNameId: gone.id });
    await expect(book({ title: "Y", penNameId: gone.id })).rejects.toThrow(/pen_name_archived/);
    const b = await book({ title: "Z" });
    await expect(act("update-book", { bookId: b.id, penNameId: foreign.id })).rejects.toThrow(/pen_name_not_found/);
    expect((await bookRow(q, b.id)).pen_name_id).toBeNull();
  });

  it("duplicating a book (create-translation) copies the pen name", async () => {
    const p = await pen("Lena Fox");
    const src = await book({ title: "Fox Tales", penNameId: p.id });
    const out = await act<{ book: { penNameId: string | null; authorName: string } }>("create-translation", { bookId: src.id, targetLanguage: "de" });
    expect(out.book).toMatchObject({ penNameId: p.id, authorName: "Lena Fox" });
  });

  it("a rename updates every linked book's cache in one UPDATE and leaves unlinked books alone", async () => {
    const p = await pen("Old Name");
    const b1 = await book({ title: "One", penNameId: p.id });
    const b2 = await book({ title: "Two", penNameId: p.id });
    const b3 = await book({ title: "Three", authorName: "Old Name" });
    const from = pg.log.length;
    await act("update-pen-name", { penNameId: p.id, name: "New Name" });
    const cacheWrites = pg.log.slice(from).filter((s) => s.kind === "execute" && new RegExp(`UPDATE ${N}\\.books SET author_name`).test(s.sql));
    expect(cacheWrites).toHaveLength(1);
    expect((await bookRow(q, b1.id)).author_name).toBe("New Name");
    expect((await bookRow(q, b2.id)).author_name).toBe("New Name");
    expect((await bookRow(q, b3.id)).author_name).toBe("Old Name");
  });

  it("create-imprint with a pen name creates the matching pen name, or links to the active one with that name", async () => {
    const first = await act<{ id: string; penNameId: string | null }>("create-imprint", { name: "North Press", penName: "Kit Marlowe", bio: "Bio." });
    expect(first.penNameId).toBeTruthy();
    const second = await act<{ penNameId: string | null }>("create-imprint", { name: "South Press", penName: " kit MARLOWE " });
    expect(second.penNameId).toBe(first.penNameId);
    const rows = await q<{ name: string; imprint_id: string; bio_long: string }>(`SELECT name, imprint_id, bio_long FROM ${N}.pen_names WHERE company_id = $1`, [CO]);
    expect(rows).toEqual([{ name: "Kit Marlowe", imprint_id: first.id, bio_long: "Bio." }]);
    expect((await act<{ penNameId: string | null }>("create-imprint", { name: "No Pen" })).penNameId).toBeNull();
  });

  it("profile: per-currency rollup, the 90-day text boundary, campaign spend apart from net, unattributed rows", async () => {
    const p = await pen("Money Pen");
    const b = await book({ title: "Earner", penNameId: p.id });
    const other = await book({ title: "Someone Else's" });
    const [{ edge, outside }] = await q<{ edge: string; outside: string }>(
      `SELECT to_char(current_date - 90, 'YYYY-MM-DD') AS edge, to_char(current_date - 91, 'YYYY-MM-DD') AS outside`,
    );
    const royalty = (id: string, bookId: string | null, period: string, currency: string, royaltyCents: number, kenp: number, ad: number) =>
      q(`INSERT INTO ${N}.kdp_royalties (id, company_id, book_id, period_date, currency, royalty_cents, kenp_payout_cents, ad_spend_cents, units_sold, kenp_read)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, 10)`, [id, CO, bookId, period, currency, royaltyCents, kenp, ad]);
    await royalty("r1", b.id, edge!, "USD", 1000, 200, 300);
    await royalty("r2", b.id, outside!, "USD", 5000, 0, 1000);
    await royalty("r3", b.id, `${edge}T00:00:00Z`, "EUR", 700, 0, 0);
    await royalty("r4", other.id, edge!, "USD", 99999, 0, 0);
    await royalty("r5", null, edge!, "USD", 123, 0, 0);
    await royalty("r6", null, outside!, "GBP", 456, 0, 0);
    await q(`INSERT INTO ${N}.amazon_ad_campaigns (id, company_id, book_id, name, spend_cents, sales_cents, currency) VALUES
      ('c1', $1, $2, 'Auto', 2500, 9000, 'USD'), ('c2', $1, $3, 'Not mine', 7777, 0, 'USD')`, [CO, b.id, other.id]);

    const profile = (await act<NonNullable<Awaited<ReturnType<typeof penNameProfile>>>>("pen-names.profile", { penNameId: p.id }));
    expect(profile.penName.id).toBe(p.id);
    expect(profile.books.map((x) => x.id)).toEqual([b.id]);
    expect(profile.royalties).toEqual([
      {
        currency: "EUR",
        lifetime: { royaltyCents: 700, kenpPayoutCents: 0, adSpendCents: 0, netCents: 700, units: 1, kenpRead: 10 },
        last90Days: { royaltyCents: 700, kenpPayoutCents: 0, adSpendCents: 0, netCents: 700, units: 1, kenpRead: 10 },
      },
      {
        currency: "USD",
        lifetime: { royaltyCents: 6000, kenpPayoutCents: 200, adSpendCents: 1300, netCents: 4900, units: 2, kenpRead: 20 },
        last90Days: { royaltyCents: 1000, kenpPayoutCents: 200, adSpendCents: 300, netCents: 900, units: 1, kenpRead: 10 },
      },
    ]);
    expect(profile.adCampaignsLifetime).toEqual([{ currency: "USD", spendCents: 2500, salesCents: 9000, campaigns: 1 }]);
    expect(profile.unattributedRoyaltyRows).toBe(2);
    const listed = await act<Array<{ id: string; bookCount: number; lifetimeNetByCurrency: Record<string, number> }>>("pen-names.list", {});
    expect(listed.find((x) => x.id === p.id)).toMatchObject({ bookCount: 1, lifetimeNetByCurrency: { USD: 4900, EUR: 700 } });
    await expect(act("pen-names.profile", { penNameId: p.id }, CO2)).rejects.toThrow(/pen_name_not_found/);
  });

  it("create and update ignore the renderEnvironment the SDK host adds to every action (PAR-21461)", async () => {
    const withEnv = { renderEnvironment: null };
    const created = await act<{ id: string; name: string }>("create-pen-name", { name: "Render Env Pen", ...withEnv });
    expect(created.name).toBe("Render Env Pen");
    const updated = await act<{ tagline: string }>("update-pen-name", { penNameId: created.id, tagline: "Hi", ...withEnv });
    expect(updated.tagline).toBe("Hi");
    await expect(act("create-pen-name", { name: "Bad", bogus: 1, ...withEnv })).rejects.toThrow(/unknown_field/);
  });

  it("the agent tools create, update, list and read a pen name, and books-create-book takes penNameId", async () => {
    const created = await tool("books-create-pen-name", { name: "Tool Pen", genres: ["Sci-fi"] });
    expect(created.error).toBeUndefined();
    const id = created.data!.id as string;
    expect((await tool("books-create-pen-name", { name: "tool pen" })).error).toMatch(/name_taken/);
    expect((await tool("books-update-pen-name", { penNameId: id, voiceGuide: "Terse." })).data!.voiceGuide).toBe("Terse.");
    const made = await tool("books-create-book", { title: "Tool Book", penNameId: id, authorName: "Ignored" });
    expect(made.data!.book).toMatchObject({ penNameId: id, authorName: "Tool Pen" });
    expect(((await tool("books-list-pen-names", {})).data!.items as Array<{ id: string }>).map((x) => x.id)).toEqual([id]);
    expect((await tool("books-get-pen-name", { penNameId: id })).data!.books).toHaveLength(1);
  });

  it("every runtime statement is one INSERT/UPDATE/DELETE or one SELECT, passes the sql-guard, and no joined book read uses SELECT *", () => {
    expect(pg.log.length).toBeGreaterThan(50);
    for (const { kind, sql } of pg.log) {
      expect(splitSqlStatements(sql)).toHaveLength(1);
      expect(sql.trim()).not.toMatch(/^with\b/i);
      if (kind === "query") expect(() => validateRuntimeQuery(sql, N)).not.toThrow();
      else expect(() => validateRuntimeExecute(sql, N)).not.toThrow();
      if (/LEFT JOIN \S+\.pen_names/.test(sql)) expect(sql).toMatch(/^SELECT b\.\*, p\.name AS pen_name_resolved FROM/);
    }
    expect(pg.log.some((s) => /pen_names/.test(s.sql) && s.kind === "execute")).toBe(true);
  });
});

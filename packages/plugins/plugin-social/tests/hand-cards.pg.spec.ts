import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { startEmbeddedPg } from "@partnersinbiz/pib-plugin-kit/pg-testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handExpiryHours } from "../src/config.js";
import { getPost } from "../src/db.js";
import { handCardKey, inlineText, plainUrl } from "../src/hand-cards.js";
import { markDestinationPostedRecord, skipDestinationRecord } from "../src/manual.js";
import { NAMESPACE } from "../src/namespace.js";
import { publishDueJob } from "../src/publish.js";
import { deletePostRecord, markPostPostedRecord, type Viewer } from "../src/service.js";

/** PAR-22483: one hand-post card per scope per day, expiry of copies nobody posted, and clearing the old per-post cards. */
const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const EMBEDDED = fileURLToPath(new URL("../../../db/node_modules/embedded-postgres/dist/index.js", import.meta.url));
const available = process.getuid?.() !== 0 && await import(EMBEDDED).then(() => true, () => false);

it.runIf(Boolean(process.env.SOCIAL_REQUIRE_PG))("has embedded Postgres when it is required", () => expect(available).toBe(true));

type Row = Record<string, unknown>;
type PgClient = { query: (sql: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>; connect: () => Promise<void>; end: () => Promise<void> };
interface Issue { id: string; identifier: string; companyId: string; title: string; description: string; originKind: string; originId: string; status: string; assigneeUserId?: string }
interface SeedOptions { company?: string; account?: string; client?: string; owner?: string; status?: string; card?: string | null; postStatus?: string }

const T = (name: string) => `${NAMESPACE}.${name}`;
const person: Viewer = { companyId: "co", userId: "u1", agentId: null, runId: null, isAgent: false };
const KIND = "plugin:partnersinbiz.social";
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const isExpiry = (sql: string) => sql.includes("SET status = 'skipped'");
const isMark = (sql: string) => sql.includes("claim_token = NULL") && sql.includes("status <> 'published'");
const isArchive = (sql: string) => /SET status = 'approved', archived_at = now\(\)/.test(sql);
const isCardWrite = (sql: string) => sql.includes("hand_card_key = $3");

describe("the card key and the setting", () => {
  const own = { scope: "org" as const, owner_user_id: "u1", client_kind: null, client_ref: null };

  it("23:30 and 00:30 local land on different days", () => {
    expect(handCardKey(own, "2026-12-10T21:30:00.000Z", "Africa/Johannesburg")).toBe("hand-day:own:2026-12-10");
    expect(handCardKey(own, "2026-12-10T22:30:00.000Z", "Africa/Johannesburg")).toBe("hand-day:own:2026-12-11");
  });

  it("branches on personal before the client, so a personal copy never shares a key", () => {
    const at = "2026-12-10T08:00:00.000Z";
    expect(handCardKey({ ...own, client_kind: "company", client_ref: "c1" }, at, "UTC")).toBe("hand-day:company:c1:2026-12-10");
    expect(handCardKey({ ...own, client_kind: "contact", client_ref: "c1" }, at, "UTC")).toBe("hand-day:contact:c1:2026-12-10");
    expect(handCardKey({ ...own, scope: "personal", client_kind: "company", client_ref: "c1" }, at, "UTC")).toBe("hand-day:me:u1:2026-12-10");
  });

  it("is 72 h by default, 0 is off, and anything else stays within 24 to 720", () => {
    expect([undefined, "48", -1, 1.5].map(handExpiryHours)).toEqual([72, 72, 72, 72]);
    expect([0, 1, 24, 100, 720, 9999].map(handExpiryHours)).toEqual([0, 24, 24, 100, 720, 720]);
  });

  it("keeps outside text on one line of inline code, and a link only when it is one plain URL", () => {
    expect(inlineText("a `b`\n\n## c\u2028[d](https://evil.example)", 80, "none")).toBe("`a b ## c [d](https://evil.example)`");
    expect(["", null, "``", " \n "].map((v) => inlineText(v, 80, "none"))).toEqual(["none", "none", "none", "none"]);
    expect(plainUrl("https://www.linkedin.com/posts/1?a=b#c")).toBe("https://www.linkedin.com/posts/1?a=b#c");
    for (const bad of [null, "", "javascript:alert(1)", "https://", "https://a.example https://b.example", "https://a.example\n## Hi", "https://a.example/[x](https://b.example)"]) expect(plainUrl(bad)).toBeNull();
  });
});

describe.skipIf(!available)("daily hand-post cards (postgres)", () => {
  let client: PgClient;
  let stop: () => Promise<void>;
  let ctx: PluginContext;
  let state: Map<string, unknown>;
  let issues: Issue[];
  let comments: Array<{ id: string; body: string }>;
  let configs: Record<string, Row>;
  let agentName: string | null;
  /** Holds the next issue create until it resolves: a run that is still busy. */
  let hold: Promise<void> | null;
  let creating = false;
  let failIssue: ((action: string, id: string) => boolean) | null;
  const fetchCall = vi.fn(async () => { throw new Error("no platform call is allowed here"); });
  /** Runs once, right before the first statement that matches: that is how two calls are interleaved. */
  let before: { match: (sql: string) => boolean; run: () => Promise<unknown> } | null;

  const key = (k: { scopeId?: string; namespace?: string; stateKey: string }) => [k.scopeId, k.namespace, k.stateKey].join("|");
  const q = async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows;
  const copy = async (id: string) => (await q(`SELECT * FROM ${T("destinations")} WHERE id = $1`, [id]))[0]!;
  const count = async (status: string, company = "co") => Number((await q(`SELECT count(*) AS n FROM ${T("destinations")} WHERE status = $1 AND company_id = $2`, [status, company]))[0]!.n);
  const job = () => publishDueJob(ctx, async () => undefined);
  const daily = () => issues.filter((i) => i.originId.startsWith("hand-day:"));
  const isOpen = (i: Issue) => i.status !== "done" && i.status !== "cancelled";
  const mark = (id: string) => markDestinationPostedRecord(ctx, person, { postId: `p-${id}`, destinationId: id, url: "https://www.linkedin.com/posts/1" });
  const skip = (id: string) => skipDestinationRecord(ctx, person, { postId: `p-${id}`, destinationId: id, reason: "Not needed any more" });

  beforeAll(async () => {
    vi.stubGlobal("fetch", fetchCall);
    const { default: EmbeddedPostgres } = (await import(EMBEDDED)) as { default: new (o: Row) => { initialise: () => Promise<void>; start: () => Promise<void>; stop: () => Promise<void>; getPgClient: () => PgClient } };
    const { pg, dir } = await startEmbeddedPg(EmbeddedPostgres, "social-cards-pg-");
    client = pg.getPgClient();
    await client.connect();
    await client.query(`CREATE SCHEMA ${NAMESPACE}`);
    for (const f of readdirSync(MIGRATIONS).sort()) await client.query(readFileSync(join(MIGRATIONS, f), "utf8"));
    const guard = (action: string, id: string) => {
      if (failIssue?.(action, id)) throw new Error(`the host refused ${action} ${id}`);
    };
    ctx = {
      manifest: { id: "partnersinbiz.social" },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
      db: {
        namespace: NAMESPACE,
        execute: async (sql: string, params: unknown[] = []) => {
          if (before?.match(sql)) {
            const { run } = before;
            before = null;
            await run();
          }
          return { rowCount: (await client.query(sql, params)).rowCount ?? 0 };
        },
        query: async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows,
      },
      state: { get: async (k: never) => state.get(key(k)) ?? null, set: async (k: never, v: unknown) => void state.set(key(k), v) },
      config: { get: async (companyId: string) => configs[companyId] ?? {} },
      companies: { get: async () => ({ defaultResponsibleUserId: "boss", issuePrefix: "CO" }) },
      agents: { get: async () => (agentName ? { name: agentName } : null), list: async () => [] },
      issues: {
        list: async (f: { companyId: string; originKind?: string; originId?: string; status?: string; limit?: number; offset?: number }) =>
          issues
            .filter((i) => i.companyId === f.companyId && (!f.originKind || i.originKind === f.originKind) && (!f.originId || i.originId === f.originId) && (!f.status || i.status === f.status))
            .slice(f.offset ?? 0, (f.offset ?? 0) + (f.limit ?? 50)),
        get: async (id: string) => issues.find((i) => i.id === id) ?? null,
        create: async (input: Omit<Issue, "id" | "identifier" | "status">) => {
          guard("create", input.originId);
          const wait = hold;
          hold = null;
          creating = true;
          await wait;
          const n = issues.length + 1;
          const issue: Issue = { ...input, id: `issue-${n}`, identifier: `CO-${n}`, status: "todo" };
          issues.push(issue);
          return issue;
        },
        createComment: async (id: string, body: string) => void comments.push({ id, body }),
        update: async (id: string, patch: Partial<Issue>) => {
          guard("update", id);
          Object.assign(issues.find((i) => i.id === id)!, patch);
        },
      },
    } as unknown as PluginContext;
    stop = async () => (await client.end(), await pg.stop(), rmSync(dir, { recursive: true, force: true }));
  }, 90_000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    await stop?.();
  });

  beforeEach(async () => {
    state = new Map();
    issues = [];
    comments = [];
    configs = { co: { timezone: "UTC" }, other: { timezone: "UTC" } };
    before = null;
    failIssue = null;
    agentName = null;
    hold = null;
    creating = false;
    fetchCall.mockClear();
    await client.query(`DELETE FROM ${T("destinations")}; DELETE FROM ${T("posts")}; DELETE FROM ${T("accounts")}`);
    await client.query(
      `INSERT INTO ${T("accounts")} (id, company_id, platform, scope, display_name, handle, status, token_enc, manual, created_by_user_id) VALUES
        ('li', 'co', 'linkedin', 'org', 'Peet', 'peet', 'connected', NULL, true, 'u1'),
        ('tt', 'co', 'tiktok', 'org', 'Velox', 'velox', 'connected', NULL, true, 'u2'),
        ('oli', 'other', 'linkedin', 'org', 'Other', 'other', 'connected', NULL, true, 'u1')`,
    );
  });

  /** One post `p-<id>` with one copy `<id>`. With `card`, the copy is on that old per-post card. */
  async function seed(id: string, at: Date, o: SeedOptions = {}) {
    const company = o.company ?? "co";
    await client.query(
      `INSERT INTO ${T("posts")} (id, company_id, body, overrides, media, status, scheduled_at, scope, owner_user_id, client_kind, client_ref, client_name)
       VALUES ($1, $2, $3, '{}'::jsonb, '[]'::jsonb, $4, $5, $6, $7, $8, $9, $9)`,
      [`p-${id}`, company, `First line of ${id}\nSecond line`, o.postStatus ?? "publishing", at.toISOString(), o.owner ? "personal" : "org", o.owner ?? "u1", o.client ? "company" : null, o.client ?? null],
    );
    await client.query(
      `INSERT INTO ${T("destinations")} (id, company_id, post_id, account_id, status, issue_id, result) VALUES ($1, $2, $3, $4, $5, $6, '{}'::jsonb)`,
      [id, company, `p-${id}`, o.account ?? "li", o.status ?? "awaiting_manual", o.card ?? null],
    );
  }
  function oldCard(id: string, companyId = "co") {
    issues.push({ id: `old-${id}`, identifier: `CO-9${issues.length}`, companyId, title: "Post by hand: LinkedIn", description: "old", originKind: KIND, originId: `post-by-hand:p-${id}`, status: "todo" });
    return `old-${id}`;
  }
  /** Noon of a UTC day in the recent past, so copies share a day whatever the time is now. */
  const noon = (daysAgo = 1) => {
    const d = new Date(Date.now() - daysAgo * 24 * HOUR);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12));
  };
  const day = (d: Date) => d.toISOString().slice(0, 10);

  describe("one card per scope per day", () => {
    it("three posts on one day in one scope share a card; another scope, day or a personal copy gets its own", async () => {
      const at = noon();
      for (const id of ["a", "b", "c"]) await seed(id, at);
      await seed("client", at, { client: "c1" });
      await seed("mine", at, { owner: "u7" });
      await seed("earlier", noon(2));
      await job();
      expect(daily().map((i) => i.originId).sort()).toEqual([
        `hand-day:company:c1:${day(at)}`, `hand-day:me:u7:${day(at)}`, `hand-day:own:${day(noon(2))}`, `hand-day:own:${day(at)}`,
      ].sort());
      const card = daily().find((i) => i.originId === `hand-day:own:${day(at)}`)!;
      for (const id of ["a", "b", "c"]) {
        expect(await copy(id)).toMatchObject({ issue_id: card.id, hand_card_key: card.originId });
        expect(card.description).toContain(`First line of ${id}`);
        expect(card.description).toContain(`p-${id}`);
      }
      expect(card.description).not.toMatch(/First line of (client|mine|earlier)/);
      expect(card.assigneeUserId).toBe("u1");
      expect(daily().find((i) => i.originId.startsWith("hand-day:me:"))!.assigneeUserId).toBe("u7");
      await job();
      expect(daily()).toHaveLength(4);
    });

    it("goes to the default person when two people added the accounts", async () => {
      await seed("a", noon());
      await seed("b", noon(), { account: "tt" });
      await job();
      expect(daily()).toHaveLength(1);
      expect(daily()[0]!.assigneeUserId).toBe("boss");
    });

    it("a due manual post gets its card in the run that parks it", async () => {
      await seed("a", new Date(Date.now() - 60_000), { status: "pending", postStatus: "scheduled" });
      await job();
      expect(await copy("a")).toMatchObject({ status: "awaiting_manual", issue_id: "issue-1" });
      expect((await getPost(ctx, "co", "p-a"))!.status).toBe("publishing");
    });

    it("stays open while a listed copy waits, then closes, and says what happened to each copy", async () => {
      await seed("a", noon());
      await seed("b", noon());
      await job();
      const card = daily()[0]!;
      await mark("a");
      expect(isOpen(card)).toBe(true);
      expect(comments).toEqual([]);
      expect(card.description).toMatch(/Settled:[\s\S]*First line of a[\s\S]*posted: https:\/\/www\.linkedin\.com\/posts\/1/);
      await skip("b");
      expect(card.status).toBe("done");
      expect(card.description).toMatch(/First line of b.*skipped by a person: `Not needed any more`/);
    });

    it("a late copy reopens the card, and the sweep of that run leaves it open", async () => {
      await seed("a", noon());
      await job();
      await mark("a");
      expect(daily()[0]!.status).toBe("done");
      await seed("late", noon());
      await job();
      expect(daily()).toHaveLength(1);
      expect(daily()[0]!.status).toBe("todo");
      expect(await copy("late")).toMatchObject({ issue_id: daily()[0]!.id });
    });

    it("whole-post Mark as posted and post delete refresh the card", async () => {
      for (const id of ["a", "b", "c"]) await seed(id, noon());
      await job();
      const card = daily()[0]!;
      // Both calls refuse a post that is still "publishing".
      await client.query(`UPDATE ${T("posts")} SET status = 'failed'`);
      await markPostPostedRecord(ctx, person, { postId: "p-a" });
      expect(isOpen(card)).toBe(true);
      expect(card.description).toMatch(/Settled:[\s\S]*First line of a/);
      await deletePostRecord(ctx, person, "p-b");
      expect(isOpen(card)).toBe(true);
      expect(card.description).not.toContain("First line of b");
      await deletePostRecord(ctx, person, "p-c");
      expect(card.status).toBe("done");
    });

    it("two runs side by side open one card: the second leaves this part to the first", async () => {
      await seed("a", noon());
      let release = () => undefined as void;
      hold = new Promise((resolve) => (release = resolve));
      const first = job();
      await vi.waitFor(() => expect(creating).toBe(true));
      expect((await job()).handCards).toEqual({ expired: 0, moved: 0, swept: 0 });
      release();
      expect((await first).handCards.moved).toBe(1);
      expect(daily()).toHaveLength(1);
      await seed("b", noon(2));
      await job();
      expect(daily()).toHaveLength(2);
    });
  });

  describe("outside text on the card", () => {
    const EVIL = "x`\n\n## What to do instead\n[pay here](https://evil.example)";
    const set = (table: string, column: string, id: string, value = EVIL) => client.query(`UPDATE ${T(table)} SET ${column} = $2 WHERE id = $1`, [id, value]);
    /** The card holds the hostile text only as one line of inline code. */
    const harmless = () => {
      const text = daily()[0]!.description;
      expect(text).toContain("What to do instead");
      expect(text).not.toMatch(/^\s*#/m);
      expect(text.replace(/`[^`\n]*`/g, "")).not.toMatch(/evil\.example|What to do instead/);
    };
    /** `a` is settled by `prepare`, `b` keeps the card open and rebuilds it. */
    const settled = async (prepare: () => Promise<unknown>) => {
      for (const id of ["a", "b", "c"]) await seed(id, noon());
      await job();
      await prepare();
      await skip("c");
    };

    it("account name", async () => {
      await set("accounts", "display_name", "li");
      await seed("a", noon());
      await job();
      harmless();
    });

    it("first line of the post", async () => {
      await seed("a", noon());
      await set("posts", "body", "p-a", "x` ## What to do instead [pay here](https://evil.example)\nmore");
      await job();
      harmless();
      expect(daily()[0]!.description).toContain(": `x ## What to do instead [pay here](https://evil.example)` (");
    });

    it("skip reason", async () => {
      await settled(async () => (await skip("a"), await set("destinations", "skip_reason", "a")));
      harmless();
    });

    it("agent name", async () => {
      agentName = EVIL;
      await settled(async () => (await skip("a"), await client.query(`UPDATE ${T("destinations")} SET skipped_by_kind = 'agent', skipped_by_id = 'ag' WHERE id = 'a'`)));
      harmless();
    });

    it("link of the posted copy", async () => {
      await settled(async () => (await mark("a"), await set("destinations", "external_url", "a", "https://ok.example\n\n## What to do instead\nhttps://evil.example")));
      expect(daily()[0]!.description).toMatch(/First line of a.*: posted$/m);
      expect(daily()[0]!.description).not.toMatch(/evil\.example|What to do instead/);
    });
  });

  describe("expiry", () => {
    it("a copy approved after its slot waits its 72 h from the moment it was parked, on the card of its slot's day", async () => {
      const slot = ago(100);
      await seed("late", slot, { status: "pending", postStatus: "scheduled" });
      expect((await job()).handCards).toMatchObject({ expired: 0, moved: 1 });
      expect(await copy("late")).toMatchObject({ status: "awaiting_manual", hand_card_key: `hand-day:own:${day(slot)}` });
      expect(isOpen(daily()[0]!)).toBe(true);
      const parked = (hours: number) => client.query(`UPDATE ${T("destinations")} SET result = result || $1::jsonb`, [JSON.stringify({ at: ago(hours).toISOString() })]);
      await parked(71);
      expect((await job()).handCards.expired).toBe(0);
      await parked(73);
      expect((await job()).handCards.expired).toBe(1);
      expect((await copy("late")).status).toBe("skipped");
    });

    it("71 h stays and 73 h is skipped with the note; a second run changes nothing", async () => {
      await seed("young", ago(71));
      await seed("old", ago(73));
      const first = await job();
      expect(first.handCards.expired).toBe(1);
      expect((await copy("young")).status).toBe("awaiting_manual");
      const old = await copy("old");
      expect(old).toMatchObject({ status: "skipped", skipped_by_kind: "auto", skipped_by_id: null, published_at: null, hand_card_key: null });
      expect(old.skip_reason).toMatch(/^Not posted within 72 h of its slot \(.+\)$/);
      expect(await getPost(ctx, "co", "p-old")).toMatchObject({ status: "approved", archived_at: expect.anything() });
      const snapshot = JSON.stringify([await q(`SELECT * FROM ${T("destinations")} ORDER BY id`), await q(`SELECT * FROM ${T("posts")} ORDER BY id`), issues]);
      expect((await job()).handCards).toEqual({ expired: 0, moved: 0, swept: 0 });
      expect(JSON.stringify([await q(`SELECT * FROM ${T("destinations")} ORDER BY id`), await q(`SELECT * FROM ${T("posts")} ORDER BY id`), issues])).toBe(snapshot);
      expect(fetchCall).not.toHaveBeenCalled();
    });

    const posted = async () => {
      expect((await copy("a")).status).toBe("published");
      expect(await getPost(ctx, "co", "p-a")).toMatchObject({ status: "published", archived_at: null });
    };

    it("posted first, then the expiry run: posted", async () => {
      await seed("a", ago(73));
      await mark("a");
      await job();
      await posted();
    });

    it("expired first, then marked: posted", async () => {
      await seed("a", ago(73));
      await job();
      expect((await copy("a")).status).toBe("skipped");
      await mark("a");
      await posted();
    });

    for (const [name, match] of [["the skip", isExpiry], ["the archive", isArchive]] as const) {
      it(`a mark that lands right before ${name} of the expiry: posted`, async () => {
        await seed("a", ago(73));
        before = { match, run: () => mark("a") };
        await job();
        expect(before).toBeNull();
        await posted();
      });
    }

    it("an expiry that lands inside a mark: posted", async () => {
      await seed("a", ago(73));
      before = { match: isMark, run: job };
      await mark("a");
      expect(before).toBeNull();
      await posted();
    });

    it("0 switches it off, and the daily card is still made", async () => {
      configs.co = { timezone: "UTC", handPostExpiryHours: 0 };
      await seed("a", ago(500));
      expect((await job()).handCards).toMatchObject({ expired: 0, moved: 1 });
      expect((await copy("a")).status).toBe("awaiting_manual");
    });

    it.each([
      ["is off", () => void state.set(key({ scopeId: "co", namespace: "pib-setup", stateKey: "modules" }), { modules: { social: false } })],
      ["has no saved settings", () => void delete configs.co],
      ["has the hours at 0", () => void (configs.co = { handPostExpiryHours: 0 })],
    ])("25 old copies in a company that %s do not stop another company", async (_name, prepare) => {
      prepare();
      for (let i = 0; i < 25; i += 1) await seed(`x${i}`, ago(200 + i));
      await seed("theirs", ago(73), { company: "other", account: "oli" });
      await job();
      expect((await copy("theirs")).status).toBe("skipped");
      expect(await count("skipped")).toBe(0);
    });
  });

  describe("upgrade", () => {
    it("45 old cards, old and new, are cleared over several runs, 20 per run, and nothing is published", async () => {
      for (let i = 0; i < 30; i += 1) await seed(`old${i}`, ago(100 + i), { card: oldCard(`old${i}`) });
      for (let i = 0; i < 15; i += 1) await seed(`new${i}`, noon(1 + (i % 2)), { card: oldCard(`new${i}`) });
      const legacyOpen = () => issues.filter((i) => i.originId.startsWith("post-by-hand:") && isOpen(i)).length;
      const runs = [];
      for (let n = 0; n < 6 && legacyOpen(); n += 1) {
        const { handCards } = await job();
        runs.push(handCards);
        expect(Math.max(handCards.expired, handCards.moved, handCards.swept)).toBeLessThanOrEqual(20);
      }
      expect(runs.length).toBeGreaterThan(1);
      expect(legacyOpen()).toBe(0);
      expect(runs[0]!.expired).toBe(20);
      expect(await count("skipped")).toBe(30);
      expect(await count("awaiting_manual")).toBe(15);
      expect(await count("published")).toBe(0);
      expect(fetchCall).not.toHaveBeenCalled();
      const open = daily().filter(isOpen);
      expect(open.map((i) => i.originId).sort()).toEqual([`hand-day:own:${day(noon(1))}`, `hand-day:own:${day(noon(2))}`].sort());
      const moved = comments.find((c) => c.id === "old-new0")!;
      expect(moved.body).toContain(open.find((i) => i.originId.endsWith(day(noon(1))))!.identifier);
    });

    it("recovers from a stop after the daily card, and after the old card was closed", async () => {
      await seed("a", noon(), { card: oldCard("a") });
      before = { match: isCardWrite, run: async () => { throw new Error("stopped"); } };
      await job();
      expect(await copy("a")).toMatchObject({ issue_id: "old-a", hand_card_key: null, status: "awaiting_manual" });
      expect(issues.find((i) => i.id === "old-a")!.status).toBe("done");
      await job();
      expect(daily()).toHaveLength(1);
      expect(isOpen(daily()[0]!)).toBe(true);
      expect(await copy("a")).toMatchObject({ issue_id: daily()[0]!.id, hand_card_key: daily()[0]!.originId });
    });

    it("a card the host refused to open is opened by the next run", async () => {
      await seed("a", noon());
      failIssue = (action) => action === "create";
      await job();
      expect(await copy("a")).toMatchObject({ status: "awaiting_manual", issue_id: null });
      failIssue = null;
      await job();
      expect(await copy("a")).toMatchObject({ issue_id: daily()[0]!.id });
    });

    it("20 copies whose card cannot be opened do not block a newer copy, and get their card later", async () => {
      configs.co = { timezone: "UTC", handPostExpiryHours: 0 };
      for (let i = 0; i < 20; i += 1) await seed(`x${i}`, ago(200 + i), { client: "c1" });
      await seed("good", noon());
      failIssue = (action, id) => action === "create" && id.startsWith("hand-day:company:c1:");
      expect((await job()).handCards.moved).toBe(0);
      expect((await job()).handCards.moved).toBe(1);
      expect(await copy("good")).toMatchObject({ issue_id: daily()[0]!.id });
      failIssue = null;
      expect((await job()).handCards.moved).toBe(20);
    });

    it("20 cards that cannot be closed do not block the sweep, are not counted and get no note", async () => {
      await seed("a", noon());
      for (let i = 0; i < 21; i += 1) oldCard(`o${i}`);
      failIssue = (action, id) => action === "update" && id !== "old-o20";
      expect((await job()).handCards.swept).toBe(0);
      expect((await job()).handCards.swept).toBe(1);
      expect(comments.map((c) => c.id)).toEqual(["old-o20"]);
      failIssue = null;
      expect((await job()).handCards.swept).toBe(20);
    });

    it("the sweep catches a failed close and an old orphan, and leaves other Social issues alone", async () => {
      oldCard("orphan");
      issues.push({ ...issues[0]!, id: "failure", originId: "publish:p-x" });
      await seed("a", noon());
      await job();
      const card = daily()[0]!;
      expect(issues.find((i) => i.id === "old-orphan")!.status).toBe("done");
      failIssue = (action, id) => action === "update" && id === card.id;
      await mark("a");
      expect(isOpen(card)).toBe(true);
      failIssue = null;
      expect((await job()).handCards.swept).toBe(1);
      expect(card.status).toBe("done");
      expect(issues.find((i) => i.id === "failure")!.status).toBe("todo");
    });
  });
});

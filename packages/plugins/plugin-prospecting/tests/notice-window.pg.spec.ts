/**
 * W2-15 (PAR-21559, plan PAR-21470 17.12 item 3) on a real Postgres: the s18 notice window, the purge of past-due rows with no
 * email, and person-keyed erasure. The person-only action on the real route is
 * `server/src/__tests__/prospecting-notice-window-real-route.test.ts`.
 * No connector stores a row with no email yet, so the insert test lets `normalizeCandidate` treat the `mock` adapter as native.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, ToolRunContext } from "@paperclipai/plugin-sdk";

vi.mock("../src/adapters/normalize.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/adapters/normalize.js")>();
  return { ...real, normalizeCandidate: (row: unknown, adapter: never, at: string) => real.normalizeCandidate(row, ((row as { native?: boolean })?.native ? "native:site" : adapter) as never, at) };
});

const { addressTokenPattern, eraseCandidates, personHash, registerProspectingErasure } = await import("../src/erase.js");
const { filterCandidates } = await import("../src/filter.js");
const { getIcp } = await import("../src/icps.js");
const { rejectLeads } = await import("../src/leads.js");
const { noticeDueBy, readNoticeWindowDays, setNoticeWindow, NoticeWindowError } = await import("../src/notice-window.js");
const { exportPersonData, purgeCandidates, RETENTION_DAYS } = await import("../src/retention.js");
const { runSource } = await import("../src/run-source.js");
const { runProspectingTool } = await import("../src/tools.js");
const { embeddedAvailable, startPg } = await import("./helpers/pg.js");

const available = await embeddedAvailable();
const NS = "plugin_prospecting_8ed884ee55";
const CO = "co-1";
const DAY = 86_400_000;
let pg: Awaited<ReturnType<typeof startPg>>;
let icpId = "";
const run = (): ToolRunContext => ({ companyId: CO, agentId: "agent-1", runId: "run-1", projectId: "" }) as ToolRunContext;

beforeAll(async () => {
  if (!available) return;
  pg = await startPg();
  registerProspectingErasure(pg.ctx);
}, 120_000);
afterAll(async () => { if (available) await pg?.stop(); });
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  icpId = ((await runProspectingTool(pg.ctx, "create-icp", { name: "Pilot", markets: ["GB"] }, run())).data as { icp: { id: string } }).icp.id;
});

interface Seed { email?: string | null; name?: string; domain?: string; status?: string; createdAt?: string; noticeDueBy?: string | null; provenanceUrl?: string }
async function seed(r: Seed): Promise<string> {
  const id = randomUUID();
  const status = r.status ?? "scored";
  await pg.client.query(
    `INSERT INTO ${NS}.candidates (id, company_id, icp_id, person_name, title, email, org_domain, country, entity_type, provenance, status, excluded_reason, fit, created_at, notice_due_by)
     VALUES ($1, $2, $3, $4, 'Director', $5, $6, 'GB', 'company', $7::jsonb, $8, $9, 70, $10, $11)`,
    [id, CO, icpId, r.name ?? "Ann Smith", r.email === undefined ? null : r.email, r.domain ?? "smile.test", JSON.stringify({ url: r.provenanceUrl ?? "https://smile.test/team" }), status, status === "excluded" ? "unfiltered" : null, r.createdAt ?? new Date().toISOString(), r.noticeDueBy ?? null],
  );
  return id;
}
const row = async (id: string) => (await pg.client.query(`SELECT * FROM ${NS}.candidates WHERE id = $1`, [id])).rows[0] as Record<string, unknown> | undefined;
const tombs = async () => (await pg.client.query(`SELECT kind, hash, reason FROM ${NS}.tombstones ORDER BY kind, hash`)).rows as Array<{ kind: string; hash: string; reason: string }>;
const throwing = (match: RegExp): PluginContext => ({ ...pg.ctx, db: { ...pg.ctx.db, query: async (sql: string, params?: unknown[]) => { if (match.test(sql)) throw new Error("forced read failure"); return pg.ctx.db.query(sql, params); } } }) as unknown as PluginContext;
const adapter = (rows: unknown[]) => ({ find: async () => rows }) as never;
const erase = (subject: Record<string, unknown>) => eraseCandidates(pg.ctx, CO, { key: "erase:r", requestId: "r", subject, scope: "all", reason: "data_subject_request", approvedByUserId: "o", requestedAt: "2026-12-21T00:00:00Z", source: "partnersinbiz.crm" } as never);

describe("notice-window.ts (pure)", () => {
  it("noticeDueBy adds whole days", () => expect(noticeDueBy(new Date("2026-12-01T00:00:00Z"), 7).toISOString()).toBe("2026-12-08T00:00:00.000Z"));
});

describe.skipIf(!available)("notice_due_by at insert", () => {
  const rows = [
    { native: true, personName: "Ann Smith", orgDomain: "smile.test", email: null, country: "GB", provenance: { url: "https://smile.test/team" } },
    { personName: "Bob Jones", email: "bob@smile.test", orgDomain: "smile.test", country: "GB", provenance: { url: "https://smile.test/team" } },
  ];
  it("a row with no email gets now plus the window (default RETENTION_DAYS); a row with an email gets none; lowering shortens waiting rows and later inserts", async () => {
    const now = new Date("2026-12-21T10:00:00Z");
    const first = await runSource(pg.ctx, CO, "user:o", { adapter: "mock", icpId, limit: 5 }, { now: () => now, adapter: adapter(rows) });
    expect(first).toMatchObject({ status: "done", found: 2 });
    const stored = (await pg.client.query(`SELECT email, notice_due_by FROM ${NS}.candidates ORDER BY email NULLS FIRST`)).rows as Array<{ email: string | null; notice_due_by: Date | null }>;
    expect(stored.map((r) => [r.email, r.notice_due_by?.toISOString() ?? null])).toEqual([[null, new Date(now.getTime() + RETENTION_DAYS * DAY).toISOString()], ["bob@smile.test", null]]);

    expect(await setNoticeWindow(pg.ctx, CO, "user:o", { days: 7 })).toEqual({ days: 7, shortened: 1 });
    expect(await readNoticeWindowDays(pg.ctx, CO)).toBe(7);
    const waiting = (await pg.client.query(`SELECT notice_due_by, created_at FROM ${NS}.candidates WHERE email IS NULL`)).rows[0] as { notice_due_by: Date; created_at: Date };
    expect(waiting.notice_due_by.getTime()).toBe(waiting.created_at.getTime() + 7 * DAY);
    await pg.client.query(`DELETE FROM ${NS}.candidates`);
    await runSource(pg.ctx, CO, "user:o", { adapter: "mock", icpId, limit: 5 }, { now: () => now, adapter: adapter(rows.slice(0, 1)) });
    expect(((await pg.client.query(`SELECT notice_due_by FROM ${NS}.candidates`)).rows[0] as { notice_due_by: Date }).notice_due_by.toISOString()).toBe(new Date(now.getTime() + 7 * DAY).toISOString());
  });

  it("fails closed (notice-window.ts read): when the setting cannot be read the run fails and no row with no email is stored", async () => {
    const res = await runSource(throwing(/company_settings/), CO, "user:o", { adapter: "mock", icpId, limit: 5 }, { adapter: adapter(rows.slice(0, 1)) });
    expect(res).toMatchObject({ status: "failed", found: 0, error: expect.stringMatching(/notice window could not be read/) });
    expect((await pg.client.query(`SELECT count(*)::int AS n FROM ${NS}.candidates`)).rows[0]).toEqual({ n: 0 });
    await expect(readNoticeWindowDays(throwing(/company_settings/), CO)).rejects.toThrow(NoticeWindowError);
  });
});

describe.skipIf(!available)("setNoticeWindow: lower only", () => {
  it("refuses a raise above RETENTION_DAYS, zero, a fraction and a string; accepts the maximum; writes nothing when refused", async () => {
    for (const days of [RETENTION_DAYS + 1, 365, 0, -1, 1.5, "7", null, undefined]) {
      await expect(setNoticeWindow(pg.ctx, CO, "user:o", { days }), String(days)).rejects.toThrow(NoticeWindowError);
    }
    expect((await pg.client.query(`SELECT count(*)::int AS n FROM ${NS}.company_settings`)).rows[0]).toEqual({ n: 0 });
    expect(await readNoticeWindowDays(pg.ctx, CO)).toBe(RETENTION_DAYS);
    await setNoticeWindow(pg.ctx, CO, "user:o", { days: 3 });
    await setNoticeWindow(pg.ctx, CO, "user:o", { days: RETENTION_DAYS });
    expect(await readNoticeWindowDays(pg.ctx, CO)).toBe(RETENTION_DAYS);
    // A stored value above the cap (written outside the action) is read as the cap.
    await pg.client.query(`UPDATE ${NS}.company_settings SET value = '90'::jsonb WHERE key = 'noticeWindowDays'`);
    expect(await readNoticeWindowDays(pg.ctx, CO)).toBe(RETENTION_DAYS);
  });
});

describe.skipIf(!available)("purge of rows past notice_due_by", () => {
  it("deletes and person-tombstones every unpromoted row with no email past due, accepted ones too; keeps promoted, promoting and not-yet-due rows", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + DAY).toISOString();
    const accepted = await seed({ name: "Ann Smith", status: "accepted", noticeDueBy: past });
    const scored = await seed({ name: "Bob Jones", status: "scored", noticeDueBy: past });
    const fresh = await seed({ name: "Cy Lee", status: "new", noticeDueBy: past });
    const notDue = await seed({ name: "Dee Fox", status: "accepted", noticeDueBy: future });
    const promoted = await seed({ email: "eve@smile.test", name: "Eve Ray", status: "promoted", noticeDueBy: past });
    expect(await purgeCandidates(pg.ctx, { companyId: CO, dryRun: true })).toMatchObject({ purged: 3 });
    expect(await purgeCandidates(pg.ctx, { companyId: CO })).toMatchObject({ purged: 3, tombstoned: 3 });
    expect([await row(accepted), await row(scored), await row(fresh)]).toEqual([undefined, undefined, undefined]);
    expect([(await row(notDue))?.status, (await row(promoted))?.status]).toEqual(["accepted", "promoted"]);
    expect(await tombs()).toEqual(
      ["Ann Smith", "Bob Jones", "Cy Lee"].map((n) => ({ kind: "person", hash: personHash(n, "smile.test"), reason: "purged" })).sort((a, b) => String(a.hash).localeCompare(String(b.hash))),
    );
  });

  it("a row re-sourced after its person tombstone (reject, purge or erase) is dropped by the filter", async () => {
    const icp = (await getIcp(pg.ctx, CO, icpId))!;
    const rejected = await seed({ name: "Ann Smith" });
    expect(await rejectLeads(pg.ctx, CO, { icpId, candidateIds: [rejected] })).toEqual({ rejected: 1 });
    await pg.client.query(`DELETE FROM ${NS}.candidates`);
    await seed({ name: "Bob Jones", status: "accepted", noticeDueBy: new Date(Date.now() - 1000).toISOString() });
    await purgeCandidates(pg.ctx, { companyId: CO });
    await erase({ email: "cy@smile.test", name: "Cy Lee" });
    const again = [await seed({ name: "Ann Smith", status: "excluded" }), await seed({ name: "Bob Jones", status: "excluded" }), await seed({ name: "Cy Lee", status: "excluded" })];
    const kept = await seed({ name: "Dee Fox", status: "excluded" });
    expect(await filterCandidates(pg.ctx, CO, icp)).toMatchObject({ checked: 4, kept: 1, excluded: { tombstoned: 3 } });
    expect(await Promise.all(again.map(row))).toEqual([undefined, undefined, undefined]);
    expect((await row(kept))?.status).toBe("new");
  });
});

describe.skipIf(!available)("erasure and the export for a person with no email", () => {
  it("erasing by email deletes a name-only row at that domain with no name in the request, and the address wherever it sits in a row", async () => {
    const nameOnly = await seed({ name: "Ann Smith" });
    const inProvenance = await seed({ name: "Bob Jones", domain: "other.test", provenanceUrl: "https://other.test/?contact=ann@smile.test" });
    const elsewhere = await seed({ name: "Cy Lee", domain: "other.test" });
    expect(await erase({ email: "ann@smile.test" })).toMatchObject({ counts: { candidates: 2 } });
    expect([await row(nameOnly), await row(inProvenance)]).toEqual([undefined, undefined]);
    expect((await row(elsewhere))?.id).toBe(elsewhere);
    const left = (await pg.client.query(`SELECT count(*)::int AS n FROM ${NS}.candidates WHERE lower(candidates::text) LIKE '%ann@smile.test%'`)).rows[0];
    expect(left).toEqual({ n: 0 });
  });

  it("erasing j@x.test never takes raj@x.test (email or provenance); an exact provenance hit and the j@ row go", async () => {
    const raj = await seed({ email: "raj@x.test", name: "Raj", domain: "x.test" });
    const rajProv = await seed({ name: "Sue", domain: "y.test", provenanceUrl: "https://y.test/?contact=raj@x.test" });
    const j = await seed({ email: "j@x.test", name: "Jay", domain: "x.test" });
    const jProv = await seed({ name: "Tim", domain: "y.test", provenanceUrl: "https://y.test/?contact=j@x.test&a=1" });
    const jDot = await seed({ name: "Una", domain: "z.test", provenanceUrl: "https://z.test/ask j@x.test." });
    const longer = await seed({ name: "Val", domain: "z.test", provenanceUrl: "https://z.test/j@x.test.uk" });
    await erase({ email: "j@x.test" });
    expect([await row(j), await row(jProv), await row(jDot)]).toEqual([undefined, undefined, undefined]);
    expect([(await row(raj))?.id, (await row(rajProv))?.id, (await row(longer))?.id]).toEqual([raj, rajProv, longer]);
    expect(addressTokenPattern("a.b+c@x.test")).toContain(String.raw`a\.b\+c@x\.test`);
  });

  it("with a name in the request the person also leaves a person tombstone, and the export of the same request hands out only that name", async () => {
    await seed({ name: "Ann Smith" });
    await seed({ name: "Bob Jones" });
    const named = await exportPersonData(pg.ctx, CO, { email: "ann@smile.test", name: "Ann Smith" });
    expect((named.data.candidates as Array<{ person_name: string }>).map((c) => c.person_name)).toEqual(["Ann Smith"]);
    await erase({ email: "ann@smile.test", name: "Ann Smith" });
    expect((await tombs()).map((t) => `${t.kind}:${t.hash}`)).toContain(`person:${personHash("Ann Smith", "smile.test")}`);
    expect((await exportPersonData(pg.ctx, CO, { email: "ann@smile.test", name: "Ann Smith" })).counts.candidates).toBe(0);
  });
});

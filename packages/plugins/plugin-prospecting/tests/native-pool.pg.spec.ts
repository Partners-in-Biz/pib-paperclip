/**
 * Migration 003 (W2-05, PAR-21556) on a real Postgres: the 0.11.1 writes still run, the new CHECKs refuse what they must,
 * and every reader in the W2-05 table takes a candidate with no email without a throw (filter, leads, tranche, promote,
 * retention, erase), with the fail-closed reads forced to throw at their call sites.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext, ToolRunContext } from "@paperclipai/plugin-sdk";
import { HANDOFF_EVENTS, pluginEvent, textArrayParam } from "@partnersinbiz/pib-plugin-kit";
import { normalizeCandidate } from "../src/adapters/normalize.js";
import { eraseCandidates, personHash, registerProspectingErasure, tombstoneHash } from "../src/erase.js";
import { filterCandidates } from "../src/filter.js";
import { getIcp } from "../src/icps.js";
import { acceptTranche, listLeads, rejectLeads } from "../src/leads.js";
import { promoteTranche } from "../src/promote.js";
import { exportPersonData, exportTombstones, purgeCandidates } from "../src/retention.js";
import { runSource } from "../src/run-source.js";
import { runProspectingTool } from "../src/tools.js";
import { trancheHash, trancheSnapshot } from "../src/tranche.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const NS = "plugin_prospecting_8ed884ee55";
const CO = "co-1";
let pg: PgHarness;
let icpId = "";
const run = (companyId = CO): ToolRunContext => ({ companyId, agentId: "agent-1", runId: "run-1", projectId: "" }) as ToolRunContext;

beforeAll(async () => {
  if (!available) return;
  pg = await startPg();
  registerProspectingErasure(pg.ctx);
}, 120_000);
afterAll(async () => { if (available) await pg?.stop(); });
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  icpId = await newIcp("Pilot", ["GB"]);
});

async function newIcp(name: string, markets: string[]): Promise<string> {
  return ((await runProspectingTool(pg.ctx, "create-icp", { name, markets }, run())).data as { icp: { id: string } }).icp.id;
}

interface Seed { email?: string | null; name?: string | null; domain?: string | null; status?: string; reason?: string | null; icp?: string; createdAt?: string; noticeDueBy?: string | null; fit?: number }
async function seed(r: Seed): Promise<string> {
  const id = randomUUID();
  const status = r.status ?? "excluded";
  await pg.client.query(
    `INSERT INTO ${NS}.candidates (id, company_id, icp_id, person_name, title, email, org_domain, country, entity_type, provenance, status, excluded_reason, fit, created_at, notice_due_by)
     VALUES ($1, $2, $3, $4, 'Director', $5, $6, 'GB', 'company', '{"url":"https://smile.test/team"}'::jsonb, $7, $8, $9, $10, $11)`,
    [id, CO, r.icp ?? icpId, r.name === undefined ? "Ann Smith" : r.name, r.email === undefined ? null : r.email, r.domain === undefined ? "smile.test" : r.domain, status,
      r.reason !== undefined ? r.reason : status === "excluded" ? "unfiltered" : null, r.fit ?? 70, r.createdAt ?? new Date().toISOString(), r.noticeDueBy ?? null],
  );
  return id;
}
/** The finder's verdict: the tranche takes only verified addresses (G2, W2-14). */
const markVerified = (id: string) => pg.client.query(`UPDATE ${NS}.candidates SET email_status = 'verified', email_outcome = 'verified' WHERE id = $1`, [id]);
const row = async (id: string) => (await pg.client.query(`SELECT * FROM ${NS}.candidates WHERE id = $1`, [id])).rows[0] as Record<string, unknown> | undefined;
const tombs = async () => (await pg.client.query(`SELECT kind, hash, reason FROM ${NS}.tombstones ORDER BY kind, hash`)).rows as Array<{ kind: string; hash: string; reason: string }>;
/** The harness ctx, with `query` forced to throw on statements that match. */
const throwing = (match: RegExp): PluginContext => ({ ...pg.ctx, db: { ...pg.ctx.db, query: async (sql: string, params?: unknown[]) => { if (match.test(sql)) throw new Error("forced read failure"); return pg.ctx.db.query(sql, params); } } }) as unknown as PluginContext;

describe("normalizeCandidate: a null email only for native:*", () => {
  const at = "2026-12-20T00:00:00.000Z";
  const base = { personName: "Ann Smith", orgDomain: "Smile.test", provenance: { url: "https://smile.test/team", source_kind: "site", method: "Team-Page", collected_at: "2026-12-19T10:00:00Z", extra: "dropped" } };
  it("keeps a native row with no email when it has a name and a domain, and keeps the provenance fields", () => {
    const n = normalizeCandidate({ ...base, email: null }, "native:site", at);
    expect(n).toEqual({ candidate: expect.objectContaining({ email: null, personName: "Ann Smith", orgDomain: "smile.test", provenance: { adapter: "native:site", url: "https://smile.test/team", retrievedAt: at, source_kind: "site", method: "team-page", collected_at: "2026-12-19T10:00:00.000Z" } }) });
  });
  it("refuses a missing email from every other adapter, a bad address from a native one, and a native row with no person key", () => {
    for (const adapter of ["csv", "agent", "mock", "provider:x"] as const) expect(normalizeCandidate({ ...base, email: "" }, adapter, at)).toEqual({ skip: "invalid_email" });
    expect(normalizeCandidate({ ...base, email: "not an address" }, "native:site", at)).toEqual({ skip: "invalid_email" });
    expect(normalizeCandidate({ ...base, email: null, orgDomain: null }, "native:site", at)).toEqual({ skip: "no_person_key" });
    expect(normalizeCandidate({ ...base, email: null, personName: "  " }, "native:site", at)).toEqual({ skip: "no_person_key" });
    expect(normalizeCandidate({ ...base, email: null, orgDomain: "not a domain" }, "native:site", at)).toEqual({ skip: "no_person_key" });
    expect(normalizeCandidate({ ...base, email: null }, "native:Bad Key" as never, at)).toEqual({ skip: "invalid_email" });
  });
});

describe.skipIf(!available)("migration 003: old writes and the new CHECKs", () => {
  it("the 0.11.1 insert statements run unchanged against the new schema", async () => {
    // Verbatim from 0.11.1: run-source.ts (run row, candidate with its old arbiter), leads.ts and erase.ts (tombstone), promote.ts (bind), retention.ts.
    const runId = randomUUID();
    await pg.ctx.db.execute(
      `INSERT INTO ${NS}.source_runs (id, company_id, icp_id, adapter, query, status, requested, error, created_by, started_at, finished_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, now(), $10)`,
      [runId, CO, icpId, "csv", "{}", "running", 5, null, "user-1", null],
    );
    const insert = (id: string, email: string) => pg.ctx.db.execute(
      `INSERT INTO ${NS}.candidates (id, company_id, icp_id, run_id, person_name, title, email, email_status, org_name, org_domain, org_size, industry, country, entity_type, basis_proposed, provenance, status, excluded_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, 'excluded', 'unfiltered')
         ON CONFLICT (icp_id, lower(email)) DO NOTHING`,
      [id, CO, icpId, runId, "Ann", "Owner", email, "unknown", "Smile", "smile.test", null, null, "GB", "company", "none", JSON.stringify({ adapter: "csv", url: "https://x.test/", retrievedAt: "2026-12-01T00:00:00Z" })],
    );
    expect((await insert("c1", "ann@smile.test")).rowCount).toBe(1);
    expect((await insert("c2", "ANN@smile.test")).rowCount).toBe(0);
    await pg.ctx.db.execute(`INSERT INTO ${NS}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'email', $2, 'rejected') ON CONFLICT (company_id, kind, hash) DO NOTHING`, [CO, tombstoneHash("x@y.test")]);
    await pg.ctx.db.execute(`UPDATE ${NS}.candidates SET status = 'accepted' WHERE id = 'c1'`, []);
    await pg.ctx.db.execute(
      `UPDATE ${NS}.candidates AS c SET status = 'promoting', promotion_approval = $3, promotion_key = k.key, updated_at = now()
        FROM (SELECT * FROM unnest(${textArrayParam(4)}, ${textArrayParam(5)}) AS t(id, key)) AS k
        WHERE c.id = k.id AND c.company_id = $1 AND c.icp_id = $2 AND c.status = 'accepted' AND c.promotion_approval IS NULL`,
      [CO, icpId, "appr-1", JSON.stringify(["c1"]), JSON.stringify(["k1"])],
    );
    expect(await row("c1")).toMatchObject({ status: "promoting", email_attempts: 0, email_outcome: null, notice_due_by: null });
    // The 001 test insert shape (id, company, icp, email) still works.
    await pg.client.query(`INSERT INTO ${NS}.candidates (id, company_id, icp_id, email) VALUES ('c3', $1, $2, 'bob@x.test')`, [CO, icpId]);
  });

  it("refuses a promoting row with no email, a row with neither email nor domain, a bad address and native:Bad Key", async () => {
    await expect(seed({ email: null, status: "promoting" })).rejects.toThrow(/candidates_promote_email/);
    await expect(seed({ email: null, status: "promoted" })).rejects.toThrow(/candidates_promote_email/);
    await expect(seed({ email: null, domain: null })).rejects.toThrow(/candidates_person_key/);
    await expect(seed({ email: null, name: null })).rejects.toThrow(/candidates_person_key/);
    await expect(seed({ email: "no-at-sign" })).rejects.toThrow(/candidates_email/);
    const runRow = (adapter: string) => pg.client.query(`INSERT INTO ${NS}.source_runs (id, company_id, icp_id, adapter) VALUES ($1, $2, $3, $4)`, [randomUUID(), CO, icpId, adapter]);
    await expect(runRow("native:Bad Key")).rejects.toThrow(/source_runs_adapter/);
    await expect(runRow("native:")).rejects.toThrow(/source_runs_adapter/);
    await runRow("native:companies-house");
    await runRow("provider:prospeo");
    await expect(pg.client.query(`UPDATE ${NS}.candidates SET email_outcome = 'maybe'`)).resolves.toBeDefined();
    await seed({ email: null });
    await expect(pg.client.query(`UPDATE ${NS}.candidates SET email_outcome = 'maybe'`)).rejects.toThrow(/candidates_email_outcome/);
    await expect(pg.client.query(`INSERT INTO ${NS}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'person', $2, 'purged')`, [CO, personHash("Ann Smith", "smile.test")])).resolves.toBeDefined();
    await expect(pg.client.query(`INSERT INTO ${NS}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'phone', $2, 'purged')`, [CO, tombstoneHash("1")])).rejects.toThrow(/tombstones_kind/);
  });

  it("one person with no email once per ICP (name in any case at one domain); the same person in another ICP is allowed", async () => {
    await seed({ email: null, name: "Ann Smith" });
    await expect(seed({ email: null, name: "ann smith" })).rejects.toThrow(/candidates_icp_person/);
    await seed({ email: null, name: "Ann Smith", domain: "other.test" });
    await seed({ email: null, name: "Ann Smith", icp: await newIcp("Other", ["GB"]) });
  });

  it("a repeat run stores 0 and skips N as duplicates with no error (ON CONFLICT with no arbiter)", async () => {
    const first = await runSource(pg.ctx, CO, "user-1", { adapter: "mock", icpId, limit: 5 });
    const again = await runSource(pg.ctx, CO, "user-1", { adapter: "mock", icpId, limit: 5 });
    expect(first).toMatchObject({ status: "done", found: 5 });
    expect(again).toMatchObject({ status: "done", found: 0, skipped: { duplicate: 5 }, error: null });
  });

  it("the new tables take their rows and refuse a domain without its source URL", async () => {
    await pg.client.query(`INSERT INTO ${NS}.source_policies (id, company_id, source_key, status) VALUES ('p1', NULL, 'native:pool-test', 'allowed')`);
    await expect(pg.client.query(`INSERT INTO ${NS}.source_policies (id, company_id, source_key, status) VALUES ('p2', NULL, 'native:pool-test', 'refused')`)).rejects.toThrow(/source_policies_scope_key/);
    await pg.client.query(`INSERT INTO ${NS}.source_policies (id, company_id, source_key, status) VALUES ('p3', $1, 'native:pool-test', 'refused')`, [CO]);
    await expect(pg.client.query(`INSERT INTO ${NS}.source_policies (id, source_key, status) VALUES ('p4', 'x', 'maybe')`)).rejects.toThrow(/source_policies_status/);
    await pg.client.query(`INSERT INTO ${NS}.fetch_hosts (host) VALUES ('smile.test')`);
    await expect(pg.client.query(`INSERT INTO ${NS}.fetch_hosts (host) VALUES ('Smile.test')`)).rejects.toThrow(/fetch_hosts_lower/);
    await pg.client.query(`INSERT INTO ${NS}.org_prospects (id, company_id, source_key, register_id, name, retain_until) VALUES ('o1', $1, 'native:pool-test', '01234567', 'Smile Ltd', now())`, [CO]);
    await expect(pg.client.query(`UPDATE ${NS}.org_prospects SET domain = 'smile.test' WHERE id = 'o1'`)).rejects.toThrow(/org_prospects_domain/);
    await pg.client.query(`UPDATE ${NS}.org_prospects SET domain = 'smile.test', domain_url = 'https://smile.test/' WHERE id = 'o1'`);
    await pg.client.query(`INSERT INTO ${NS}.company_settings (company_id, key, value, set_by) VALUES ($1, 'nativeDiscovery', '"off"'::jsonb, 'user:u1')`, [CO]);
    await expect(pg.client.query(`INSERT INTO ${NS}.company_settings (company_id, key, value, set_by) VALUES ($1, 'bad key', '1'::jsonb, 'u')`, [CO])).rejects.toThrow(/company_settings_key/);
  });
});

describe.skipIf(!available)("every reader takes a candidate with no email", () => {
  it("filter (filter.ts:170,197): passes on the org domain, keeps the basis, and checks the person tombstone and domain suppression", async () => {
    const ok = await seed({ email: null, name: "Ann Smith" });
    const tombed = await seed({ email: null, name: "Bob Jones" });
    const suppressed = await seed({ email: null, name: "Cy Lee", domain: "blocked.test" });
    await pg.client.query(`INSERT INTO ${NS}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'person', $2, 'rejected')`, [CO, personHash("bob jones", "smile.test")]);
    await pg.client.query(`INSERT INTO ${NS}.suppressed_domains (company_id, domain, reason, source, suppressed_at) VALUES ($1, 'blocked.test', 'manual', 'x', now())`, [CO]);
    const summary = await filterCandidates(pg.ctx, CO, (await getIcp(pg.ctx, CO, icpId))!);
    expect(summary).toEqual({ checked: 3, kept: 1, excluded: { tombstoned: 1, domain_suppressed: 1 } });
    expect(await row(ok)).toMatchObject({ status: "new", basis_proposed: "legitimate_interest", email: null });
    // A tombstoned row with no email holds only the name, so it is deleted (not scrubbed, which the CHECK would refuse).
    expect(await row(tombed)).toBeUndefined();
    expect(await row(suppressed)).toMatchObject({ status: "excluded", excluded_reason: "domain_suppressed" });
  });

  it("filter: a client company by domain, and dedupe of the same person across ICPs", async () => {
    await pg.client.query(`INSERT INTO ${NS}.crm_companies (id, company_id, name, domain, lifecycle, updated_at) VALUES ('acc', $1, 'Client', 'client.test', 'customer', now())`, [CO]);
    const client = await seed({ email: null, name: "Dee", domain: "client.test" });
    const other = await newIcp("Other", ["GB"]);
    await seed({ email: null, name: "Ann Smith", icp: other, status: "scored", reason: null });
    const dupe = await seed({ email: null, name: "ANN SMITH" });
    await filterCandidates(pg.ctx, CO, (await getIcp(pg.ctx, CO, icpId))!);
    expect(await row(client)).toMatchObject({ excluded_reason: "client" });
    expect(await row(dupe)).toMatchObject({ excluded_reason: "duplicate" });
  });

  it("filter fails closed with a null-email batch: each read forced to throw holds the row out", async () => {
    const id = await seed({ email: null });
    const icp = (await getIcp(pg.ctx, CO, icpId))!;
    for (const [match, reason] of [[/\.tombstones /, "suppression_check_unavailable"], [/suppressed_domains/, "suppression_check_unavailable"], [/crm_companies|crm_contacts/, "client_check_unavailable"], [/icp_id <> \$2/, "dedupe_check_unavailable"]] as const) {
      await pg.client.query(`UPDATE ${NS}.candidates SET status = 'excluded', excluded_reason = 'unfiltered' WHERE id = $1`, [id]);
      await filterCandidates(throwing(match), CO, icp);
      expect((await row(id))?.excluded_reason, String(match)).toBe(reason);
    }
  });

  it("leads (leads.ts:105,123,153): listed with a flag, accepted, and a reject writes a person tombstone", async () => {
    const a = await seed({ email: null, name: "Ann Smith", status: "scored", reason: null });
    const b = await seed({ email: null, name: "Bob Jones", status: "scored", reason: null });
    const page = await listLeads(pg.ctx, CO, { icpId });
    expect(page.leads.map((l) => [l.email, l.flags.some((f) => f.startsWith("No email yet"))])).toEqual([[null, true], [null, true]]);
    expect(await acceptTranche(pg.ctx, CO, { icpId, candidateIds: [a] })).toEqual({ accepted: 1, held: [] });
    expect(await rejectLeads(pg.ctx, CO, { icpId, candidateIds: [b] })).toEqual({ rejected: 1 });
    expect(await tombs()).toEqual([{ kind: "person", hash: personHash("Bob Jones", "smile.test"), reason: "rejected" }]);
  });

  it("leads accept fails closed for a null-email row: each read forced to throw leaves it scored", async () => {
    const a = await seed({ email: null, status: "scored", reason: null });
    for (const match of [/\.tombstones /, /crm_companies|crm_contacts/, /icp_id <> \$2/]) {
      const res = await acceptTranche(throwing(match), CO, { icpId, candidateIds: [a] });
      expect(res.accepted, String(match)).toBe(0);
      expect((await row(a))?.status).toBe("scored");
    }
  });

  it("tranche (tranche.ts:40): an accepted row with no email is left out of the count and the hash", async () => {
    const withEmail = await seed({ email: "ann@smile.test", status: "accepted", reason: null });
    await markVerified(withEmail);
    await seed({ email: null, name: "Bob Jones", status: "accepted", reason: null });
    const s = (await trancheSnapshot(pg.ctx, CO, icpId))!;
    expect(s.tranche.count).toBe(1);
    expect(s.tranche.hash).toBe(trancheHash([{ id: withEmail, email: "ann@smile.test" }]));
    expect(trancheHash([{ id: withEmail, email: "ann@smile.test" }, { id: "x", email: null }])).toBe(s.tranche.hash);
  });

  it("promote (promote.ts:64,77): binds only rows with an email; the null-email row stays accepted", async () => {
    const withEmail = await seed({ email: "ann@smile.test", status: "accepted", reason: null });
    await markVerified(withEmail);
    const none = await seed({ email: null, name: "Bob Jones", status: "accepted", reason: null });
    const hash = (await trancheSnapshot(pg.ctx, CO, icpId))!.tranche.hash;
    const p = await promoteTranche(pg.ctx, CO, { icpId, approvalId: "appr-1", trancheHash: hash });
    expect(p).toMatchObject({ total: 1, pendingTotal: 1, pending: [expect.objectContaining({ candidateId: withEmail, email: "ann@smile.test" })] });
    expect(await row(none)).toMatchObject({ status: "accepted", promotion_approval: null });
  });

  it("retention (retention.ts:52): purge leaves a person hash; an accepted null-email row goes once past notice_due_by", async () => {
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const gone = await seed({ email: null, name: "Ann Smith", createdAt: old });
    const due = await seed({ email: null, name: "Bob Jones", status: "accepted", reason: null, noticeDueBy: new Date(Date.now() - 60_000).toISOString() });
    const notDue = await seed({ email: null, name: "Cy Lee", status: "accepted", reason: null, noticeDueBy: new Date(Date.now() + 86_400_000).toISOString() });
    const acceptedOld = await seed({ email: "dee@smile.test", status: "accepted", reason: null, createdAt: old });
    expect(await purgeCandidates(pg.ctx, { companyId: CO, dryRun: true })).toMatchObject({ purged: 2 });
    expect(await purgeCandidates(pg.ctx, { companyId: CO })).toMatchObject({ purged: 2, tombstoned: 2 });
    expect([await row(gone), await row(due)]).toEqual([undefined, undefined]);
    expect([(await row(notDue))?.status, (await row(acceptedOld))?.status]).toEqual(["accepted", "accepted"]);
    expect((await tombs()).map((t) => [t.kind, t.hash])).toEqual(expect.arrayContaining([["person", personHash("Ann Smith", "smile.test")], ["person", personHash("Bob Jones", "smile.test")]]));
    const page = await exportTombstones(pg.ctx, CO, { limit: 1 });
    await expect(exportTombstones(pg.ctx, CO, { after: page.nextAfter, limit: 1 })).resolves.toMatchObject({ tombstones: [expect.objectContaining({ kind: "person" })] });
  });

  it("retention (retention.ts:110): the person export hands out only the named row with no email, and counts the others", async () => {
    await seed({ email: "ann@smile.test", name: "Ann Smith", status: "scored", reason: null, icp: await newIcp("Other", ["GB"]) });
    await seed({ email: null, name: "Ann Smith" });
    await seed({ email: null, name: "Bob Jones" });
    const named = await exportPersonData(pg.ctx, CO, { email: "ann@smile.test", name: "ann  smith" });
    expect((named.data.candidates as Array<{ person_name: string; email: string | null }>).map((c) => [c.person_name, c.email]).sort()).toEqual([["Ann Smith", null], ["Ann Smith", "ann@smile.test"]]);
    expect(named.data.otherRowsWithNoEmailAtDomain).toBe(1);
    const unnamed = await exportPersonData(pg.ctx, CO, { email: "ann@smile.test" });
    expect(unnamed.counts.candidates).toBe(1);
    expect(unnamed.data.otherRowsWithNoEmailAtDomain).toBe(2);
    expect(JSON.stringify(unnamed)).not.toContain("Bob");
  });

  it("erase (erase.ts:25): by email it also deletes the null-email rows at that domain, never at a free-mail domain", async () => {
    const at = await seed({ email: null, name: "Bob Jones" });
    const elsewhere = await seed({ email: null, name: "Bob Jones", domain: "other.test" });
    const gmail = await seed({ email: null, name: "Cy Lee", domain: "gmail.com" });
    const request = { key: "erase:r1", requestId: "r1", subject: { email: "ann@smile.test" }, scope: "all", reason: "data_subject_request", approvedByUserId: "owner-1", requestedAt: "2026-12-20T00:00:00Z", source: "partnersinbiz.crm" } as const;
    expect(await eraseCandidates(pg.ctx, CO, request as never)).toMatchObject({ counts: { candidates: 1 } });
    expect([await row(at), (await row(elsewhere))?.id]).toEqual([undefined, elsewhere]);
    await eraseCandidates(pg.ctx, CO, { ...request, subject: { email: "cy@gmail.com", name: "Cy Lee" } } as never);
    expect((await row(gmail))?.id).toBe(gmail);
    // Through the kit receiver (the CRM event) the domain rule runs too.
    const third = await seed({ email: null, name: "Eve", domain: "other.test" });
    await pg.deliver(pluginEvent("partnersinbiz.crm", HANDOFF_EVENTS.contactEraseRequested), CO, { ...request, key: "erase:r3", requestId: "r3", subject: { email: "eve@other.test" } });
    expect(await row(third)).toBeUndefined();
    // With a name (not in the kit subject type yet, so only a direct caller carries it), that person also gets a person tombstone.
    await seed({ email: null, name: "Bob Jones", domain: "other.test" });
    await eraseCandidates(pg.ctx, CO, { ...request, subject: { email: "bob@other.test", name: "Bob Jones" } } as never);
    expect(await row(elsewhere)).toBeUndefined();
    expect((await tombs()).map((t) => t.kind + ":" + t.hash)).toContain(`person:${personHash("Bob Jones", "other.test")}`);
  });
});

/**
 * W1-24 (PAR-20841, plan PAR-20807 rev 3, N2): retention and privacy on a real Postgres.
 * An unpromoted candidate 31 days old is purged and only its hash stays; a promoted one, and a 29-day-old one, stay.
 * Erasure leaves only a hash. The exports hand out hashes, never an address.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ToolRunContext } from "@paperclipai/plugin-sdk";
import { HANDOFF_EVENTS, pluginEvent, registerCrmProjection } from "@partnersinbiz/pib-plugin-kit";
import { registerProspectingErasure, tombstoneHash } from "../src/erase.js";
import { NAMESPACE } from "../src/namespace.js";
import { exportPersonData, exportTombstones, purgeCandidates, purgeCutoff } from "../src/retention.js";
import { runProspectingTool } from "../src/tools.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const CO = "co-1";
const OTHER = "co-2";
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-18T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
let pg: PgHarness;
let icpId = "";
let otherIcp = "";
const run = (companyId = CO): ToolRunContext => ({ companyId, agentId: "agent-1", runId: "run-1", projectId: "" }) as ToolRunContext;

beforeAll(async () => {
  if (!available) return;
  pg = await startPg();
  registerCrmProjection(pg.ctx, NAMESPACE, { companies: true, contacts: true, outreach: true });
  registerProspectingErasure(pg.ctx);
}, 120_000);
afterAll(async () => { if (available) await pg?.stop(); });
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  icpId = ((await runProspectingTool(pg.ctx, "create-icp", { name: "Dentists", markets: ["GB"] }, run())).data as { icp: { id: string } }).icp.id;
  otherIcp = ((await runProspectingTool(pg.ctx, "create-icp", { name: "Other", markets: ["GB"] }, run(OTHER))).data as { icp: { id: string } }).icp.id;
});

async function seed(email: string, over: { status?: string; days?: number; companyId?: string } = {}): Promise<string> {
  const id = randomUUID();
  await pg.client.query(
    `INSERT INTO ${NAMESPACE}.candidates (id, company_id, icp_id, person_name, email, org_domain, country, entity_type, basis_proposed, provenance, status, created_at)
     VALUES ($1, $2, $3, 'Person', $4, 'x.test', 'GB', 'company', 'legitimate_interest', '{"url":"https://x.test/"}'::jsonb, $5, $6)`,
    [id, over.companyId ?? CO, over.companyId ? otherIcp : icpId, email, over.status ?? "new", ago(over.days ?? 0)],
  );
  return id;
}
const emails = async () => ((await pg.client.query(`SELECT email FROM ${NAMESPACE}.candidates ORDER BY email`)).rows as Array<{ email: string }>).map((r) => r.email);
const tombs = async () => (await pg.client.query(`SELECT company_id, kind, hash, reason FROM ${NAMESPACE}.tombstones ORDER BY hash`)).rows as Array<{ company_id: string; kind: string; hash: string; reason: string }>;

describe("purgeCutoff", () => {
  it("is 30 days before now", () => {
    expect(purgeCutoff(NOW).toISOString()).toBe("2026-11-18T12:00:00.000Z");
  });
});

describe.skipIf(!available)("purge-candidates", () => {
  it("an unpromoted row 31 days old is purged and only its hash stays; younger, promoting and promoted rows stay", async () => {
    await seed("old@old.test", { days: 31 });
    await seed("older-excluded@old.test", { days: 90, status: "excluded" });
    await seed("young@young.test", { days: 29 });
    await seed("promoted@p.test", { days: 60, status: "promoted" });
    await seed("promoting@p.test", { days: 60, status: "promoting" });
    await seed("accepted@p.test", { days: 60, status: "accepted" });
    const result = await purgeCandidates(pg.ctx, { now: NOW });
    expect(result).toMatchObject({ purged: 2, tombstoned: 2, more: false, dryRun: false });
    expect(await emails()).toEqual(["accepted@p.test", "promoted@p.test", "promoting@p.test", "young@young.test"]);
    const rows = await tombs();
    expect(rows.map((r) => r.hash).sort()).toEqual([tombstoneHash("old@old.test"), tombstoneHash("older-excluded@old.test")].sort());
    expect(rows.every((r) => r.reason === "purged" && r.kind === "email" && r.company_id === CO)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("old.test");
    // A second run finds nothing.
    expect(await purgeCandidates(pg.ctx, { now: NOW })).toMatchObject({ purged: 0, tombstoned: 0 });
  });

  it("dryRun counts and changes nothing; a company can be purged alone", async () => {
    await seed("a@a.test", { days: 40 });
    await seed("b@b.test", { days: 40, companyId: OTHER });
    expect(await purgeCandidates(pg.ctx, { now: NOW, dryRun: true, companyId: CO })).toMatchObject({ purged: 1, dryRun: true });
    expect(await emails()).toEqual(["a@a.test", "b@b.test"]);
    expect(await purgeCandidates(pg.ctx, { now: NOW, companyId: CO })).toMatchObject({ purged: 1 });
    expect(await emails()).toEqual(["b@b.test"]);
    expect(await purgeCandidates(pg.ctx, { now: NOW })).toMatchObject({ purged: 1 });
    expect(await emails()).toEqual([]);
  });

  it("a person already tombstoned does not break the batch, and a large batch is taken whole", async () => {
    for (let i = 0; i < 520; i++) await seed(`p${i}@p${i}.test`, { days: 45 });
    await pg.client.query(`INSERT INTO ${NAMESPACE}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'email', $2, 'rejected')`, [CO, tombstoneHash("p0@p0.test")]);
    const result = await purgeCandidates(pg.ctx, { now: NOW });
    expect(result).toMatchObject({ purged: 520, tombstoned: 519, more: false });
    expect(await tombs()).toHaveLength(520);
  });

  it("the owner tool runs it for the caller's company only", async () => {
    await seed("a@a.test", { days: 45 });
    await seed("b@b.test", { days: 45, companyId: OTHER });
    const r = await runProspectingTool(pg.ctx, "purge-candidates", {}, run());
    expect((r.data as { purge: { purged: number } }).purge.purged).toBe(1);
    expect(await emails()).toEqual(["b@b.test"]);
  });
});

describe.skipIf(!available)("erasure leaves only a hash", () => {
  it("contact.erase.requested deletes the candidate in every ICP and keeps a hash, no address", async () => {
    await seed("ann@acme.test");
    await seed("bob@globex.test");
    await pg.deliver(pluginEvent("partnersinbiz.crm", HANDOFF_EVENTS.contactEraseRequested), CO, { key: "erase:r1", requestId: "r1", subject: { email: "ANN@acme.test" }, scope: "all", reason: "data_subject_request", approvedByUserId: "owner-1", requestedAt: NOW.toISOString(), source: "partnersinbiz.crm" });
    expect(await emails()).toEqual(["bob@globex.test"]);
    const rows = await tombs();
    expect(rows).toEqual([{ company_id: CO, kind: "email", hash: tombstoneHash("ann@acme.test"), reason: "erased" }]);
    expect(JSON.stringify(rows)).not.toContain("acme");
    // The person is no longer in the export; only the hash fact is.
    const out = await exportPersonData(pg.ctx, CO, { email: "ann@acme.test" });
    expect(out.data.candidates).toEqual([]);
    expect(out.data.tombstone).toMatchObject({ hash: tombstoneHash("ann@acme.test"), reason: "erased" });
  });
});

describe.skipIf(!available)("exports", () => {
  it("export-tombstones pages hashes of this company only", async () => {
    for (let i = 0; i < 5; i++) await pg.client.query(`INSERT INTO ${NAMESPACE}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'email', $2, 'rejected')`, [CO, tombstoneHash(`t${i}@t.test`)]);
    await pg.client.query(`INSERT INTO ${NAMESPACE}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'domain', $2, 'rejected')`, [CO, tombstoneHash("t.test")]);
    await pg.client.query(`INSERT INTO ${NAMESPACE}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'email', $2, 'rejected')`, [OTHER, tombstoneHash("other@o.test")]);
    const seen: string[] = [];
    let after: string | null = null;
    for (let page = 0; page < 5; page++) {
      const out = await exportTombstones(pg.ctx, CO, { after, limit: 4 });
      expect(out.total).toBe(6);
      seen.push(...out.tombstones.map((t) => `${t.kind}:${t.hash}`));
      after = out.nextAfter;
      if (!after) break;
    }
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
    expect(seen).not.toContain(`email:${tombstoneHash("other@o.test")}`);
    await expect(exportTombstones(pg.ctx, CO, { after: "x'; DROP" })).rejects.toThrow("cursor");
    const viaTool = await runProspectingTool(pg.ctx, "export-tombstones", {}, run());
    expect((viaTool.data as { total: number }).total).toBe(6);
  });

  it("export-person-data returns the person's rows in this company only", async () => {
    await seed("ann@acme.test");
    await seed("ann@acme.test", { companyId: OTHER });
    const out = await exportPersonData(pg.ctx, CO, { email: " Ann@Acme.test " });
    expect(out.counts).toEqual({ candidates: 1 });
    expect(out.data.candidates[0]).toMatchObject({ email: "ann@acme.test", icp_name: "Dentists", status: "new" });
    await expect(exportPersonData(pg.ctx, CO, {})).rejects.toThrow("email");
  });
});

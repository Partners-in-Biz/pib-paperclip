/** The tranche snapshot Campaigns stores with a tranche approval (W1-21), on a real Postgres, and its route. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext, PluginEvent, ToolRunContext } from "@paperclipai/plugin-sdk";
import { PIB_PLUGINS, PROSPECTING_ROUTE_EVENTS } from "@partnersinbiz/pib-plugin-kit";
import { runProspectingTool } from "../src/tools.js";
import { registerTrancheRoute, trancheHash, trancheSnapshot } from "../src/tranche.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const NS = "plugin_prospecting_8ed884ee55";
const CO = "co-1";
let pg: PgHarness;
let icpId = "";
const run = (companyId = CO): ToolRunContext => ({ companyId, agentId: "agent-1", runId: "run-1", projectId: "" }) as ToolRunContext;

beforeAll(async () => { if (available) pg = await startPg(); }, 120_000);
afterAll(async () => { if (available) await pg?.stop(); });
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  icpId = ((await runProspectingTool(pg.ctx, "create-icp", { name: "Dentists", markets: ["GB", "ZA"], positive: ["Owns a practice"] }, run())).data as { icp: { id: string } }).icp.id;
});

/** Accepted with a verified email unless `over` says otherwise. */
async function seed(email: string | null, over: { status?: string; fit?: number; country?: string | null; basis?: string; reason?: string | null; emailStatus?: string; outcome?: string | null } = {}): Promise<string> {
  const id = randomUUID();
  await pg.client.query(
    `INSERT INTO ${NS}.candidates (id, company_id, icp_id, person_name, title, email, org_name, org_domain, country, entity_type, basis_proposed, fit, status, excluded_reason, email_status, email_outcome)
     VALUES ($1, $2, $3, 'Person', 'Owner', $4, 'Smile Ltd', 'smile.test', $5, 'company', $6, $7, $8, $9, $10, $11)`,
    [id, CO, icpId, email, over.country === undefined ? "GB" : over.country, over.basis ?? "legitimate_interest", over.fit ?? 70, over.status ?? "accepted", over.reason ?? null, over.emailStatus ?? "verified", over.outcome === undefined ? "verified" : over.outcome],
  );
  return id;
}

describe("trancheHash (pure)", () => {
  it("is order-free and changes with one row more, one less or a swapped address", () => {
    const a = { id: "1", email: "a@x.test" };
    const b = { id: "2", email: "B@x.test" };
    expect(trancheHash([a, b])).toBe(trancheHash([b, a]));
    expect(trancheHash([a, b])).toBe(trancheHash([a, { id: "2", email: "b@x.test" }]));
    expect(trancheHash([a])).not.toBe(trancheHash([a, b]));
    expect(trancheHash([a, b])).not.toBe(trancheHash([a, { id: "2", email: "c@x.test" }]));
  });
});

describe.skipIf(!available)("trancheSnapshot", () => {
  it("returns the criteria and hash, the accepted rows only, the breakdowns, clients left out and 10 samples without addresses", async () => {
    for (let i = 0; i < 12; i++) await seed(`p${i}@x.test`, { fit: 50 + i, country: i < 8 ? "GB" : i < 11 ? "ZA" : null, basis: i === 0 ? "consent_request" : "legitimate_interest" });
    await seed("scored@x.test", { status: "scored" });
    await seed("client@x.test", { status: "excluded", reason: "client" });
    await seed("supp@x.test", { status: "excluded", reason: "suppressed" });
    const s = (await trancheSnapshot(pg.ctx, CO, icpId))!;
    expect(s.icp).toMatchObject({ id: icpId, name: "Dentists", scope: "own", criteria: { markets: ["GB", "ZA"], positive: ["Owns a practice"] } });
    expect(s.icp.criteriaHash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.icp.criteria).not.toHaveProperty("criteriaHash");
    expect(s.tranche).toMatchObject({ count: 12, accepted: 12, awaiting: 0, byBasis: { legitimate_interest: 11, consent_request: 1 }, byCountry: { GB: 8, ZA: 3, unknown: 1 }, clientsExcluded: 1 });
    expect(s.tranche.samples).toHaveLength(10);
    expect(s.tranche.samples[0]).toEqual({ personName: "Person", title: "Owner", orgName: "Smile Ltd", orgDomain: "smile.test", country: null, basis: "legitimate_interest", fit: 61 });
    expect(JSON.stringify(s)).not.toContain("@x.test");
  });

  it("a criteria edit changes criteriaHash; a tranche change changes the tranche hash; another company gets null", async () => {
    const id = await seed("a@x.test");
    const before = (await trancheSnapshot(pg.ctx, CO, icpId))!;
    await runProspectingTool(pg.ctx, "update-icp", { icpId, keywords: ["implants"] }, run());
    const edited = (await trancheSnapshot(pg.ctx, CO, icpId))!;
    expect(edited.icp.criteriaHash).not.toBe(before.icp.criteriaHash);
    expect(edited.tranche.hash).toBe(before.tranche.hash);
    await pg.client.query(`UPDATE ${NS}.candidates SET status = 'rejected' WHERE id = $1`, [id]);
    const emptied = (await trancheSnapshot(pg.ctx, CO, icpId))!;
    expect(emptied.tranche).toMatchObject({ count: 0 });
    expect(emptied.tranche.hash).not.toBe(before.tranche.hash);
    expect(await trancheSnapshot(pg.ctx, "co-2", icpId)).toBeNull();
  });
});

describe.skipIf(!available)("G2: the tranche is the verified rows (W2-14)", () => {
  it("counts accepted, verified and awaiting; the hash, breakdowns and samples cover the verified rows only", async () => {
    const a = await seed("a@x.test", { country: "GB" });
    const b = await seed("b@x.test", { country: "ZA" });
    await seed("never@x.test", { emailStatus: "unknown", outcome: null, country: "FR", fit: 99 });
    await seed("pending@x.test", { emailStatus: "unknown", outcome: "pending", country: "FR", fit: 99 });
    await seed(null, { emailStatus: "unknown", outcome: null, country: "FR", fit: 99 });
    await seed("bad@x.test", { status: "excluded", reason: "email_not_sendable", emailStatus: "unknown", outcome: "not_sendable" });
    await seed("scored@x.test", { status: "scored", emailStatus: "unknown", outcome: null });
    const { tranche } = (await trancheSnapshot(pg.ctx, CO, icpId))!;
    expect(tranche).toMatchObject({ count: 2, accepted: 5, awaiting: 3, byCountry: { GB: 1, ZA: 1 }, byBasis: { legitimate_interest: 2 } });
    expect(tranche.hash).toBe(trancheHash([{ id: a, email: "a@x.test" }, { id: b, email: "b@x.test" }]));
    expect(tranche.samples.map((s) => s.country).sort()).toEqual(["GB", "ZA"]);
  });

  it("another accepted row awaiting its check does not change the hash; its verified email does", async () => {
    await seed("a@x.test");
    const before = (await trancheSnapshot(pg.ctx, CO, icpId))!.tranche;
    const id = await seed("b@x.test", { emailStatus: "unknown", outcome: "pending" });
    const waiting = (await trancheSnapshot(pg.ctx, CO, icpId))!.tranche;
    expect(waiting).toMatchObject({ count: 1, accepted: 2, awaiting: 1, hash: before.hash });
    await pg.client.query(`UPDATE ${NS}.candidates SET email_status = 'verified', email_outcome = 'verified' WHERE id = $1`, [id]);
    const after = (await trancheSnapshot(pg.ctx, CO, icpId))!.tranche;
    expect(after).toMatchObject({ count: 2, accepted: 2, awaiting: 0 });
    expect(after.hash).not.toBe(before.hash);
  });
});

describe.skipIf(!available)("the route", () => {
  type Handler = (event: PluginEvent) => Promise<void>;
  function wire(query?: PluginContext["db"]["query"]) {
    const handlers = new Map<string, Handler[]>();
    const emitted: Array<{ name: string; companyId: string; payload: Record<string, unknown> }> = [];
    registerTrancheRoute({
      db: query ? { ...pg.ctx.db, query } : pg.ctx.db,
      logger: pg.ctx.logger,
      events: {
        on: (type: string, h: Handler) => void handlers.set(type, [...(handlers.get(type) ?? []), h]),
        emit: async (name: string, companyId: string, payload: unknown) => void emitted.push({ name, companyId, payload: payload as Record<string, unknown> }),
      },
    } as never);
    const send = async (from: string, companyId: string, payload: Record<string, unknown>) => {
      const type = `plugin.${from}.${PROSPECTING_ROUTE_EVENTS.trancheRequested}`;
      for (const h of handlers.get(type) ?? []) await h({ eventType: type, companyId, payload } as PluginEvent);
    };
    return { handlers, emitted, send };
  }

  it.each([["the verified rows", "ORDER BY fit"], ["the counts", "AS awaiting"]])("a failed read of %s answers failed, never a snapshot with a zero", async (_what, part) => {
    await seed("a@x.test");
    const { emitted, send } = wire((async (sql: string, params?: unknown[]) => { if (sql.includes(part)) throw new Error("db down"); return pg.ctx.db.query(sql, params); }) as PluginContext["db"]["query"]);
    await send(PIB_PLUGINS.campaigns, CO, { requestId: "r1", icpId });
    expect(emitted).toEqual([{ name: PROSPECTING_ROUTE_EVENTS.trancheFailed, companyId: CO, payload: { requestId: "r1", reason: "db down" } }]);
  });

  it("answers Campaigns for its company only; another plugin is never heard", async () => {
    await seed("a@x.test");
    const { handlers, emitted, send } = wire();
    expect([...handlers.keys()]).toEqual([`plugin.${PIB_PLUGINS.campaigns}.${PROSPECTING_ROUTE_EVENTS.trancheRequested}`]);
    await send("partnersinbiz.crm", CO, { requestId: "r0", icpId });
    expect(emitted).toEqual([]);
    await send(PIB_PLUGINS.campaigns, CO, { requestId: "r1", icpId });
    expect(emitted[0]).toMatchObject({ name: PROSPECTING_ROUTE_EVENTS.trancheRead, companyId: CO, payload: { requestId: "r1", snapshot: { icp: { id: icpId }, tranche: { count: 1 } } } });
    await send(PIB_PLUGINS.campaigns, "co-2", { requestId: "r2", icpId });
    expect(emitted[1]).toEqual({ name: PROSPECTING_ROUTE_EVENTS.trancheFailed, companyId: "co-2", payload: { requestId: "r2", reason: "icp_not_found" } });
    await send(PIB_PLUGINS.campaigns, CO, { requestId: "r3", icpId: "bad id!" });
    expect(emitted[2]).toMatchObject({ name: PROSPECTING_ROUTE_EVENTS.trancheFailed, payload: { reason: "invalid_input" } });
    await send(PIB_PLUGINS.campaigns, CO, { icpId });
    expect(emitted).toHaveLength(3);
  });

  it("S5-07: with an approval it also answers the contacts promoted under that one, changing nothing", async () => {
    await seed("a@x.test");
    const row = (id: string, email: string, status: string, approval: string | null, contact: string | null) =>
      pg.client.query(
        `INSERT INTO ${NS}.candidates (id, company_id, icp_id, person_name, email, org_domain, country, entity_type, basis_proposed, status, email_status, email_outcome, promotion_approval, crm_contact_id)
         VALUES ($1, $2, $3, 'Person', $4, 'x.test', 'GB', 'company', 'legitimate_interest', $5, 'verified', 'verified', $6, $7)`,
        [id, CO, icpId, email, status, approval, contact],
      );
    await row("p1", "One@x.test", "promoted", "appr-1", "crm-1");
    await row("p2", "two@x.test", "promoting", "appr-1", null);
    await row("p3", "three@x.test", "promoted", "appr-1", null); // no contact id: counts as pending, never hidden
    await row("p4", "four@x.test", "promoted", "appr-0", "crm-4");
    const rows = async () => (await pg.client.query(`SELECT * FROM ${NS}.candidates ORDER BY id`)).rows;
    const before = await rows();
    const { emitted, send } = wire();
    await send(PIB_PLUGINS.campaigns, CO, { requestId: "r1", icpId, approvalId: "appr-1" });
    expect(emitted[0]!.name).toBe(PROSPECTING_ROUTE_EVENTS.trancheRead);
    expect(emitted[0]!.payload.promoted).toEqual({ approvalId: "appr-1", pending: 2, contacts: [{ contactId: "crm-1", email: "one@x.test" }] });
    await send(PIB_PLUGINS.campaigns, CO, { requestId: "r2", icpId });
    expect(emitted[1]!.payload).not.toHaveProperty("promoted");
    await send(PIB_PLUGINS.campaigns, CO, { requestId: "r3", icpId, approvalId: "bad id!" });
    expect(emitted[2]).toMatchObject({ name: PROSPECTING_ROUTE_EVENTS.trancheFailed, payload: { reason: "invalid_input" } });
    expect(await rows()).toEqual(before);
  });
});

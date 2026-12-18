/** The tranche snapshot Campaigns stores with a tranche approval (W1-21), on a real Postgres, and its route. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginEvent, ToolRunContext } from "@paperclipai/plugin-sdk";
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
afterAll(async () => { if (available) await pg.stop(); });
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  icpId = ((await runProspectingTool(pg.ctx, "create-icp", { name: "Dentists", markets: ["GB", "ZA"], positive: ["Owns a practice"] }, run())).data as { icp: { id: string } }).icp.id;
});

async function seed(email: string, over: { status?: string; fit?: number; country?: string | null; basis?: string; reason?: string | null } = {}): Promise<string> {
  const id = randomUUID();
  await pg.client.query(
    `INSERT INTO ${NS}.candidates (id, company_id, icp_id, person_name, title, email, org_name, org_domain, country, entity_type, basis_proposed, fit, status, excluded_reason)
     VALUES ($1, $2, $3, 'Person', 'Owner', $4, 'Smile Ltd', 'smile.test', $5, 'company', $6, $7, $8, $9)`,
    [id, CO, icpId, email, over.country === undefined ? "GB" : over.country, over.basis ?? "legitimate_interest", over.fit ?? 70, over.status ?? "accepted", over.reason ?? null],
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
    expect(s.tranche).toMatchObject({ count: 12, byBasis: { legitimate_interest: 11, consent_request: 1 }, byCountry: { GB: 8, ZA: 3, unknown: 1 }, clientsExcluded: 1 });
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

describe.skipIf(!available)("the route", () => {
  type Handler = (event: PluginEvent) => Promise<void>;
  function wire() {
    const handlers = new Map<string, Handler[]>();
    const emitted: Array<{ name: string; companyId: string; payload: Record<string, unknown> }> = [];
    registerTrancheRoute({
      db: pg.ctx.db,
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
});

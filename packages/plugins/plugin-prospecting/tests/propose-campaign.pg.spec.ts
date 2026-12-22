/**
 * W1-14 (PAR-20835): `propose-campaign` asks Campaigns for the ICP's draft over the kit request/reply route and waits
 * for the answer. Real Postgres for the ICP; a small bus plays Campaigns (its side is tested in plugin-campaigns
 * `tests/icp-campaign.pg.spec.ts`, and both together in the server's `campaigns-pool-policy-real-route.test.ts`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginEvent, ToolRunContext } from "@paperclipai/plugin-sdk";
import { CAMPAIGNS_ROUTE_EVENTS, PIB_PLUGINS, pluginEvent } from "@partnersinbiz/pib-plugin-kit";
import { registerCampaignsClient } from "../src/campaigns-client.js";
import type { Icp } from "../src/icps.js";
import { runProspectingTool } from "../src/tools.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
let pg: PgHarness;
const run = (companyId: string): ToolRunContext => ({ companyId, agentId: "agent-nia", runId: "run-1", projectId: "" }) as ToolRunContext;

type Handler = (event: PluginEvent) => Promise<void> | void;
const handlers = new Map<string, Handler[]>();
const requests: Array<{ name: string; companyId: string; payload: Record<string, unknown> }> = [];
/** What "Campaigns" does with a request: answer (name, body, company) or stay silent. */
let campaigns: (req: { name: string; companyId: string; payload: Record<string, unknown> }) => { name: string; body: Record<string, unknown>; companyId?: string } | null = () => null;

const deliver = async (eventType: string, companyId: string, payload: unknown) => {
  for (const h of handlers.get(eventType) ?? []) await h({ eventType, companyId, payload } as PluginEvent);
};
const client = registerCampaignsClient({
  events: {
    on: (type: string, h: Handler) => void handlers.set(type, [...(handlers.get(type) ?? []), h]),
    emit: async (name: string, companyId: string, payload: unknown) => {
      const req = { name, companyId, payload: payload as Record<string, unknown> };
      requests.push(req);
      const answer = campaigns(req);
      if (answer) setTimeout(() => void deliver(pluginEvent(PIB_PLUGINS.campaigns, answer.name), answer.companyId ?? companyId, { ...answer.body, requestId: req.payload.requestId }), 5);
    },
  },
} as never);

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});
beforeEach(async () => {
  requests.length = 0;
  campaigns = () => null;
  if (available) await pg.reset();
});

const tool = (name: string, params: unknown, companyId = "co-1") => runProspectingTool(pg.ctx, name, params, run(companyId));
const icpOf = async (params: Record<string, unknown>) => ((await tool("create-icp", params)).data as { icp: Icp }).icp;

describe.skipIf(!available)("propose-campaign", () => {
  it("asks Campaigns for the ICP's draft and returns it; a brand ICP names its brand; no agent id or policy is sent", async () => {
    campaigns = (req) => ({ name: CAMPAIGNS_ROUTE_EVENTS.draftCreated, body: { campaign: { id: "cmp-1", status: "draft", autopilotMode: "safe", icpId: req.payload.icpId, existing: false } } });
    const own = await icpOf({ name: "Cape Town accountants" });
    const out = await tool("propose-campaign", { icpId: own.id });
    expect(out.error).toBeUndefined();
    expect(out.data).toEqual({ icpId: own.id, campaign: { id: "cmp-1", status: "draft", autopilotMode: "safe", icpId: own.id, existing: false } });
    expect(requests).toEqual([{ name: CAMPAIGNS_ROUTE_EVENTS.draftRequested, companyId: "co-1", payload: { name: "Cape Town accountants", description: null, icpId: own.id, requestId: expect.any(String) } }]);

    const brand = await icpOf({ name: "Velox schools", scope: "company:brand-9" });
    await tool("propose-campaign", { icpId: brand.id, name: "Velox: schools", description: "Term 1" });
    expect(requests[1]!.payload).toEqual({ name: "Velox: schools", description: "Term 1", icpId: brand.id, client: "company:brand-9", requestId: expect.any(String) });
  });

  it("a retired or unknown ICP is refused before anything is asked; another company's ICP is unknown", async () => {
    const icp = await icpOf({ name: "Old", status: "retired" });
    expect((await tool("propose-campaign", { icpId: icp.id })).error).toMatch(/retired/);
    expect((await tool("propose-campaign", { icpId: "nope" })).error).toBe("ICP not found");
    const live = await icpOf({ name: "Live" });
    expect((await tool("propose-campaign", { icpId: live.id }, "co-2")).error).toBe("ICP not found");
    expect(requests).toEqual([]);
  });

  it("Campaigns' refusal is passed on in words", async () => {
    campaigns = () => ({ name: CAMPAIGNS_ROUTE_EVENTS.draftFailed, body: { reason: "CRM company brand-9 was not found." } });
    const icp = await icpOf({ name: "Brand", scope: "company:brand-9" });
    expect((await tool("propose-campaign", { icpId: icp.id })).error).toBe("Campaigns refused the draft: CRM company brand-9 was not found.");
  });

  it("no answer is no_ack, and a reply for another company never resolves the request", async () => {
    expect(await client.ask(CAMPAIGNS_ROUTE_EVENTS.draftRequested, "co-1", { name: "x", icpId: "i" }, 30)).toEqual({ ok: false, payload: { reason: "no_ack" } });
    campaigns = () => ({ name: CAMPAIGNS_ROUTE_EVENTS.draftCreated, body: { campaign: { id: "other" } }, companyId: "co-2" });
    expect(await client.ask(CAMPAIGNS_ROUTE_EVENTS.draftRequested, "co-1", { name: "x", icpId: "i" }, 60)).toEqual({ ok: false, payload: { reason: "no_ack" } });
  });
});

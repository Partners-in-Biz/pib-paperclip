/**
 * PAR-21822: Pick from CRM on a client campaign showed "Something went wrong" on the live host. The worker threw a
 * CampaignError (live: "Set the audience to the client's own list (client_list) first ..." and "This client is not in
 * the CRM of this company."), the host answered 502, and Cloudflare swapped the body for "error code: 502", so the page
 * never saw the reason. A known refusal now answers a 200 refusal the page turns back into an Error with the message.
 * A client with no leads is an empty list, not an error.
 */
import { describe, expect, it } from "vitest";
import { boot, CO, seed } from "./helpers/harness.js";

const AGENT = { companyId: CO, agentId: "agent-camp" };
const PAGE = { companyId: CO, actor: { type: "user" as const, userId: "user-peet" } };
type Result = { data?: Record<string, any>; error?: string };
type Reply = { name: "client-leads.read" | "client-leads.failed"; payload: Record<string, unknown> };

/** Boots the worker with a CRM stand-in that answers each `client-leads.requested` with `reply`. */
async function withCrm(reply: (request: Record<string, any>) => Reply) {
  const booted = await boot({ store: seed() });
  booted.emit.mockImplementation(async (name: string, companyId: string, raw: unknown) => {
    if (name !== "client-leads.requested") return;
    const payload = raw as Record<string, unknown>;
    const answer = reply(payload);
    queueMicrotask(() => void booted.harness.emit(`plugin.partnersinbiz.crm.${answer.name}` as `plugin.${string}`, { requestId: payload.requestId, ...answer.payload }, { companyId }));
  });
  return booted;
}

async function clientCampaign(harness: Awaited<ReturnType<typeof boot>>["harness"], audienceMode: string) {
  const made = await harness.executeTool<Result>("create-campaign", { name: `Expo ${audienceMode}`, client: "company:acme", audienceMode }, AGENT);
  expect(made.error).toBeUndefined();
  return String(made.data!.id);
}

const refusal = (message: RegExp) => ({ ok: false, refused: true, code: "CAMPAIGN_REFUSED", message: expect.stringMatching(message) });

describe("Pick from CRM on a client campaign (PAR-21822)", () => {
  it("a client campaign that is not on the client's list answers a refusal with the reason, not a thrown 502", async () => {
    const { harness } = await withCrm(() => ({ name: "client-leads.read", payload: {} }));
    const campaignId = await clientCampaign(harness, "client_contacts");
    await expect(harness.performAction("campaigns.audience-leads", { campaignId }, PAGE)).resolves.toMatchObject(refusal(/client_list/));
    await expect(harness.performAction("campaigns.audience-pick-leads", { campaignId, leadIds: ["l1"] }, PAGE)).resolves.toMatchObject(refusal(/client_list/));
  });

  it("the CRM saying the client is not there is a refusal with that text", async () => {
    const { harness } = await withCrm(() => ({ name: "client-leads.failed", payload: { reason: "no_client" } }));
    const campaignId = await clientCampaign(harness, "client_list");
    await expect(harness.performAction("campaigns.audience-leads", { campaignId }, PAGE)).resolves.toMatchObject(refusal(/not in the CRM of this company/));
    await expect(harness.performAction("campaigns.audience-pick-leads", { campaignId, leadIds: ["l1"] }, PAGE)).resolves.toMatchObject(refusal(/not in the CRM of this company/));
  });

  it("a client with no leads gives an empty list", async () => {
    const { harness } = await withCrm((request) => ({ name: "client-leads.read", payload: { clientKind: request.clientKind, clientRef: request.clientRef, leads: [], nextCursor: null } }));
    const campaignId = await clientCampaign(harness, "client_list");
    await expect(harness.performAction("campaigns.audience-leads", { campaignId }, PAGE)).resolves.toEqual({ listName: "Expo client_list", leads: [], nextCursor: null });
  });

  it("a pick with nothing ticked is a refusal; a missing campaign id too", async () => {
    const { harness } = await withCrm(() => ({ name: "client-leads.read", payload: {} }));
    const campaignId = await clientCampaign(harness, "client_list");
    await expect(harness.performAction("campaigns.audience-pick-leads", { campaignId, leadIds: [] }, PAGE)).resolves.toMatchObject(refusal(/Tick at least one lead/));
    await expect(harness.performAction("campaigns.audience-leads", {}, PAGE)).resolves.toMatchObject(refusal(/campaignId/));
  });
});

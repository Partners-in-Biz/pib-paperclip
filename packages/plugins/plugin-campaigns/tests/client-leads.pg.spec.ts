/**
 * Stage 4e (plan PAR-9192 rev 2, section 7): a lead without consent cannot be picked; ticked leads are copied to the
 * client's list with the CRM lead id; a CRM erase removes the copied row (this company's only).
 */
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clientLeadsForPicker, pickClientLeads } from "../src/audience-import.js";
import { onClientLeadsErased, type ClientLeadsReader, type CrmClientLead } from "../src/client-leads.js";
import { addAudienceMember, addSuppression, insertCampaign, listAudienceMembers } from "../src/db.js";
import type { CampaignDraft } from "../src/domain.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const CO = "c";
const ACME = { kind: "company" as const, id: "acme" };
const ON = { granted: true, active: true };

const draft: CampaignDraft = {
  id: "camp", companyId: CO, name: "Expo", description: "", status: "draft", fromName: "Acme", fromLocal: "hello", replyTo: null, audienceTags: [],
  startAt: null, endAt: null, approvalIssueId: null, winnerVariant: null, clientKind: "company", clientRef: "acme", clientName: "Acme",
  audienceMode: "client_list", delivery: "email", ownerUserId: "user-peet", ownerAgentId: null,
};

const lead = (leadId: string, over: Partial<CrmClientLead> = {}): CrmClientLead => ({
  leadId, name: `Lead ${leadId}`, email: `${leadId}@acme.test`, phone: null, handle: null, platform: null, source: "website form", capturedAt: null,
  reachable: true, unreachableReason: null, consent: { email: ON, sms: null }, ...over,
});

// Two pages: the reader walks the cursor to find every ticked lead.
const LEADS = [
  lead("l1"),
  lead("l2", { phone: "082 111 0001", consent: { email: null, sms: ON } }),
  lead("nocon", { consent: { email: null, sms: null } }),
  lead("social", { email: null, handle: "@s", reachable: false, unreachableReason: "social_only" }),
  lead("gone", { email: "eve@gone.test" }),
];
const reader: ClientLeadsReader = async (companyId, client, cursor) => {
  if (companyId !== CO || client.id !== "acme") return { status: "failed", reason: "no_client" };
  return cursor ? { status: "read", leads: LEADS.slice(3), nextCursor: null } : { status: "read", leads: LEADS.slice(0, 3), nextCursor: "p2" };
};

describe.skipIf(!available)("pick a client's leads (postgres)", () => {
  let h: PgHarness;
  beforeAll(async () => { h = await startPg(); }, 60_000);
  afterAll(async () => { await h?.stop(); });
  beforeEach(async () => {
    await h.reset();
    await insertCampaign(h.ctx, draft);
    await addSuppression(h.ctx, { companyId: CO, email: "eve@gone.test", reason: "unsubscribe", scope: "marketing", source: "test", contactId: null, campaignId: null, senderKey: "company:acme" });
  });

  it("lists the leads with why one cannot be ticked", async () => {
    const page = await clientLeadsForPicker(h.ctx, CO, draft, null, reader);
    expect(page.nextCursor).toBe("p2");
    expect(page.leads.map((l) => [l.leadId, l.pickable, l.blocked])).toEqual([["l1", true, null], ["l2", true, null], ["nocon", false, "no_consent"]]);
    const second = await clientLeadsForPicker(h.ctx, CO, draft, "p2", reader);
    expect(second.leads.find((l) => l.leadId === "social")).toMatchObject({ pickable: false, blocked: "not_reachable" });
  });

  it("a lead without consent cannot be picked: the whole pick is refused and nothing is written", async () => {
    await expect(pickClientLeads(h.ctx, CO, draft, ["l1", "nocon"], "user:peet", reader)).rejects.toThrow(/no consent on record/);
    await expect(pickClientLeads(h.ctx, CO, draft, ["social"], "user:peet", reader)).rejects.toThrow(/not reachable/);
    await expect(pickClientLeads(h.ctx, CO, draft, ["l1", "not-a-lead"], "user:peet", reader)).rejects.toThrow(/Not a lead of this client: not-a-lead/);
    expect(await listAudienceMembers(h.ctx, CO, ACME)).toEqual([]);
  });

  it("ticked leads are copied with the CRM lead id and only their consented channels; a CRM erase removes the copied row", async () => {
    const result = await pickClientLeads(h.ctx, CO, draft, ["l1", "l2", "gone"], "user:peet", reader);
    expect(result).toMatchObject({ added: 2, counts: { new: 2, suppressed: 1 }, listName: "Expo" });
    const rows = await listAudienceMembers(h.ctx, CO, ACME);
    expect(rows.map((r) => [r.crmLeadId, r.email, r.phone, r.lawfulBasis, r.source])).toEqual([
      ["l1", "l1@acme.test", null, "consent", "CRM lead: website form"],
      // Email without email consent stays behind.
      ["l2", null, "+27821110001", "consent", "CRM lead: website form"],
    ]);
    expect((await clientLeadsForPicker(h.ctx, CO, draft, null, reader)).leads.find((l) => l.leadId === "l1")?.added).toBe(true);

    // Another company's row with the same lead id is not touched.
    await addAudienceMember(h.ctx, { companyId: "other", client: ACME, listName: "Expo", email: "l1@acme.test", source: "x", lawfulBasis: "consent", crmLeadId: "l1" });
    const erase = (companyId: string, leadIds: unknown) => onClientLeadsErased(h.ctx, { eventType: "plugin.partnersinbiz.crm.client-lead.erased", companyId, payload: { key: "k", leadIds } } as unknown as PluginEvent);
    expect(await erase(CO, ["l1"])).toBe(1);
    expect((await listAudienceMembers(h.ctx, CO, ACME)).map((r) => r.crmLeadId)).toEqual(["l2"]);
    expect(await listAudienceMembers(h.ctx, "other", ACME)).toHaveLength(1);
    // A re-sent hand-off is a no-op; junk payloads do nothing.
    expect(await erase(CO, ["l1"])).toBe(0);
    expect(await erase(CO, "l2")).toBe(0);
  });

  it("an own campaign cannot pick a client's leads", async () => {
    const own = { ...draft, id: "own", clientRef: null, clientKind: null, clientName: null, audienceMode: "tags", audienceTags: ["expo"] } as CampaignDraft;
    await expect(clientLeadsForPicker(h.ctx, CO, own, null, reader)).rejects.toThrow(/client's leads are for that client's campaign/);
  });
});

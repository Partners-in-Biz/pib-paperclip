import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { NAMESPACE } from "../src/namespace.js";
import { readPartnerApprovalDecided } from "@partnersinbiz/pib-plugin-kit";
import { notAppliedMessage, resendDelayMinutes, sweepStaleCreating } from "../src/approvals.js";
import { createFakeDb, type Row, type Store } from "./helpers/fake-db.js";

const PAR = "co-par"; // the company asking (Billing, Social, SEO or Studio runs here)
const PARA = "co-para"; // the partner organization bound to CRM company crm-books
const LINK = "link-1";
const BILLING_REQUESTED = "plugin.partnersinbiz.billing.partner-approval.requested";
const BILLING_APPLIED = "plugin.partnersinbiz.billing.partner-approval.applied";
const DECIDED = "plugin.partnersinbiz.partners.partner-approval.decided";

async function boot(linkStatus = "active") {
  const store: Store = {
    links: [{ id: LINK, company_a_id: PAR, company_b_id: PARA, accepted_a: true, accepted_b: true, status: linkStatus }],
    grants: [],
    handoffs: [],
    invites: [],
    partner_approvals: [],
    link_crm_bindings: [
      { id: "b1", link_id: LINK, company_id: PAR, crm_company_id: "crm-books", crm_company_name: "Partners in Books", auto_mirror_invoices: true },
      { id: "b2", link_id: LINK, company_id: PARA, crm_company_id: "crm-pib", crm_company_name: "Partners in Biz", auto_mirror_invoices: true },
    ],
  };
  // The partner's click needs the host's respond capability, which the plugin itself never holds.
  const harness = createTestHarness({ manifest: { ...manifest, capabilities: [...manifest.capabilities, "issue.interactions.respond"] }, config: { requireOwnerForGrants: true } });
  harness.seed({
    companies: [
      { id: PAR, name: "Partners in Biz", issuePrefix: "PAR" } as never,
      { id: PARA, name: "Partners in Books", issuePrefix: "PARA" } as never,
    ],
    accessMembers: [{ id: "m1", companyId: PARA, principalType: "user", principalId: "u-books", status: "active", membershipRole: "owner", grants: [], createdAt: new Date(), updatedAt: new Date() }],
  });
  (harness.ctx as unknown as { db: unknown }).db = createFakeDb(store, { namespace: NAMESPACE });
  await plugin.definition.setup(harness.ctx);
  const decided: PluginEvent[] = [];
  harness.ctx.events.on(DECIDED as never, async (event) => void decided.push(event));
  return { harness, store, decided };
}

const request = (over: Record<string, unknown> = {}) => ({
  key: "quote:q-1",
  kind: "quote",
  originRef: "q-1",
  crmCompanyId: "crm-books",
  title: "Q-0007 website rebuild",
  summary: "R 42 000 incl. VAT",
  detailsMarkdown: "- Design\n- Build",
  previewUrl: "https://preview.partnersinbiz.online/a/abc",
  version: "v1",
  ...over,
});

async function partnerIssues(harness: Awaited<ReturnType<typeof boot>>["harness"]) {
  return harness.ctx.issues.list({ companyId: PARA });
}

describe("In-Paperclip partner approvals (M6)", () => {
  it("opens a one-click card in the bound partner org, once, and nowhere for an unbound client", async () => {
    const { harness, store } = await boot();
    await harness.emit(BILLING_REQUESTED as never, request(), { companyId: PAR });
    await harness.emit(BILLING_REQUESTED as never, request(), { companyId: PAR }); // an origin retry
    const issues = await partnerIssues(harness);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.title).toContain("Q-0007 website rebuild");
    const cards = await harness.ctx.issues.listInteractions(issues[0]!.id, PARA);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: "request_confirmation", status: "pending" });
    expect((cards[0] as { payload: { acceptLabel: string; rejectRequiresReason: boolean } }).payload).toMatchObject({ acceptLabel: "Approve", rejectRequiresReason: true });
    expect(store.partner_approvals).toHaveLength(1);
    expect(store.partner_approvals![0]).toMatchObject({ status: "open", origin_company_id: PAR, partner_company_id: PARA });

    // A client that is not bound to a partner org: no row, no issue, the preview link stays the only path.
    await harness.emit(BILLING_REQUESTED as never, request({ key: "quote:q-2", originRef: "q-2", crmCompanyId: "crm-someone-else" }), { companyId: PAR });
    expect(await partnerIssues(harness)).toHaveLength(1);
    expect(store.partner_approvals).toHaveLength(1);
  });

  it("does nothing when the link is not active or a plugin asks for a kind that is not its own", async () => {
    const pending = await boot("pending");
    await pending.harness.emit(BILLING_REQUESTED as never, request(), { companyId: PAR });
    expect(await partnerIssues(pending.harness)).toHaveLength(0);

    const { harness } = await boot();
    // Billing cannot open a Studio sign-off.
    await harness.emit(BILLING_REQUESTED as never, request({ kind: "studio_signoff", key: "studio_signoff:a-1" }), { companyId: PAR });
    expect(await partnerIssues(harness)).toHaveLength(0);
  });

  it("syncs the partner's decision back once, re-sends it until acknowledged, then stops", async () => {
    const { harness, store, decided } = await boot();
    await harness.emit(BILLING_REQUESTED as never, request(), { companyId: PAR });
    const [issue] = await partnerIssues(harness);
    const [card] = await harness.ctx.issues.listInteractions(issue!.id, PARA);

    await harness.runJob("approval-sync");
    expect(decided).toHaveLength(0); // still pending

    await harness.ctx.issues.respondInteraction(issue!.id, card!.id, { action: "accept", actorUserId: "u-books" }, PARA);
    await harness.runJob("approval-sync");
    expect(decided).toHaveLength(1);
    expect(decided[0]!.companyId).toBe(PAR);
    // The origin plugins read it with the kit's reader: the two sides agree on the shape.
    expect(readPartnerApprovalDecided(decided[0]!, ["quote"])).toMatchObject({ key: "quote:q-1", decision: "approved" });
    expect(decided[0]!.payload).toMatchObject({ key: "quote:q-1", kind: "quote", originRef: "q-1", decision: "approved", version: "v1", partnerCompanyId: PARA });
    expect(store.partner_approvals![0]).toMatchObject({ status: "decided", decision: "approved", deliveries: 1 });
    expect((await harness.ctx.issues.get(issue!.id, PARA))!.status).not.toBe("done");

    // Not yet acknowledged, but inside the backoff window: no second send.
    await harness.runJob("approval-sync");
    expect(decided).toHaveLength(1);
    // Past the window: re-sent (the origin may have missed it), same payload, never re-decided.
    store.partner_approvals![0]!.last_delivery_at = new Date(Date.now() - 3 * 60_000).toISOString();
    await harness.runJob("approval-sync");
    expect(decided).toHaveLength(2);
    expect(decided[1]!.payload).toEqual(decided[0]!.payload);

    // The origin applied it: acknowledged, never sent again.
    await harness.emit(BILLING_APPLIED as never, { key: "quote:q-1", outcome: "applied" }, { companyId: PAR });
    expect(store.partner_approvals![0]).toMatchObject({ status: "applied", outcome: "applied" });
    expect((await harness.ctx.issues.get(issue!.id, PARA))!.status).toBe("done");
    store.partner_approvals![0]!.last_delivery_at = new Date(Date.now() - 3 * 3_600_000).toISOString();
    await harness.runJob("approval-sync");
    expect(decided).toHaveLength(2);
  });

  it("reports 'request changes' as changes_requested", async () => {
    const { harness, decided } = await boot();
    await harness.emit(BILLING_REQUESTED as never, request(), { companyId: PAR });
    const [issue] = await partnerIssues(harness);
    const [card] = await harness.ctx.issues.listInteractions(issue!.id, PARA);
    await harness.ctx.issues.respondInteraction(issue!.id, card!.id, { action: "reject", actorUserId: "u-books", reason: "Lower the deposit" }, PARA);
    await harness.runJob("approval-sync");
    expect(decided).toHaveLength(1);
    expect(decided[0]!.payload).toMatchObject({ decision: "changes_requested" });
  });

  it.each(["not_open", "stale", "gone"])("a decision the sender could not apply (%s) is stored, said so in plain words, and the issue stays open", async (outcome) => {
    const { harness, store } = await boot();
    await harness.emit(BILLING_REQUESTED as never, request(), { companyId: PAR });
    const [issue] = await partnerIssues(harness);
    const [card] = await harness.ctx.issues.listInteractions(issue!.id, PARA);
    await harness.ctx.issues.respondInteraction(issue!.id, card!.id, { action: "accept", actorUserId: "u-books" }, PARA);
    await harness.runJob("approval-sync");
    // Recorded, not yet "sent" or finished.
    let comments = await harness.ctx.issues.listComments(issue!.id, PARA);
    expect(comments.map((c) => c.body).join("\n")).toContain("was recorded");
    expect(comments.map((c) => c.body).join("\n")).not.toContain("was sent to the sender");
    expect((await harness.ctx.issues.get(issue!.id, PARA))!.status).not.toBe("done");

    await harness.emit(BILLING_APPLIED as never, { key: "quote:q-1", outcome }, { companyId: PAR });
    await harness.emit(BILLING_APPLIED as never, { key: "quote:q-1", outcome }, { companyId: PAR }); // a repeat says nothing new
    expect(store.partner_approvals![0]).toMatchObject({ status: "applied", outcome });
    comments = await harness.ctx.issues.listComments(issue!.id, PARA);
    const notApplied = comments.filter((c) => c.body.includes("NOT applied"));
    expect(notApplied).toHaveLength(1);
    expect(notApplied[0]!.body).toBe(notAppliedMessage(outcome, "Partners in Biz"));
    expect((await harness.ctx.issues.get(issue!.id, PARA))!.status).not.toBe("done");
  });

  it("frees a request whose card creation crashed (creating for over 10 minutes) so it can be asked again", async () => {
    const { harness, store } = await boot();
    store.partner_approvals!.push({ id: "old", origin_company_id: PAR, key: "quote:q-1", status: "creating", created_at: new Date(Date.now() - 20 * 60_000).toISOString() });
    store.partner_approvals!.push({ id: "fresh", origin_company_id: PAR, key: "quote:q-9", status: "creating", created_at: new Date().toISOString() });
    await harness.runJob("approval-sync");
    expect(store.partner_approvals!.map((r) => r.id)).toEqual(["fresh"]);
    await harness.emit(BILLING_REQUESTED as never, request(), { companyId: PAR });
    expect(await partnerIssues(harness)).toHaveLength(1);
    expect(await sweepStaleCreating(harness.ctx)).toBe(0);
  });

  it("backs off 1, 2, 4 … 60 minutes", () => {
    expect([1, 2, 3, 4, 8].map(resendDelayMinutes)).toEqual([1, 2, 4, 8, 60]);
  });
});

export type { Row };

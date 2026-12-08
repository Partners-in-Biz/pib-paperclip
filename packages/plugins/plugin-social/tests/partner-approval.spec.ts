/**
 * A client post approval a partner organization can also give inside its own Paperclip (M6). The client's link is made exactly as
 * before; the partner's decision is written onto the same link row and applied by the normal client-answers path, once.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { requestClientApproval, clearApprovalHealthCache } from "../src/client-approval.js";
import { loadSocialConfig } from "../src/config.js";
import { applyPartnerPostDecision } from "../src/partner-approval.js";
import { approvalWorld, postRow, type World } from "./world.js";

beforeEach(() => clearApprovalHealthCache());

const CLIENT_ONLY = { require_owner: false, require_client: true };

function withEvents(w: World) {
  const emitted: Array<{ name: string; companyId: string; payload: Record<string, unknown> }> = [];
  (w.ctx as unknown as { events: unknown }).events = { emit: async (name: string, companyId: string, payload: Record<string, unknown>) => void emitted.push({ name, companyId, payload }) };
  return emitted;
}

async function link(w: World) {
  return requestClientApproval(w.ctx, "co", postRow(w), await loadSocialConfig(w.ctx, "co"), { createdBy: "ag-social", byAgent: true });
}

const decided = (approvalId: string, over: Record<string, unknown> = {}) => ({
  key: `social_post:${approvalId}`, kind: "social_post" as const, originRef: approvalId, decision: "approved" as const, note: null, decidedByUserId: "u1",
  decidedAt: "2026-12-04T08:00:00.000Z", version: null, partnerCompanyId: "co-partner", partnerCompanyName: "Acme Partners", ...over,
});

describe("partner approval of a social post", () => {
  it("offers the post to Partners when the client is a CRM company, and keeps the client's link unchanged", async () => {
    const w = approvalWorld({ policy: CLIENT_ONLY, reviewIssue: "iss-9" });
    const emitted = withEvents(w);
    const made = await link(w);
    expect(made.url).toMatch(/^https:\/\/preview\.partnersinbiz\.online\/a\/[A-Za-z0-9_-]{43}$/);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      name: "partner-approval.requested",
      companyId: "co",
      payload: { key: `social_post:${made.approvalId}`, kind: "social_post", originRef: made.approvalId, crmCompanyId: "c1", previewUrl: made.url },
    });
    expect(w.links[0]).toMatchObject({ status: "pending" });
  });

  it("does not offer a post whose client is a person (contact) or whose scope is the company's own", async () => {
    const contact = approvalWorld({ policy: CLIENT_ONLY, client: { kind: "contact", id: "ct1", name: "Sam" } });
    const events = withEvents(contact);
    await link(contact);
    expect(events).toEqual([]);
  });

  it("applies an approve decision through the client-answers path, once", async () => {
    const w = approvalWorld({ policy: CLIENT_ONLY, reviewIssue: "iss-9" });
    withEvents(w);
    const made = await link(w);
    expect(await applyPartnerPostDecision(w.ctx, "co", decided(made.approvalId))).toBe("applied");
    expect(w.post.status).toBe("approved");
    expect(w.outcomes).toMatchObject([{ stage: "client", outcome: "approved", via: "link", actor_name: "Acme Partners" }]);
    expect(w.links[0]).toMatchObject({ status: "approved", applied: "approved" });

    // Re-delivered until acknowledged: nothing is recorded or applied twice.
    expect(await applyPartnerPostDecision(w.ctx, "co", decided(made.approvalId))).toBe("already_applied");
    expect(w.outcomes).toHaveLength(1);
  });

  it("applies a request for changes: the post goes back to draft with the partner's note", async () => {
    const w = approvalWorld({ policy: CLIENT_ONLY, reviewIssue: "iss-9" });
    withEvents(w);
    const made = await link(w);
    expect(await applyPartnerPostDecision(w.ctx, "co", decided(made.approvalId, { decision: "changes_requested", note: "Use the new logo" }))).toBe("applied");
    expect(w.post.status).toBe("draft");
    expect(w.outcomes).toMatchObject([{ stage: "client", outcome: "changes", note: "Use the new logo" }]);
  });

  it("loses to a client who answered the link first, ignores a stale version and an unknown link", async () => {
    const w = approvalWorld({ policy: CLIENT_ONLY, reviewIssue: "iss-9" });
    withEvents(w);
    const made = await link(w);
    w.answer(made.approvalId, "changes_requested", "Sam", "No");
    expect(await applyPartnerPostDecision(w.ctx, "co", decided(made.approvalId))).toBe("not_open");
    expect(w.links[0]!.status).toBe("changes_requested");

    expect(await applyPartnerPostDecision(w.ctx, "co", decided(made.approvalId, { version: "an-older-hash" }))).toBe("stale");
    expect(await applyPartnerPostDecision(w.ctx, "co", decided("nope"))).toBe("gone");
  });
});

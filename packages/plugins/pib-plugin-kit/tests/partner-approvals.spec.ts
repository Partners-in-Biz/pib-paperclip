import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import {
  onPartnerApprovalDecided,
  partnerApprovalKey,
  PARTNER_APPROVAL_DECIDED_EVENT,
  PARTNER_APPROVAL_REQUESTED_EVENTS,
  readPartnerApprovalDecided,
  requestPartnerApproval,
} from "../src/partner-approvals.js";

const base = { key: "quote:q1", kind: "quote", originRef: "q1", decision: "approved", note: null, decidedByUserId: "u1", decidedAt: "2026-12-04T08:00:00.000Z", version: null, partnerCompanyId: "p", partnerCompanyName: "P" };

describe("partner approval contract", () => {
  it("names the four request events and the decision event per owning plugin", () => {
    expect(PARTNER_APPROVAL_REQUESTED_EVENTS).toEqual([
      "plugin.partnersinbiz.billing.partner-approval.requested",
      "plugin.partnersinbiz.social.partner-approval.requested",
      "plugin.partnersinbiz.seo.partner-approval.requested",
      "plugin.partnersinbiz.studio.partner-approval.requested",
    ]);
    expect(PARTNER_APPROVAL_DECIDED_EVENT).toBe("plugin.partnersinbiz.partners.partner-approval.decided");
    expect(partnerApprovalKey("quote", "q1")).toBe("quote:q1");
    expect(partnerApprovalKey("social_post", "p1", "abc")).toBe("social_post:p1:abc");
  });

  it("reads only a well-formed decision of a kind the plugin owns", () => {
    expect(readPartnerApprovalDecided({ payload: base }, ["quote"])).toMatchObject({ key: "quote:q1", decision: "approved" });
    expect(readPartnerApprovalDecided({ payload: base }, ["social_post"])).toBeNull();
    expect(readPartnerApprovalDecided({ payload: { ...base, decision: "maybe" } }, ["quote"])).toBeNull();
    expect(readPartnerApprovalDecided({ payload: { ...base, originRef: undefined } }, ["quote"])).toBeNull();
    expect(readPartnerApprovalDecided({ payload: null }, ["quote"])).toBeNull();
  });

  it("requestPartnerApproval skips a request with no CRM company and never throws", async () => {
    const emit = vi.fn(async () => undefined);
    const ctx = { events: { emit }, logger: { info: vi.fn() } } as unknown as PluginContext;
    const request = { key: "quote:q1", kind: "quote" as const, originRef: "q1", crmCompanyId: "crm-1", title: "Q" };
    expect(await requestPartnerApproval(ctx, "c1", { ...request, crmCompanyId: " " })).toBe(false);
    expect(emit).not.toHaveBeenCalled();
    expect(await requestPartnerApproval(ctx, "c1", request)).toBe(true);
    expect(emit).toHaveBeenCalledWith("partner-approval.requested", "c1", request);
    emit.mockRejectedValueOnce(new Error("bus down"));
    expect(await requestPartnerApproval(ctx, "c1", request)).toBe(false);
  });

  it("onPartnerApprovalDecided applies once per delivery and acknowledges; a throw is not acknowledged", async () => {
    let handler: ((event: PluginEvent) => Promise<void>) | undefined;
    const emit = vi.fn(async () => undefined);
    const ctx = { events: { emit, on: (_name: string, fn: (event: PluginEvent) => Promise<void>) => void (handler = fn) } } as unknown as PluginContext;
    const apply = vi.fn(async () => "applied");
    onPartnerApprovalDecided(ctx, ["quote"], apply);
    await handler!({ companyId: "c1", payload: base } as unknown as PluginEvent);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("partner-approval.applied", "c1", { key: "quote:q1", outcome: "applied" });

    emit.mockClear();
    await handler!({ companyId: "c1", payload: { ...base, kind: "social_post" } } as unknown as PluginEvent);
    expect(emit).not.toHaveBeenCalled();

    apply.mockRejectedValueOnce(new Error("db down"));
    await expect(handler!({ companyId: "c1", payload: base } as unknown as PluginEvent)).rejects.toThrow("db down");
    expect(emit).not.toHaveBeenCalled();
  });
});

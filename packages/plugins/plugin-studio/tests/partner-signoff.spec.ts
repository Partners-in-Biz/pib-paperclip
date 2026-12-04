/**
 * A Studio asset a partner organization signs off inside its own Paperclip (M6): offered once for a company client,
 * decided through the Review handler, idempotent under re-delivery.
 */
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { applyPartnerSignoffDecision, requestPartnerSignoff } from "../src/partner-signoff.js";

function fakeCtx(over: { status?: string; clientKind?: string | null; emitError?: Error } = {}) {
  const asset = {
    id: "a1", company_id: "c1", client_kind: over.clientKind === undefined ? "company" : over.clientKind, client_ref: "crm-acme", client_name: "Acme", project_id: "p1", name: "Hero", kind: "image",
    alt_text: "A hero shot", status: over.status ?? "draft", source: "generated", generation_id: null, current_version: 1, created_at: "2026-11-05T00:00:00Z", r2_key: "studio/c1/a1/v1.png", mime: "image/png", bytes: 10,
  };
  const emit = vi.fn(async (name: string) => {
    if (over.emitError && name === "asset.approved") throw over.emitError;
  });
  const ctx = {
    db: {
      namespace: "plugin_studio_test",
      query: async (_sql: string, params: unknown[]) => (params[0] === "c1" && params[1] === "a1" ? [{ ...asset }] : []),
      execute: async (sql: string, params: unknown[]) => {
        if (!sql.startsWith("UPDATE")) return { rowCount: 0 };
        const allowed = sql.includes("ANY(") ? (JSON.parse(String(params[3])) as string[]) : ["approved"];
        if (params[0] !== "c1" || params[1] !== "a1" || !allowed.includes(asset.status)) return { rowCount: 0 };
        asset.status = params[2] as string;
        return { rowCount: 1 };
      },
    },
    events: { emit },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  } as unknown as PluginContext;
  return { ctx, emit, asset };
}
const deps = { signUrl: async () => "https://r2.example/signed", now: () => new Date("2026-12-04T10:00:00Z") };
const decided = (over: Record<string, unknown> = {}) => ({
  key: "studio_signoff:a1", kind: "studio_signoff" as const, originRef: "a1", decision: "approved" as const, note: null, decidedByUserId: "u1",
  decidedAt: "2026-12-04T08:00:00.000Z", version: null, partnerCompanyId: "co-partner", partnerCompanyName: "Partners in Books", ...over,
});

describe("requesting a partner sign-off", () => {
  it("announces a draft asset of a company client once per request key", async () => {
    const { ctx, emit } = fakeCtx();
    expect(await requestPartnerSignoff(ctx, "c1", { assetId: "a1" })).toMatchObject({ requested: true });
    expect(emit).toHaveBeenCalledWith("partner-approval.requested", "c1", expect.objectContaining({ key: "studio_signoff:a1", kind: "studio_signoff", originRef: "a1", crmCompanyId: "crm-acme", title: "Hero" }));
  });

  it("refuses an asset that is not a draft or whose client is a person or missing", async () => {
    await expect(requestPartnerSignoff(fakeCtx({ status: "approved" }).ctx, "c1", { assetId: "a1" })).rejects.toThrow(/only a draft/);
    await expect(requestPartnerSignoff(fakeCtx({ clientKind: "contact" }).ctx, "c1", { assetId: "a1" })).rejects.toThrow(/client company/);
    await expect(requestPartnerSignoff(fakeCtx({ clientKind: null }).ctx, "c1", { assetId: "a1" })).rejects.toThrow(/client company/);
  });
});

describe("applying a partner's decision", () => {
  it("approves through Review, hands the file to Social once, and a re-delivery is already applied", async () => {
    const { ctx, emit, asset } = fakeCtx();
    expect(await applyPartnerSignoffDecision(ctx, "c1", decided(), deps)).toBe("applied");
    expect(asset.status).toBe("approved");
    expect(emit.mock.calls.filter((c) => c[0] === "asset.approved")).toHaveLength(1);
    expect(await applyPartnerSignoffDecision(ctx, "c1", decided(), deps)).toBe("already_applied");
    expect(emit.mock.calls.filter((c) => c[0] === "asset.approved")).toHaveLength(1);
  });

  it("a request for changes rejects the draft without telling Social", async () => {
    const { ctx, emit, asset } = fakeCtx();
    expect(await applyPartnerSignoffDecision(ctx, "c1", decided({ decision: "changes_requested", note: "Crop tighter" }), deps)).toBe("applied");
    expect(asset.status).toBe("rejected");
    expect(emit).not.toHaveBeenCalled();
  });

  it("never moves an approved asset to rejected, ignores an unknown asset, and is retried when the Social hand-off fails", async () => {
    expect(await applyPartnerSignoffDecision(fakeCtx({ status: "approved" }).ctx, "c1", decided({ decision: "changes_requested" }), deps)).toBe("not_open");
    expect(await applyPartnerSignoffDecision(fakeCtx().ctx, "c1", decided({ originRef: "nope" }), deps)).toBe("gone");
    const failing = fakeCtx({ emitError: new Error("bus down") });
    await expect(applyPartnerSignoffDecision(failing.ctx, "c1", decided(), deps)).rejects.toThrow(/undone/);
    expect(failing.asset.status).toBe("draft");
  });
});

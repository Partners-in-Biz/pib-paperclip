/**
 * A creative sign-off a partner organization can give inside its own Paperclip (M6).
 *
 * A person asks for it on an asset that belongs to a CRM COMPANY (`request-partner-signoff`): Studio only announces it
 * (`partner-approval.requested`); Partners opens a one-click card in the partner org if that company is bound to an active
 * partner link, and does nothing otherwise. The partner's decision goes through `reviewAsset`, the same handler as the Review
 * buttons: approve hands the file to Social, request changes rejects it (a rejected asset can still be approved later). It is
 * idempotent: the guarded UPDATE in `reviewAsset` lets only one decision move the status.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { partnerApprovalKey, requestPartnerApproval, scopeOfRow, type ActingRestriction, type PartnerApprovalDecided } from "@partnersinbiz/pib-plugin-kit";
import { getAssetRow } from "./assets.js";
import { StudioError } from "./errors.js";
import { reviewAsset, type ReviewDeps } from "./review.js";
import { assertOpenToPerson } from "./scope.js";

export async function requestPartnerSignoff(ctx: PluginContext, companyId: string, params: Record<string, unknown>, restriction?: ActingRestriction) {
  const assetId = String(params.assetId ?? "").trim();
  if (!assetId) throw new StudioError("assetId is required.", "bad_request");
  const asset = await getAssetRow(ctx, companyId, assetId);
  if (restriction) assertOpenToPerson(scopeOfRow(asset), restriction);
  if (asset.client_kind !== "company" || !asset.client_ref) {
    throw new StudioError("Only a file that belongs to a client company can be sent for a partner's sign-off.", "bad_request");
  }
  if (asset.status !== "draft") throw new StudioError(`This asset is ${asset.status}; only a draft needs a sign-off.`, "bad_transition");
  const offered = await requestPartnerApproval(ctx, companyId, {
    key: partnerApprovalKey("studio_signoff", asset.id),
    kind: "studio_signoff",
    originRef: asset.id,
    crmCompanyId: asset.client_ref,
    title: asset.name,
    summary: `${asset.client_name ?? "A client"}'s ${asset.kind} “${asset.name}” is waiting for your sign-off.`,
    detailsMarkdown: asset.alt_text ? `**Description:** ${asset.alt_text}` : null,
  });
  return {
    requested: offered,
    next: "If this client is a partner organization on Paperclip, a one-click Approve / Request changes card now waits in their Inbox. Nothing changes here until they decide; otherwise nothing happens.",
  };
}

export async function applyPartnerSignoffDecision(ctx: PluginContext, companyId: string, decided: PartnerApprovalDecided, deps: ReviewDeps = {}): Promise<string> {
  try {
    const out = await reviewAsset(ctx, companyId, { assetId: decided.originRef, decision: decided.decision === "approved" ? "approved" : "rejected" }, {}, deps);
    return out.changed ? "applied" : "already_applied";
  } catch (error) {
    // A failed hand-off to Social undid the approval: not acknowledged, so Partners re-sends the decision.
    if (error instanceof StudioError && error.code !== "export_failed") return error.code === "unknown_asset" ? "gone" : "not_open";
    throw error;
  }
}

/**
 * In-Paperclip partner approvals (Cross-Org Partner Collaboration, M6).
 *
 * A client approval or sign-off (Billing quote, Social post, SEO report or preview, Studio asset) normally goes to the
 * client as a link (preview.partnersinbiz.online/a/*). When the client is a CRM company that is bound to an ACTIVE
 * Paperclip partner organization (plugin-partners `resolve-crm-partner`), the partner can also decide it inside their own
 * Paperclip. The plugins never call each other, so this is three events:
 *
 *   origin plugin  --partner-approval.requested-->  Partners   (opens the review item in the partner org, once per key)
 *   Partners       --partner-approval.decided-->    origin     (the partner's decision; re-sent until acknowledged)
 *   origin plugin  --partner-approval.applied-->    Partners   (the decision went through the origin's own handler)
 *
 * Nothing here replaces the link: an unbound client never produces a review item and the origin plugin carries on
 * exactly as before. Every handler on the origin side must be idempotent: `decided` repeats until `applied` arrives.
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { PIB_PLUGINS, pluginEvent } from "./contracts.js";

export const PARTNER_APPROVAL_EVENTS = {
  /** Origin plugin → Partners. */
  requested: "partner-approval.requested",
  /** Partners → origin plugin (filter on `kind`). */
  decided: "partner-approval.decided",
  /** Origin plugin → Partners: the decision was applied (or can never be). */
  applied: "partner-approval.applied",
} as const;

export const PARTNER_APPROVAL_KINDS = ["quote", "social_post", "seo_report", "studio_signoff"] as const;
export type PartnerApprovalKind = (typeof PARTNER_APPROVAL_KINDS)[number];

/** The plugin that owns each kind: the only one that may emit a request of that kind or act on its decision. */
export const PARTNER_APPROVAL_ORIGINS: Record<PartnerApprovalKind, string> = {
  quote: PIB_PLUGINS.billing,
  social_post: PIB_PLUGINS.social,
  seo_report: PIB_PLUGINS.seo,
  studio_signoff: "partnersinbiz.studio",
};

export const PARTNER_APPROVAL_DECISIONS = ["approved", "changes_requested"] as const;
export type PartnerApprovalDecision = (typeof PARTNER_APPROVAL_DECISIONS)[number];

export interface PartnerApprovalRequested extends Record<string, unknown> {
  /** Stable per thing being approved (`partnerApprovalKey`). The same key twice is one review item. */
  key: string;
  kind: PartnerApprovalKind;
  /** The origin's own id for the thing (quote id, post id, preview id, asset id). Returned unchanged on the decision. */
  originRef: string;
  /** The CRM company (client) the approval is for, as the origin's company knows it. */
  crmCompanyId: string;
  title: string;
  /** One or two lines for the card: what is being approved and why now. */
  summary?: string | null;
  /** Markdown shown under the card (totals, a post's text, a report's headline). Keep it short; no secrets. */
  detailsMarkdown?: string | null;
  /** The public preview link, when there is one: shown as a fallback, never required. */
  previewUrl?: string | null;
  /** The version being approved (a content hash): a decision is only applied to the version it was made on. */
  version?: string | null;
}

export interface PartnerApprovalDecided extends Record<string, unknown> {
  key: string;
  kind: PartnerApprovalKind;
  originRef: string;
  decision: PartnerApprovalDecision;
  note: string | null;
  decidedByUserId: string | null;
  decidedAt: string;
  version: string | null;
  partnerCompanyId: string;
  partnerCompanyName: string | null;
}

export interface PartnerApprovalApplied extends Record<string, unknown> {
  key: string;
  /** What the origin did, for the audit trail: `applied`, `already_applied`, `stale`, `not_open`, `gone`. */
  outcome: string;
}

export function partnerApprovalKey(kind: PartnerApprovalKind, originRef: string, version?: string | null): string {
  return `${kind}:${originRef}${version ? `:${version}` : ""}`.slice(0, 200);
}

export const PARTNER_APPROVAL_REQUESTED_EVENTS = PARTNER_APPROVAL_KINDS.map((kind) =>
  pluginEvent(PARTNER_APPROVAL_ORIGINS[kind], PARTNER_APPROVAL_EVENTS.requested),
);
export const PARTNER_APPROVAL_DECIDED_EVENT = pluginEvent(PIB_PLUGINS.partners, PARTNER_APPROVAL_EVENTS.decided);

/**
 * Origin side: offer an approval to the partner org bound to this CRM company, if any. Fire and forget: it never throws
 * and never blocks the origin's own flow (the link keeps working whatever happens here). Returns true when the event went out.
 */
export async function requestPartnerApproval(ctx: PluginContext, companyId: string, request: PartnerApprovalRequested): Promise<boolean> {
  if (!request.crmCompanyId?.trim()) return false;
  try {
    await ctx.events.emit(PARTNER_APPROVAL_EVENTS.requested, companyId, request);
    return true;
  } catch (error) {
    ctx.logger.info("Partner approval request not sent", { key: request.key, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** Origin side: read a `decided` event if it is for one of `kinds`; null otherwise (not ours, or malformed). */
export function readPartnerApprovalDecided(event: Pick<PluginEvent, "payload">, kinds: readonly PartnerApprovalKind[]): PartnerApprovalDecided | null {
  const p = event.payload as Partial<PartnerApprovalDecided> | null | undefined;
  if (!p || typeof p !== "object") return null;
  if (!p.kind || !kinds.includes(p.kind)) return null;
  if (typeof p.key !== "string" || typeof p.originRef !== "string") return null;
  if (p.decision !== "approved" && p.decision !== "changes_requested") return null;
  return {
    key: p.key,
    kind: p.kind,
    originRef: p.originRef,
    decision: p.decision,
    note: typeof p.note === "string" ? p.note : null,
    decidedByUserId: typeof p.decidedByUserId === "string" ? p.decidedByUserId : null,
    decidedAt: typeof p.decidedAt === "string" ? p.decidedAt : new Date().toISOString(),
    version: typeof p.version === "string" ? p.version : null,
    partnerCompanyId: typeof p.partnerCompanyId === "string" ? p.partnerCompanyId : "",
    partnerCompanyName: typeof p.partnerCompanyName === "string" ? p.partnerCompanyName : null,
  };
}

/**
 * Origin side: subscribe once for the kinds this plugin owns. `apply` runs the origin's EXISTING approval handler and returns
 * an outcome string; it must be idempotent (the same decision arrives again until it is acknowledged). A throw is not
 * acknowledged, so Partners re-sends it.
 */
export function onPartnerApprovalDecided(
  ctx: PluginContext,
  kinds: readonly PartnerApprovalKind[],
  apply: (decided: PartnerApprovalDecided, companyId: string) => Promise<string>,
): void {
  ctx.events.on(PARTNER_APPROVAL_DECIDED_EVENT, async (event) => {
    const decided = readPartnerApprovalDecided(event, kinds);
    if (!decided || !event.companyId) return;
    const outcome = await apply(decided, event.companyId);
    await ctx.events.emit(PARTNER_APPROVAL_EVENTS.applied, event.companyId, { key: decided.key, outcome } satisfies PartnerApprovalApplied);
  });
}

/**
 * SEO previews a partner organization can approve inside its own Paperclip (M6).
 *
 * The client's preview link and the batched approval email are unchanged. When the sprint's client is a CRM COMPANY,
 * `offerPreviewsToPartner` also announces each previewed page (`partner-approval.requested`); Partners opens a one-click card in
 * the partner org only if that company is bound to an active partner link. The partner's decision is applied by `decidePreview`,
 * the same handler a person uses in the cockpit (one CAS on the pending row, then the hand-over to the SEO agent), so it can only
 * land once, and a preview someone already decided (by link, cockpit or card) is left alone.
 */
import { partnerApprovalKey, requestPartnerApproval, type PartnerApprovalDecided } from "@partnersinbiz/pib-plugin-kit";
import type * as db from "../db.js";
import { t } from "../db.js";
import type { Env } from "./common.js";
import { decidePreview } from "./preview-decisions.js";

export async function offerPreviewsToPartner(
  env: Env,
  sprint: Pick<db.Sprint, "companyId" | "clientKind" | "clientRef" | "siteName">,
  pages: Array<{ id: string; title: string; pageUrl: string; link: string; why: string }>,
): Promise<number> {
  // A person is not a company a partner organization can be bound to.
  if (sprint.clientKind !== "company" || !sprint.clientRef) return 0;
  let offered = 0;
  for (const page of pages) {
    const sent = await requestPartnerApproval(env.ctx, sprint.companyId, {
      key: partnerApprovalKey("seo_report", page.id),
      kind: "seo_report",
      originRef: page.id,
      crmCompanyId: sprint.clientRef,
      title: `SEO change: ${page.title}`.slice(0, 200),
      summary: page.why ? page.why.slice(0, 500) : `A change to ${page.pageUrl} is ready for your approval.`,
      detailsMarkdown: `**Page:** ${page.pageUrl}`,
      previewUrl: page.link,
    });
    if (sent) offered += 1;
  }
  return offered;
}

export async function applyPartnerPreviewDecision(env: Env, companyId: string, decided: PartnerApprovalDecided): Promise<string> {
  const rows = await env.ctx.db.query<{ sprint_id: string; status: string }>(
    `SELECT sprint_id, status FROM ${t("previews")} WHERE company_id = $1 AND id = $2 LIMIT 1`,
    [companyId, decided.originRef],
  );
  const row = rows[0];
  if (!row) return "gone";
  const decision = decided.decision === "approved" ? "approved" : "changes_requested";
  if (row.status === decision) return "already_applied";
  if (row.status !== "pending") return "not_open";
  // A request for changes needs a reason the SEO agent can read; the card asks for one, a short one is padded rather than lost.
  const note = decision === "approved" ? (decided.note ?? null) : `Requested by ${decided.partnerCompanyName ?? "the partner"}: ${decided.note ?? "(no note was written)"}`;
  const userId = `partner:${decided.partnerCompanyId}${decided.decidedByUserId ? `:${decided.decidedByUserId}` : ""}`.slice(0, 120);
  const out = (await decidePreview(env, companyId, { kind: "user", userId }, { sprintId: row.sprint_id, previewIds: [decided.originRef], decision, note })) as {
    decided: string[];
    skipped: Array<{ reason: string }>;
  };
  if (out.decided.includes(decided.originRef)) return "applied";
  env.ctx.logger.info("SEO partner decision not applied", { previewId: decided.originRef, reason: out.skipped[0]?.reason });
  return "not_open";
}

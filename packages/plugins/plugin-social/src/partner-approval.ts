/**
 * A client's post approval that a partner organization can also give inside its own Paperclip (M6).
 *
 * The client's link (`<approvalBaseUrl>/<token>`) is made exactly as before. When the post's client is a CRM COMPANY,
 * `offerPostToPartner` also announces it (`partner-approval.requested`); Partners opens a one-click card in the partner org only
 * if that company is bound to an active partner link. The partner's decision comes back through `applyPartnerPostDecision`,
 * which writes the answer onto the SAME `client_approvals` row the approval page writes, so it is applied by the existing
 * `client-answers` path (record the sign-off, comment on the review issue, wake the Social agent) and by nothing else.
 * The row can be answered once: whichever of the link and the partner card answers first wins, a repeat is a no-op.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { partnerApprovalKey, requestPartnerApproval, type PartnerApprovalDecided } from "@partnersinbiz/pib-plugin-kit";
import { deliverClientAnswers } from "./client-approval.js";
import { loadSocialConfig } from "./config.js";
import { table, type PostRow } from "./db.js";
import { clip } from "./domain.js";

export async function offerPostToPartner(
  ctx: PluginContext,
  companyId: string,
  post: Pick<PostRow, "client_kind" | "client_ref" | "client_name" | "body" | "id">,
  approval: { id: string; contentHash: string; url: string },
): Promise<boolean> {
  // A contact is a person: only a company can be bound to a partner organization.
  if (post.client_kind !== "company" || !post.client_ref) return false;
  const snippet = clip(post.body.replace(/\s+/g, " ").trim(), 280);
  return requestPartnerApproval(ctx, companyId, {
    key: partnerApprovalKey("social_post", approval.id),
    kind: "social_post",
    originRef: approval.id,
    crmCompanyId: post.client_ref,
    title: post.client_name ? `Social post for ${post.client_name}` : "Social post",
    summary: snippet ? `“${snippet}”` : "A social post is waiting for your approval.",
    detailsMarkdown: snippet ? `> ${snippet.replace(/\n/g, "\n> ")}` : null,
    previewUrl: approval.url,
    version: approval.contentHash,
  });
}

export async function applyPartnerPostDecision(ctx: PluginContext, companyId: string, decided: PartnerApprovalDecided): Promise<string> {
  const approvals = table(ctx, "client_approvals");
  const rows = await ctx.db.query<{ id: string; status: string; content_hash: string }>(
    `SELECT id, status, content_hash FROM ${approvals} WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [decided.originRef, companyId],
  );
  const row = rows[0];
  if (!row) return "gone";
  if (decided.version && row.content_hash !== decided.version) return "stale";
  const status = decided.decision === "approved" ? "approved" : "changes_requested";
  // The one write that records an answer: only a still-pending link takes it (the link may have been answered first).
  const claim = await ctx.db.execute(
    `UPDATE ${approvals} SET status = $3, answered_by_name = $4, answer_note = $5, answered_at = now()
      WHERE id = $1 AND company_id = $2 AND status = 'pending' AND answered_at IS NULL AND expires_at > now()`,
    [row.id, companyId, status, decided.partnerCompanyName ?? "The partner", decided.note],
  );
  if ((claim.rowCount ?? 0) !== 1) return row.status === status ? "already_applied" : "not_open";
  // Apply it now through the normal path instead of waiting for the 5-minute job. A failure is retried by that job.
  try {
    const config = await loadSocialConfig(ctx, companyId);
    await deliverClientAnswers(ctx, companyId, config.timezone);
  } catch (error) {
    ctx.logger.info("Partner post decision recorded; the client-answers job applies it", { approvalId: row.id, error: error instanceof Error ? error.message : String(error) });
  }
  return "applied";
}

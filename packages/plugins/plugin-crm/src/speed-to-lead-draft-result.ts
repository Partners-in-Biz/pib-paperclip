/**
 * The Mailbox's answer for a speed-to-lead draft request (keys `crm:stl-draft:<approval id>`, event `mail.draft.result`), and the
 * `redeliver-mail` step that removes the failed requests whose approval is closed. Nothing here emits or sends anything.
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { outboxStatus, settleOutbox, type MailDraftResult } from "@partnersinbiz/pib-plugin-kit";
import { getApproval } from "./care-store.js";
import { asRecord, noteOutboxError, table } from "./db.js";
import { PLUGIN_ID } from "./namespace.js";

export const STL_DRAFT_PREFIX = "crm:stl-draft:";

function asDraftResult(payload: unknown): MailDraftResult | null {
  const body = asRecord(payload);
  if (typeof body.key !== "string" || !body.key.startsWith(STL_DRAFT_PREFIX)) return null;
  const context = asRecord(body.context);
  if (context.plugin !== undefined && context.plugin !== PLUGIN_ID) return null;
  if (body.status !== "drafted" && body.status !== "failed") return null;
  return body as unknown as MailDraftResult;
}

export async function onSpeedToLeadDraftResult(ctx: PluginContext, event: PluginEvent): Promise<void> {
  const result = asDraftResult(event.payload);
  if (!result) return;
  try {
    const row = await outboxStatus(ctx, result.key);
    // One company's answer never settles another company's request.
    if (!row || row.company_id !== event.companyId) return;
    if (result.status === "failed" && !result.permanent) {
      await noteOutboxError(ctx, result.key, result.error ?? "Draft failed; will retry");
      return;
    }
    await settleOutbox(ctx, result.key, result as unknown as Record<string, unknown>, result.status === "drafted" ? "done" : "failed");
  } catch (error) {
    // The outbox row stays pending, so the redeliver job asks again and the Mailbox answers again.
    ctx.logger.error("CRM speed-to-lead draft result failed", { key: result.key, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Step of the `redeliver-mail` job: a failed draft request whose approval is no longer open is deleted. While the approval is
 * open the failed row stays, so the failure still shows. Rows are never retried: that could draft to an old or spam lead.
 */
export async function purgeClosedSpeedToLeadDrafts(ctx: PluginContext): Promise<number> {
  const rows = await ctx.db.query<{ key: string; company_id: string }>(
    `SELECT key, company_id FROM ${table(ctx, "outbox")} WHERE key LIKE $1 AND status = 'failed'`,
    [`${STL_DRAFT_PREFIX}%`],
  );
  let cleared = 0;
  for (const row of rows) {
    const approval = await getApproval(ctx, row.company_id, row.key.slice(STL_DRAFT_PREFIX.length));
    if (approval?.status === "open") continue;
    const res = await ctx.db.execute(`DELETE FROM ${table(ctx, "outbox")} WHERE key = $1 AND status = 'failed'`, [row.key]);
    cleared += res.rowCount ?? 0;
  }
  return cleared;
}

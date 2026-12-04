/**
 * In-Paperclip partner approvals (M6). Billing, Social, SEO and Studio announce an approval they are asking a client for
 * (`partner-approval.requested`, see the kit's partner-approvals.ts). When the client's CRM company is bound to an ACTIVE
 * partner link, this opens an issue in the partner organization with a one-click confirmation card (Approve / Request
 * changes) so the partner decides inside their own Paperclip. The decision goes back to the origin plugin as
 * `partner-approval.decided`, re-sent until the origin acknowledges it (`partner-approval.applied`), so it is applied exactly
 * once even though events are at-most-once and the origin's handler is idempotent.
 *
 * Nothing here touches the client's preview link: an unbound client creates no row and no issue.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import {
  PARTNER_APPROVAL_EVENTS,
  PARTNER_APPROVAL_KINDS,
  PARTNER_APPROVAL_ORIGINS,
  pluginEvent,
  type PartnerApprovalDecided,
  type PartnerApprovalKind,
  type PartnerApprovalRequested,
} from "@partnersinbiz/pib-plugin-kit";

export type CrmPartnerResolution =
  | { linked: false }
  | { linked: true; linkId: string; partnerCompanyId: string; partnerCompanyName: string | null; crmCompanyId: string };

export type ResolveCrmPartner = (companyId: string, crmCompanyId: string) => Promise<CrmPartnerResolution>;

interface ApprovalRow {
  id: string;
  origin_company_id: string;
  key: string;
  kind: string;
  origin_ref: string;
  crm_company_id: string;
  link_id: string;
  partner_company_id: string;
  title: string;
  version: string | null;
  issue_id: string | null;
  interaction_id: string | null;
  status: string;
  decision: string | null;
  note: string | null;
  decided_by_user_id: string | null;
  decided_at: unknown;
  applied_at: unknown;
  outcome: string | null;
  deliveries: number | string | null;
  last_delivery_at: unknown;
}

const COLS = `id, origin_company_id, key, kind, origin_ref, crm_company_id, link_id, partner_company_id, title, version, issue_id,
  interaction_id, status, decision, note, decided_by_user_id, decided_at, applied_at, outcome, deliveries, last_delivery_at`;
/** After this many unanswered re-sends the decision stays recorded but is no longer re-sent (the origin plugin is not listening). */
export const MAX_DELIVERIES = 30;

function table(ctx: PluginContext): string {
  return `${ctx.db.namespace}.partner_approvals`;
}

function str(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function readRequest(event: PluginEvent, expectedKind: PartnerApprovalKind): PartnerApprovalRequested | null {
  const p = event.payload as Record<string, unknown> | null | undefined;
  if (!p || typeof p !== "object" || !event.companyId) return null;
  // A plugin may only ask for its own kind: Billing cannot open a "studio sign-off".
  if (p.kind !== expectedKind) return null;
  const key = str(p.key, 200);
  const originRef = str(p.originRef, 200);
  const crmCompanyId = str(p.crmCompanyId, 200);
  const title = str(p.title, 200);
  if (!key || !originRef || !crmCompanyId || !title) return null;
  return {
    key,
    kind: expectedKind,
    originRef,
    crmCompanyId,
    title,
    summary: str(p.summary, 600),
    detailsMarkdown: str(p.detailsMarkdown, 6000),
    previewUrl: str(p.previewUrl, 500),
    version: str(p.version, 120),
  };
}

const KIND_LABEL: Record<PartnerApprovalKind, string> = {
  quote: "Quote",
  social_post: "Social post",
  seo_report: "SEO report",
  studio_signoff: "Creative sign-off",
};

/** The request: opens the review card in the partner org, once per (origin company, key). Returns what happened. */
export async function onApprovalRequested(
  ctx: PluginContext,
  event: PluginEvent,
  expectedKind: PartnerApprovalKind,
  resolve: ResolveCrmPartner,
): Promise<"created" | "duplicate" | "unbound" | "invalid"> {
  const request = readRequest(event, expectedKind);
  if (!request) return "invalid";
  const originCompanyId = event.companyId!;
  const partner = await resolve(originCompanyId, request.crmCompanyId);
  if (!partner.linked) return "unbound";

  const id = randomUUID();
  const claim = await ctx.db.execute(
    `INSERT INTO ${table(ctx)} (id, origin_company_id, key, kind, origin_ref, crm_company_id, link_id, partner_company_id, title, version, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'creating')
     ON CONFLICT (origin_company_id, key) DO NOTHING`,
    [id, originCompanyId, request.key, request.kind, request.originRef, request.crmCompanyId, partner.linkId, partner.partnerCompanyId, request.title, request.version ?? null],
  );
  if ((claim.rowCount ?? 0) !== 1) return "duplicate";

  try {
    const originName = ((await ctx.companies.get(originCompanyId).catch(() => null)) as { name?: string } | null)?.name ?? "Your partner";
    const label = KIND_LABEL[request.kind];
    const body = [
      `> **${label} from ${originName} for your review**`,
      `> Approve it or request changes on the card below. Comment here to ask ${originName} a question.`,
      "",
      request.summary ?? "",
      request.detailsMarkdown ?? "",
      request.previewUrl ? `\nPreview: ${request.previewUrl}` : "",
    ].filter((line, i) => i < 3 || line).join("\n");
    const issue = await ctx.issues.create({
      companyId: partner.partnerCompanyId,
      title: `${label} to review: ${request.title}`.slice(0, 240),
      description: body,
      priority: "medium",
      status: "todo",
      originKind: "plugin:partnersinbiz.partners",
      originId: `approval:${id}`,
    });
    const card = await ctx.issues.requestConfirmation(
      issue.id,
      {
        idempotencyKey: `partner-approval:${id}`,
        title: `${label}: ${request.title}`.slice(0, 240),
        summary: request.summary ?? `${originName} asks you to review this ${label.toLowerCase()}.`,
        continuationPolicy: "none",
        payload: {
          version: 1,
          prompt: `Approve this ${label.toLowerCase()} from ${originName}?`,
          acceptLabel: "Approve",
          rejectLabel: "Request changes",
          rejectRequiresReason: true,
          rejectReasonLabel: "What should change?",
          detailsMarkdown: request.detailsMarkdown ?? null,
          // A comment is a question to the sender, not a withdrawal of the approval.
          supersedeOnUserComment: false,
        },
      },
      partner.partnerCompanyId,
    );
    await ctx.db.execute(
      `UPDATE ${table(ctx)} SET issue_id = $2, interaction_id = $3, status = 'open', updated_at = now() WHERE id = $1`,
      [id, issue.id, card.id],
    );
    return "created";
  } catch (error) {
    // Nothing reached the partner: free the key so a re-request can try again. The client's link is unaffected.
    await ctx.db.execute(`DELETE FROM ${table(ctx)} WHERE id = $1 AND status = 'creating'`, [id]).catch(() => undefined);
    ctx.logger.warn("Partner approval card not created", { key: request.key, error: error instanceof Error ? error.message : String(error) });
    return "invalid";
  }
}

/** Reads the card's outcome. Accepted → approved; rejected → changes requested (with the reason); anything else → no decision. */
async function readOutcome(
  ctx: PluginContext,
  row: ApprovalRow,
): Promise<{ state: "pending" } | { state: "withdrawn" } | { state: "decided"; decision: "approved" | "changes_requested"; note: string | null; by: string | null }> {
  if (!row.issue_id || !row.interaction_id) return { state: "pending" };
  const cards = await ctx.issues.listInteractions(row.issue_id, row.partner_company_id);
  const card = cards.find((c) => c.id === row.interaction_id);
  if (!card) return { state: "withdrawn" };
  if (card.status === "pending") return { state: "pending" };
  if (card.status === "accepted" || card.status === "rejected") {
    const result = (card as { result?: { reason?: string | null } | null }).result;
    return {
      state: "decided",
      decision: card.status === "accepted" ? "approved" : "changes_requested",
      note: str(result?.reason, 2000),
      by: card.resolvedByUserId ?? null,
    };
  }
  return { state: "withdrawn" };
}

function decidedPayload(row: ApprovalRow, partnerName: string | null): PartnerApprovalDecided {
  return {
    key: row.key,
    kind: row.kind as PartnerApprovalKind,
    originRef: row.origin_ref,
    decision: (row.decision ?? "approved") as PartnerApprovalDecided["decision"],
    note: row.note,
    decidedByUserId: row.decided_by_user_id,
    decidedAt: row.decided_at ? new Date(String(row.decided_at)).toISOString() : new Date().toISOString(),
    version: row.version,
    partnerCompanyId: row.partner_company_id,
    partnerCompanyName: partnerName,
  };
}

async function send(ctx: PluginContext, row: ApprovalRow): Promise<void> {
  const name = ((await ctx.companies.get(row.partner_company_id).catch(() => null)) as { name?: string } | null)?.name ?? null;
  await ctx.events.emit(PARTNER_APPROVAL_EVENTS.decided, row.origin_company_id, decidedPayload(row, name));
  await ctx.db.execute(
    `UPDATE ${table(ctx)} SET deliveries = $2, last_delivery_at = now() WHERE id = $1 AND status = 'decided'`,
    [row.id, Number(row.deliveries ?? 0) + 1],
  );
}

/** Backoff between re-sends of an unacknowledged decision: 1, 2, 4 … 60 minutes. */
export function resendDelayMinutes(deliveries: number): number {
  return Math.min(60, 2 ** Math.max(0, deliveries - 1));
}

/**
 * Looks at one approval card. A decided card is recorded ONCE (the UPDATE only moves `open` → `decided`), then sent.
 * Called by the job for every open card, and straight from `issue.updated` for the card's issue.
 */
export async function syncApproval(ctx: PluginContext, row: ApprovalRow): Promise<"decided" | "pending" | "withdrawn"> {
  const outcome = await readOutcome(ctx, row);
  if (outcome.state === "pending") return "pending";
  if (outcome.state === "withdrawn") {
    await ctx.db.execute(`UPDATE ${table(ctx)} SET status = 'closed', updated_at = now() WHERE id = $1 AND status = 'open'`, [row.id]);
    return "withdrawn";
  }
  const moved = await ctx.db.execute(
    `UPDATE ${table(ctx)} SET status = 'decided', decision = $2, note = $3, decided_by_user_id = $4, decided_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'open'`,
    [row.id, outcome.decision, outcome.note, outcome.by],
  );
  if ((moved.rowCount ?? 0) !== 1) return "decided"; // another run recorded it and sends it
  const fresh = await loadRow(ctx, row.id);
  if (fresh) await send(ctx, fresh);
  if (row.issue_id) {
    const verdict = outcome.decision === "approved" ? "approved" : "asked for changes";
    // Only "recorded": whether the sender could apply it is told when it answers (onApprovalApplied).
    await ctx.issues
      .createComment(row.issue_id, `Your decision (${verdict}) was recorded. It is being sent to the sender.`, row.partner_company_id)
      .catch(() => undefined);
  }
  return "decided";
}

async function loadRow(ctx: PluginContext, id: string): Promise<ApprovalRow | null> {
  const rows = await ctx.db.query<ApprovalRow>(`SELECT ${COLS} FROM ${table(ctx)} WHERE id = $1 LIMIT 1`, [id]);
  return rows[0] ?? null;
}

/** The job: sync every open card, re-send every decision the origin has not acknowledged. */
export async function syncAllApprovals(ctx: PluginContext, now: Date = new Date()): Promise<{ decided: number; resent: number }> {
  await sweepStaleCreating(ctx, now).catch(() => 0);
  let decided = 0;
  let resent = 0;
  const open = await ctx.db.query<ApprovalRow>(`SELECT ${COLS} FROM ${table(ctx)} WHERE status = 'open' LIMIT 200`);
  for (const row of open) {
    try {
      if ((await syncApproval(ctx, row)) === "decided") decided += 1;
    } catch (error) {
      ctx.logger.info("Partner approval not synced", { id: row.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const waiting = await ctx.db.query<ApprovalRow>(`SELECT ${COLS} FROM ${table(ctx)} WHERE status = 'decided' LIMIT 200`);
  for (const row of waiting) {
    const deliveries = Number(row.deliveries ?? 0);
    if (deliveries >= MAX_DELIVERIES) continue;
    const last = row.last_delivery_at ? new Date(String(row.last_delivery_at)).getTime() : 0;
    if (last && now.getTime() - last < resendDelayMinutes(deliveries) * 60_000) continue;
    try {
      await send(ctx, row);
      resent += 1;
    } catch (error) {
      ctx.logger.info("Partner decision not re-sent", { id: row.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { decided, resent };
}

/** What the origin answered. These two mean the decision is in force at the sender. */
export const APPLIED_OUTCOMES = ["applied", "already_applied"] as const;

/** Plain words for a decision the origin could not apply, shown to the person who decided. */
export function notAppliedMessage(outcome: string, senderName: string): string {
  const why =
    outcome === "stale" ? "it was changed after it was sent to you"
    : outcome === "gone" ? "it no longer exists"
    : "it was no longer open (answered another way, expired, declined or already finished)";
  return `Your decision was NOT applied: ${why}. Ask ${senderName} to send it again.`;
}

/** The origin answered: store the outcome, stop re-sending, and tell the partner the truth on the card's issue. */
export async function onApprovalApplied(ctx: PluginContext, event: PluginEvent): Promise<void> {
  const p = event.payload as Record<string, unknown> | null | undefined;
  const key = str(p?.key, 200);
  const outcome = str(p?.outcome, 60) ?? "applied";
  if (!key || !event.companyId) return;
  const moved = await ctx.db.execute(
    `UPDATE ${table(ctx)} SET status = 'applied', applied_at = now(), outcome = $3, updated_at = now() WHERE origin_company_id = $1 AND key = $2 AND status = 'decided'`,
    [event.companyId, key, outcome],
  );
  if ((moved.rowCount ?? 0) !== 1) return; // an acknowledgement seen before: its comment is already on the issue
  const rows = await ctx.db.query<ApprovalRow>(`SELECT ${COLS} FROM ${table(ctx)} WHERE origin_company_id = $1 AND key = $2 LIMIT 1`, [event.companyId, key]);
  const row = rows[0];
  if (!row?.issue_id) return;
  if ((APPLIED_OUTCOMES as readonly string[]).includes(outcome)) {
    await ctx.issues.createComment(row.issue_id, "The sender confirmed your decision is in force.", row.partner_company_id).catch(() => undefined);
    await ctx.issues.update(row.issue_id, { status: "done" }, row.partner_company_id).catch(() => undefined);
    return;
  }
  // Not applied: say so and keep the issue open so it is not read as finished.
  const sender = ((await ctx.companies.get(row.origin_company_id).catch(() => null)) as { name?: string } | null)?.name ?? "the sender";
  await ctx.issues.createComment(row.issue_id, notAppliedMessage(outcome, sender), row.partner_company_id).catch(() => undefined);
}

/** Open cards whose creation crashed half way hold their key forever: free them so a re-request can open the card. */
export async function sweepStaleCreating(ctx: PluginContext, now: Date = new Date()): Promise<number> {
  const cutoff = now.getTime() - 10 * 60_000;
  const rows = await ctx.db.query<{ id: string; created_at: unknown }>(`SELECT id, created_at FROM ${table(ctx)} WHERE status = 'creating' LIMIT 200`);
  let freed = 0;
  for (const row of rows) {
    if (new Date(String(row.created_at)).getTime() >= cutoff) continue;
    const res = await ctx.db.execute(`DELETE FROM ${table(ctx)} WHERE id = $1 AND status = 'creating'`, [row.id]);
    freed += res.rowCount ?? 0;
  }
  return freed;
}

/** `issue.updated` on a card's issue: look at it now instead of waiting for the job. */
export async function onApprovalIssueUpdated(ctx: PluginContext, issueId: string | undefined): Promise<void> {
  if (!issueId) return;
  const rows = await ctx.db.query<ApprovalRow>(`SELECT ${COLS} FROM ${table(ctx)} WHERE issue_id = $1 AND status = 'open' LIMIT 5`, [issueId]);
  for (const row of rows) await syncApproval(ctx, row);
}

/** All subscriptions: one `requested` per origin plugin, plus the acknowledgement from each. */
export function registerPartnerApprovals(ctx: PluginContext, resolve: ResolveCrmPartner): void {
  for (const kind of PARTNER_APPROVAL_KINDS) {
    const origin = PARTNER_APPROVAL_ORIGINS[kind];
    ctx.events.on(pluginEvent(origin, PARTNER_APPROVAL_EVENTS.requested), async (event) => {
      try {
        await onApprovalRequested(ctx, event, kind, resolve);
      } catch (error) {
        ctx.logger.warn("Partner approval request failed", { kind, error: error instanceof Error ? error.message : String(error) });
      }
    });
    ctx.events.on(pluginEvent(origin, PARTNER_APPROVAL_EVENTS.applied), (event) => onApprovalApplied(ctx, event));
  }
}

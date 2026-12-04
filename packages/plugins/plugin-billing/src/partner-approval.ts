/**
 * Quotes a partner can accept inside their own Paperclip (Cross-Org Partner Collaboration, M6).
 *
 * `offerQuoteToPartner` runs when a quote goes out to a CRM COMPANY. It only announces it (`partner-approval.requested`);
 * Partners decides whether that company is bound to an active partner org and, if so, opens the one-click card there.
 * An unbound client is untouched: the emailed quote and its link work exactly as before.
 *
 * `applyPartnerQuoteDecision` is the way back. It reuses the quote's own accept path (status `accepted` + `quote.accepted`
 * to the CRM), is safe to run twice (Partners re-sends a decision until it is acknowledged) and never moves a quote that
 * has since been converted, declined or edited away.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { formatMoneyMinor, partnerApprovalKey, requestPartnerApproval, type PartnerApprovalDecided } from "@partnersinbiz/pib-plugin-kit";
import { getQuote, quoteLinesFor, saveQuoteStatus, table, type QuoteRow } from "./db.js";
import { invoiceNumberLabel } from "./invoice-number.js";

const CHANGES_MARKER = "Partner requested changes [";

/** What the partner approves: the total, every line, and how many times they already asked for changes. A quote re-sent after a change request is a new version, so it gets a new card. */
export async function quoteVersion(ctx: PluginContext, quote: QuoteRow): Promise<string> {
  const lines = (await quoteLinesFor(ctx, quote.id)).map((l) => [l.description, Number(l.quantity), Number(l.unit_amount_minor), l.tax_code ?? null]);
  const asked = await ctx.db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM ${table(ctx, "follow_ups")} WHERE company_id = $1 AND subject_kind = 'quote' AND subject_id = $2 AND created_by LIKE $3`,
    [quote.company_id, quote.id, `${CHANGES_MARKER}%`],
  );
  return createHash("sha256").update(JSON.stringify([Number(quote.total_minor), quote.currency, lines, Number(asked[0]?.n ?? 0)])).digest("hex").slice(0, 16);
}

export async function offerQuoteToPartner(ctx: PluginContext, quote: QuoteRow): Promise<boolean> {
  // A contact is a person, not a company a partner org can be bound to.
  if (quote.customer_kind !== "company" || !quote.customer_ref) return false;
  const number = invoiceNumberLabel(quote.number);
  const total = formatMoneyMinor(Number(quote.total_minor), quote.currency);
  const version = await quoteVersion(ctx, quote);
  return requestPartnerApproval(ctx, quote.company_id, {
    key: partnerApprovalKey("quote", quote.id, version),
    kind: "quote",
    originRef: quote.id,
    version,
    crmCompanyId: quote.customer_ref,
    title: `Quote ${number}`,
    summary: `Quote ${number} for ${total} is waiting for your acceptance.`,
    detailsMarkdown: `**Total:** ${total}${quote.valid_until ? `\n**Valid until:** ${String(quote.valid_until).slice(0, 10)}` : ""}`,
  });
}

export async function applyPartnerQuoteDecision(
  ctx: PluginContext,
  companyId: string,
  decided: PartnerApprovalDecided,
  announceAccepted: (ctx: PluginContext, quote: QuoteRow) => Promise<void>,
): Promise<string> {
  const quote = await getQuote(ctx, decided.originRef);
  if (!quote || quote.company_id !== companyId) return "gone";
  const who = decided.partnerCompanyName ?? "The partner";
  if (decided.decision === "changes_requested") {
    // Billing cannot edit a sent quote on the client's say-so: the note lands where the account manager looks (follow-ups).
    const marker = `${CHANGES_MARKER}${decided.key}]`;
    const have = await ctx.db.query<{ id: string }>(
      `SELECT id FROM ${table(ctx, "follow_ups")} WHERE company_id = $1 AND subject_kind = 'quote' AND subject_id = $2 AND created_by = $3 LIMIT 1`,
      [companyId, quote.id, marker.slice(0, 120)],
    );
    if (have.length > 0) return "already_applied";
    await ctx.db.execute(
      `INSERT INTO ${table(ctx, "follow_ups")} (id, company_id, subject_kind, subject_id, note, mail_draft_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [randomUUID(), companyId, "quote", quote.id, `${who} asked for changes to this quote: ${decided.note ?? "(no note was written)"}`.slice(0, 1000), null, marker.slice(0, 120)],
    );
    return "applied";
  }
  if (quote.status === "accepted" || quote.status === "converted") return "already_applied";
  // The quote was revised or re-sent after this card: the partner approved an older version.
  if (decided.version && decided.version !== (await quoteVersion(ctx, quote))) return "stale";
  if (quote.status !== "sent" && quote.status !== "draft" && quote.status !== "expired") return "not_open";
  quote.status = "accepted";
  quote.accepted_at = decided.decidedAt;
  await saveQuoteStatus(ctx, quote);
  await announceAccepted(ctx, quote);
  return "applied";
}

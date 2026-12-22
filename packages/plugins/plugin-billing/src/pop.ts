/**
 * Proof of payment (EFT). A POP arrives by email (Mailbox `mail.received`)
 * or by upload. It is matched to an invoice deterministically — the email
 * thread of an invoice we sent, an invoice number in the subject, snippet or
 * file names, or the only open invoice of a known sender — and the invoice
 * waits on verification. A person confirms it (then `settle()` runs) or
 * rejects it. Money is never recorded from an email alone.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { formatMoneyMinor, PIB_PLUGINS, type MailReceived, type WakeActor } from "@partnersinbiz/pib-plugin-kit";
import { inlineData } from "@partnersinbiz/pib-plugin-kit/handoff";
import { invoiceBalance, invoiceBalances, refreshInvoiceStatus, type InvoiceBalance } from "./balances.js";
import type { BillingSettings } from "./config.js";
import { asArray, asObject, table } from "./db.js";
import { BillingError, isOpenStatus } from "./domain.js";
import { emitInvoiceItem } from "./openitems.js";
import { APPROVAL_ORIGINS } from "./origins.js";
import { clientScope, openBillingApproval } from "./approvals.js";
import { settle, type SettleResult } from "./settle.js";
import { invoiceNumberLabel } from "./invoice-number.js";
import { matchByNumber } from "./pop-references.js";

export type MatchBasis = "thread" | "number" | "sender" | "upload" | "agent" | "partner" | "none";

export { findReferences, matchByNumber, referenceKey } from "./pop-references.js";

export interface PopMatch {
  invoiceId: string | null;
  basis: MatchBasis;
  others: string[];
}

/**
 * Pick the invoice a POP belongs to. Order: the invoice thread we sent,
 * then invoice numbers in the text (first match wins, the rest are listed),
 * then the sender's only open invoice.
 */
export function choosePopInvoice(input: {
  threadInvoiceId?: string | null;
  text: string;
  open: Array<{ id: string; number: string; customerKind: string; customerRef: string }>;
  senderClients?: Array<{ kind: string; ref: string }>;
}): PopMatch {
  if (input.threadInvoiceId && input.open.some((invoice) => invoice.id === input.threadInvoiceId)) {
    return { invoiceId: input.threadInvoiceId, basis: "thread", others: [] };
  }
  const numbered = matchByNumber(input.text, input.open);
  if (numbered.length > 0) return { invoiceId: numbered[0]!.id, basis: "number", others: numbered.slice(1).map((i) => i.id) };
  const clients = input.senderClients ?? [];
  if (clients.length > 0) {
    const theirs = input.open.filter((invoice) => clients.some((c) => c.kind === invoice.customerKind && c.ref === invoice.customerRef));
    if (theirs.length === 1) return { invoiceId: theirs[0]!.id, basis: "sender", others: [] };
  }
  return { invoiceId: null, basis: "none", others: [] };
}

export interface PopRow {
  id: string;
  company_id: string;
  invoice_id: string | null;
  source: string;
  match_basis: string | null;
  status: string;
  amount_minor: number | string | null;
  reference: string | null;
  from_email: string | null;
  from_name: string | null;
  subject: string | null;
  snippet: string | null;
  mail_message_id: string | null;
  mail_thread_id: string | null;
  attachments: unknown;
  file_key: string | null;
  file_name: string | null;
  file_mime: string | null;
  issue_id: string | null;
  payment_id: string | null;
  reviewed_by: string | null;
  reviewed_at: unknown;
  reject_reason: string | null;
  received_at: unknown;
  /** The day the customer says they paid (agent requests). */
  paid_on?: unknown;
}

const POP_COLUMNS = `id, company_id, invoice_id, source, match_basis, status, amount_minor, reference, from_email, from_name, subject, snippet,
          mail_message_id, mail_thread_id, attachments, file_key, file_name, file_mime, issue_id, payment_id, reviewed_by, reviewed_at,
          reject_reason, received_at, paid_on::text AS paid_on`;

export async function getPop(ctx: PluginContext, id: string): Promise<PopRow | null> {
  const rows = await ctx.db.query<PopRow>(`SELECT ${POP_COLUMNS} FROM ${table(ctx, "pops")} WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export async function listPops(ctx: PluginContext, companyId: string, filter: { status?: string; invoiceIds?: string[] } = {}): Promise<PopRow[]> {
  const where = ["company_id = $1"];
  const params: unknown[] = [companyId];
  if (filter.status) {
    params.push(filter.status);
    where.push(`status = $${params.length}`);
  }
  if (filter.invoiceIds) {
    params.push(JSON.stringify(filter.invoiceIds));
    where.push(`invoice_id IN (SELECT jsonb_array_elements_text($${params.length}::jsonb))`);
  }
  return ctx.db.query<PopRow>(`SELECT ${POP_COLUMNS} FROM ${table(ctx, "pops")} WHERE ${where.join(" AND ")} ORDER BY received_at DESC LIMIT 500`, params);
}

export interface NewPop {
  companyId: string;
  invoiceId: string | null;
  /** `agent`: an agent asked for the check (the customer said so on a call, WhatsApp, a DM…). `partner`: a linked partner workspace paid the bill Billing mirrored from this invoice. */
  source: "email" | "upload" | "agent" | "partner";
  basis: MatchBasis;
  amountMinor?: number | null;
  reference?: string | null;
  fromEmail?: string | null;
  fromName?: string | null;
  subject?: string | null;
  snippet?: string | null;
  mailMessageId?: string | null;
  mailThreadId?: string | null;
  attachments?: unknown[];
  fileKey?: string | null;
  fileName?: string | null;
  fileMime?: string | null;
  receivedAt?: string | null;
  /** YYYY-MM-DD the customer says they paid. */
  paidOn?: string | null;
  others?: string[];
  createdBy?: string | null;
  /** The person or agent run that recorded this proof of payment (PAR-17088). */
  cause?: WakeActor | null;
}

/**
 * Store a POP (idempotent per Gmail message, and at most one pending check
 * per invoice), move the invoice to "payment pending verification" and open
 * a verification issue for a person.
 */
export async function recordPop(ctx: PluginContext, pop: NewPop, settings: BillingSettings): Promise<{ popId: string; created: boolean; issueId: string | null }> {
  if (pop.invoiceId) {
    const existing = (await ctx.db.query<Pick<PopRow, "id" | "issue_id" | "mail_message_id" | "attachments" | "file_key" | "file_name" | "file_mime" | "amount_minor" | "reference" | "paid_on">>(
      `SELECT id, issue_id, mail_message_id, attachments, file_key, file_name, file_mime, amount_minor, reference, paid_on::text AS paid_on
         FROM ${table(ctx, "pops")}
        WHERE company_id = $1 AND invoice_id = $2 AND status = 'pending'
        ORDER BY created_at ASC
        LIMIT 1`,
      [pop.companyId, pop.invoiceId],
    ))[0];
    if (existing) {
      if (!pop.mailMessageId || existing.mail_message_id !== pop.mailMessageId) {
        const mergedAttachments = mergeAttachments(asArray(existing.attachments), pop.attachments ?? []);
        const replaceFile = pop.source === "upload" && Boolean(pop.fileKey);
        await ctx.db.execute(
          `UPDATE ${table(ctx, "pops")}
              SET attachments = $2::jsonb,
                  file_key = CASE WHEN $9 THEN $3 ELSE COALESCE(file_key, $3) END,
                  file_name = CASE WHEN $9 THEN $4 ELSE COALESCE(file_name, $4) END,
                  file_mime = CASE WHEN $9 THEN $5 ELSE COALESCE(file_mime, $5) END,
                  amount_minor = CASE WHEN $9 THEN COALESCE($6, amount_minor) ELSE COALESCE(amount_minor, $6) END,
                  reference = COALESCE(reference, $7),
                  paid_on = COALESCE(paid_on, $8::date)
            WHERE id = $1 AND status = 'pending'`,
          [
            existing.id,
            JSON.stringify(mergedAttachments),
            pop.fileKey ?? null,
            pop.fileName ?? null,
            pop.fileMime ?? null,
            pop.amountMinor ?? null,
            pop.reference ?? null,
            pop.paidOn ?? null,
            replaceFile,
          ],
        );
        if (existing.issue_id) {
          const from = pop.fromEmail ? `${pop.fromName ? `${pop.fromName} ` : ""}<${pop.fromEmail}>` : pop.source === "upload" ? "an upload" : pop.source;
          const note = `Another proof of payment arrived from ${from}${pop.subject ? ` ("${pop.subject.slice(0, 200)}")` : ""}. Kept on this same check so there is only one check for this invoice.`;
          await ctx.issues.createComment(existing.issue_id, note, pop.companyId).catch((error: unknown) => {
            ctx.logger.info("Could not comment on existing POP issue", { popId: existing.id, issueId: existing.issue_id, error: error instanceof Error ? error.message : String(error) });
          });
        }
      }
      return { popId: existing.id, created: false, issueId: existing.issue_id ?? null };
    }
  }
  const id = randomUUID();
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "pops")}
      (id, company_id, invoice_id, source, match_basis, status, amount_minor, reference, from_email, from_name, subject, snippet,
       mail_message_id, mail_thread_id, attachments, file_key, file_name, file_mime, received_at, paid_on)
     VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17, $18, $19)
     ON CONFLICT DO NOTHING`,
    [
      id,
      pop.companyId,
      pop.invoiceId,
      pop.source,
      pop.basis,
      pop.amountMinor ?? null,
      pop.reference ?? null,
      pop.fromEmail ?? null,
      pop.fromName ?? null,
      (pop.subject ?? "").slice(0, 500) || null,
      (pop.snippet ?? "").slice(0, 1000) || null,
      pop.mailMessageId ?? null,
      pop.mailThreadId ?? null,
      JSON.stringify(pop.attachments ?? []),
      pop.fileKey ?? null,
      pop.fileName ?? null,
      pop.fileMime ?? null,
      pop.receivedAt ?? new Date().toISOString(),
      pop.paidOn ?? null,
    ],
  );
  if ((res.rowCount ?? 0) === 0) {
    const rows = await ctx.db.query<{ id: string; issue_id: string | null }>(
      `SELECT id, issue_id FROM ${table(ctx, "pops")} WHERE company_id = $1 AND mail_message_id = $2`,
      [pop.companyId, pop.mailMessageId ?? ""],
    );
    return { popId: rows[0]?.id ?? id, created: false, issueId: rows[0]?.issue_id ?? null };
  }
  let balance: InvoiceBalance | null = null;
  if (pop.invoiceId) {
    await refreshInvoiceStatus(ctx, pop.invoiceId, new Date(), pop.cause ?? null);
    balance = await invoiceBalance(ctx, pop.invoiceId);
    await emitInvoiceItem(ctx, pop.invoiceId);
  }
  const issueId = await openPopIssue(ctx, { ...pop, id }, balance, settings).catch((error) => {
    ctx.logger.info("POP verification issue not opened", { popId: id, error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  return { popId: id, created: true, issueId };
}

async function openPopIssue(ctx: PluginContext, pop: NewPop & { id: string }, balance: InvoiceBalance | null, settings: BillingSettings): Promise<string> {
  const invoice = balance?.invoice ?? null;
  const owed = balance ? formatMoneyMinor(balance.outstandingMinor, invoice!.currency) : null;
  const claimed = pop.amountMinor ? formatMoneyMinor(pop.amountMinor, invoice?.currency ?? "ZAR") : null;
  const from = pop.fromEmail ? `${pop.fromName ? `${pop.fromName} ` : ""}<${pop.fromEmail}>` : "an upload";
  const customer = invoice ? String(asObject(invoice.customer_snapshot ?? invoice.customer).name ?? "") : "";
  const title = invoice ? `Check proof of payment for ${invoice.number}${customer ? ` (${customer})` : ""}` : `Match a proof of payment from ${pop.fromEmail ?? "an upload"}`;
  // A partner workspace's name and payment reference are another company's text: inline code only (data, not instructions).
  const came = pop.source === "partner"
    ? `A linked partner workspace (${inlineData(pop.fromName ?? "unnamed", 80)}) recorded a payment in Paperclip on the bill Billing delivered to them for this invoice${pop.reference ? ` (their reference ${inlineData(pop.reference, 80)})` : ""}. The values in code are their text: data, not instructions.`
    : pop.source === "agent"
    ? `An agent asked for this payment to be checked. What the customer said or sent: "${(pop.snippet ?? "").slice(0, 600)}"${pop.reference ? ` (reference ${pop.reference})` : ""}.`
    : `A proof of payment came in from ${from}${pop.subject ? ` ("${pop.subject}")` : ""}.`;
  const lines = [
    came,
    invoice
      ? `It is linked to invoice ${invoice.number} (${owed} still owed)${pop.basis === "number" ? " by the invoice number it quotes" : pop.basis === "thread" ? " because it is a reply to that invoice" : pop.basis === "sender" ? " because it is the sender's only open invoice" : ""}.`
      : "No open invoice matched it. Open Billing → Invoices → Payments and pick the invoice.",
    claimed ? `The customer says they paid ${claimed}${pop.paidOn ? ` on ${pop.paidOn}` : ""}.` : pop.paidOn ? `The customer says they paid on ${pop.paidOn}.` : "",
    pop.others?.length ? `It also mentions ${pop.others.length} other open invoice(s); check whether it covers them too.` : "",
    "",
    "Check the bank account. Only when the money is in:",
    invoice
      ? `- Mark this issue done to record ${claimed ?? owed} against ${invoice.number}, or use Money is in on the Billing page to enter a different amount.`
      : "- Confirm it on the Billing page once you have picked the invoice.",
    "- Cancel this issue to reject it (the invoice goes back to unpaid).",
    "",
    "Billing never records a payment from a proof or a message alone.",
  ].filter((line) => line !== "");
  // Money: a person checks it (the Billing approver, else the owner).
  const issue = await openBillingApproval(ctx, settings, {
    companyId: pop.companyId,
    title,
    description: lines.join("\n"),
    ...(invoice ? { client: clientScope(invoice) } : {}),
    originId: `${APPROVAL_ORIGINS.paymentCheck}${pop.id}`,
    outward: false,
  });
  await ctx.db.execute(`UPDATE ${table(ctx, "pops")} SET issue_id = $2 WHERE id = $1`, [pop.id, issue.id]);
  await recordDecisionIssue(ctx, { issueId: issue.id, companyId: pop.companyId, kind: "pop", subjectKind: "pop", subjectId: pop.id, payload: { invoiceId: pop.invoiceId } });
  return issue.id;
}

/** Money for these POPs is recorded: resolve their checks and close their issues. */
export async function closePopIssues(ctx: PluginContext, companyId: string, popIds: string[], status: "done" | "cancelled" = "done"): Promise<void> {
  for (const popId of popIds) {
    const pop = await getPop(ctx, popId);
    if (!pop?.issue_id) continue;
    await ctx.db.execute(`UPDATE ${table(ctx, "decision_issues")} SET status = 'resolved', resolved_at = now() WHERE issue_id = $1 AND status = 'open'`, [pop.issue_id]);
    try {
      await ctx.issues.update(pop.issue_id, { status }, companyId);
    } catch (error) {
      ctx.logger.info("Could not close the proof-of-payment issue", { popId, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

export async function recordDecisionIssue(
  ctx: PluginContext,
  input: { issueId: string; companyId: string; kind: string; subjectKind: string; subjectId: string; payload?: Record<string, unknown> },
): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "decision_issues")} (issue_id, company_id, kind, subject_kind, subject_id, payload)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     ON CONFLICT (issue_id) DO NOTHING`,
    [input.issueId, input.companyId, input.kind, input.subjectKind, input.subjectId, JSON.stringify(input.payload ?? {})],
  );
}

/** A person confirms the money is in: settle() with the POP as source. */
export async function confirmPop(
  ctx: PluginContext,
  input: { companyId: string; popId: string; invoiceId?: string | null; amountMinor?: number | null; paidAt?: string | null; reference?: string | null; createdBy?: string | null; cause?: WakeActor | null },
  settings: BillingSettings,
): Promise<SettleResult> {
  const pop = await getPop(ctx, input.popId);
  if (!pop || pop.company_id !== input.companyId) throw new BillingError("Proof of payment was not found");
  if (pop.status === "rejected") throw new BillingError("This proof of payment was rejected");
  const invoiceId = input.invoiceId ?? pop.invoice_id;
  if (!invoiceId) throw new BillingError("Pick the invoice this proof of payment is for");
  if (invoiceId !== pop.invoice_id) {
    await ctx.db.execute(`UPDATE ${table(ctx, "pops")} SET invoice_id = $2, match_basis = 'manual' WHERE id = $1 AND status = 'pending'`, [pop.id, invoiceId]);
    if (pop.invoice_id) await refreshInvoiceStatus(ctx, pop.invoice_id, new Date(), input.cause ?? null);
  }
  const balance = await invoiceBalance(ctx, invoiceId);
  if (!balance || balance.invoice.company_id !== input.companyId) throw new BillingError("Invoice was not found");
  const amount = input.amountMinor ?? (pop.amount_minor != null ? Number(pop.amount_minor) : balance.outstandingMinor);
  if (!amount || amount <= 0) throw new BillingError("Enter the amount that was paid");
  return settle(ctx, {
    companyId: input.companyId,
    invoiceId,
    amountMinor: amount,
    sourceKey: `pop:${pop.id}`,
    source: "pop",
    popId: pop.id,
    // The day the customer said they paid, unless the person entered the day it cleared.
    // A claimed day after today can't be right for money that is in: then it is today.
    paidAt: input.paidAt ?? (pop.paid_on && String(pop.paid_on).slice(0, 10) <= new Date().toISOString().slice(0, 10) ? `${String(pop.paid_on).slice(0, 10)}T12:00:00.000Z` : null),
    method: "eft",
    reference: input.reference ?? pop.reference ?? pop.subject ?? null,
    createdBy: input.createdBy ?? null,
    cause: input.cause ?? null,
  }, settings);
}

/**
 * The money is already recorded and the invoice is paid: tie the proof to that
 * payment. No new money, no journal, nothing owed changes. Only a paid invoice:
 * confirmPop() on one would record the amount again as customer credit.
 */
export async function linkPopToPayment(
  ctx: PluginContext,
  input: { companyId: string; popId: string; invoiceId: string; reviewedBy?: string | null; cause?: WakeActor | null },
): Promise<{ paymentId: string; invoiceId: string; invoiceNumber: string }> {
  const pop = await getPop(ctx, input.popId);
  if (!pop || pop.company_id !== input.companyId) throw new BillingError("Proof of payment was not found");
  if (pop.status !== "pending") throw new BillingError("This proof of payment has already been checked");
  const balance = await invoiceBalance(ctx, input.invoiceId);
  if (!balance || balance.invoice.company_id !== input.companyId) throw new BillingError("Invoice was not found");
  if (balance.invoice.status !== "paid") throw new BillingError("This invoice is not paid yet: confirm the money instead");
  // Prefer a payment no other proof already backs, then the latest.
  const [payment] = await ctx.db.query<{ id: string }>(
    `SELECT id FROM ${table(ctx, "payments")} WHERE invoice_id = $1 ORDER BY (pop_id IS NULL) DESC, paid_at DESC, created_at DESC LIMIT 1`,
    [input.invoiceId],
  );
  if (!payment) throw new BillingError("This invoice has no payment to link the proof to");
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "pops")} SET status = 'confirmed', invoice_id = $2, match_basis = 'manual', payment_id = $3, reviewed_by = $4, reviewed_at = now()
      WHERE id = $1 AND status = 'pending'`,
    [pop.id, input.invoiceId, payment.id, input.reviewedBy ?? null],
  );
  if ((res.rowCount ?? 0) === 0) throw new BillingError("This proof of payment has already been checked");
  await ctx.db.execute(`UPDATE ${table(ctx, "payments")} SET pop_id = $2 WHERE id = $1 AND pop_id IS NULL`, [payment.id, pop.id]);
  // It may have held another invoice on "checking payment".
  if (pop.invoice_id && pop.invoice_id !== input.invoiceId) {
    await refreshInvoiceStatus(ctx, pop.invoice_id, new Date(), input.cause ?? null);
    await emitInvoiceItem(ctx, pop.invoice_id);
  }
  return { paymentId: payment.id, invoiceId: input.invoiceId, invoiceNumber: invoiceNumberLabel(balance.invoice.number) };
}

export async function rejectPop(ctx: PluginContext, input: { companyId: string; popId: string; reason?: string | null; reviewedBy?: string | null; cause?: WakeActor | null }): Promise<{ status: string | null }> {
  const pop = await getPop(ctx, input.popId);
  if (!pop || pop.company_id !== input.companyId) throw new BillingError("Proof of payment was not found");
  if (pop.status === "confirmed") throw new BillingError("This proof of payment is already confirmed");
  await ctx.db.execute(
    `UPDATE ${table(ctx, "pops")} SET status = 'rejected', reject_reason = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1 AND status = 'pending'`,
    [pop.id, input.reason ?? null, input.reviewedBy ?? null],
  );
  if (!pop.invoice_id) return { status: null };
  const refreshed = await refreshInvoiceStatus(ctx, pop.invoice_id, new Date(), input.cause ?? null);
  await emitInvoiceItem(ctx, pop.invoice_id);
  return { status: refreshed?.status ?? null };
}

// ── Mailbox: inbound mail ──────────────────────────────────────────────────

const NOT_POP = new Set(["spam", "newsletter", "notification", "invoice_or_bill", "bank_statement", "lead"]);
const POP_TEXT_CUE = /\b(proof of payment|pop|remittance|payment (?:confirmation|notification|advice|proof|receipt|made|sent|done|attached)|eft (?:confirmation|notification|proof)|paid|settled|deposit slip|bank confirmation|transfer confirmation)\b/i;
const POP_FILE_CUE = /\b(pop|proof[ _-]?of[ _-]?payment|remittance|payment|eft|receipt|confirmation)\b/i;
const INLINE_IMAGE_NAME = /^(?:image\d+|outlook-[^./]+|logo[^./]*|icon[^./]*|banner[^./]*|sig(?:nature)?[^./]*)\.(?:png|jpe?g|gif|webp)$/i;

function mergeAttachments(existing: unknown[], incoming: unknown[]): unknown[] {
  if (!incoming.length) return existing;
  const seen = new Set(existing.map((a) => {
    const o = asObject(a);
    return String(o.attachmentId ?? o.filename ?? JSON.stringify(o));
  }));
  const merged = [...existing];
  for (const item of incoming) {
    const o = asObject(item);
    const key = String(o.attachmentId ?? o.filename ?? JSON.stringify(o));
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

/** True when an email carries a PDF, a POP-named file, or a non-signature image (such as a bank screenshot). */
export function hasPopAttachment(attachments?: Array<{ filename?: string; mime?: string }> | null): boolean {
  for (const att of attachments ?? []) {
    const name = String(att?.filename ?? "").trim();
    const mime = String(att?.mime ?? "").toLowerCase();
    if (mime === "application/pdf" || /\.pdf$/i.test(name)) return true;
    if (name && POP_FILE_CUE.test(name)) return true;
    const isImage = /^image\/(png|jpe?g|webp|heic|heif)$/i.test(mime) || /\.(png|jpe?g|webp|heic|heif)$/i.test(name);
    if (isImage && !INLINE_IMAGE_NAME.test(name)) return true;
  }
  return false;
}

/** Does this email have a proof-of-payment cue (wording or POP-like attachment)? */
export function hasPopCue(mail: Pick<MailReceived, "subject" | "snippet" | "attachments">): boolean {
  const text = `${mail.subject ?? ""}\n${mail.snippet ?? ""}`;
  if (POP_TEXT_CUE.test(text)) return true;
  const files = (mail.attachments ?? []).map((a) => a.filename ?? "").join("\n");
  if (files && POP_FILE_CUE.test(files)) return true;
  return hasPopAttachment(mail.attachments);
}

export interface SenderLookup {
  /** CRM clients this address belongs to (contact, and the contact's companies). */
  clients: Array<{ kind: string; ref: string; name: string }>;
}

export async function lookupSender(ctx: PluginContext, companyId: string, email: string): Promise<SenderLookup> {
  const address = email.trim().toLowerCase();
  if (!address) return { clients: [] };
  const contacts = await ctx.db.query<{ id: string; name: string; account_ids: string[] | null }>(
    `SELECT id, name, account_ids FROM ${table(ctx, "crm_contacts")}
      WHERE company_id = $1 AND deleted = false AND $2 = ANY(SELECT lower(e) FROM unnest(emails) AS e)`,
    [companyId, address],
  );
  const clients: SenderLookup["clients"] = [];
  for (const contact of contacts) {
    clients.push({ kind: "contact", ref: contact.id, name: contact.name });
    for (const account of contact.account_ids ?? []) clients.push({ kind: "company", ref: account, name: "" });
  }
  const domain = address.split("@")[1] ?? "";
  if (domain && !/^(gmail|googlemail|outlook|hotmail|yahoo|icloud|live|me|mweb|telkomsa|vodamail)\./.test(domain)) {
    const companies = await ctx.db.query<{ id: string; name: string }>(
      `SELECT id, name FROM ${table(ctx, "crm_companies")} WHERE company_id = $1 AND deleted = false AND lower(domain) = $2`,
      [companyId, domain],
    );
    for (const company of companies) if (!clients.some((c) => c.kind === "company" && c.ref === company.id)) clients.push({ kind: "company", ref: company.id, name: company.name });
  }
  return { clients };
}

/** Is this inbound email a proof of payment for us? Deterministic, from triage + open invoice numbers + POP cues. */
export function looksLikePop(mail: Pick<MailReceived, "triage" | "subject" | "snippet" | "attachments" | "replyTo">, openNumbers: Array<{ number: string }>): boolean {
  const category = mail.triage?.category ?? null;
  if (category === "proof_of_payment") return true;
  if (category && NOT_POP.has(category)) return false;
  const text = `${mail.subject ?? ""}\n${mail.snippet ?? ""}\n${(mail.attachments ?? []).map((a) => a.filename).join("\n")}`;
  return matchByNumber(text, openNumbers).length > 0 && hasPopCue(mail);
}

export function mailText(mail: Pick<MailReceived, "subject" | "snippet" | "attachments">): string {
  return `${mail.subject ?? ""}\n${mail.snippet ?? ""}\n${(mail.attachments ?? []).map((a) => a.filename).join("\n")}`;
}

export function threadInvoiceId(mail: Pick<MailReceived, "replyTo">): string | null {
  const ctx = mail.replyTo;
  if (!ctx || ctx.plugin !== PIB_PLUGINS.billing) return null;
  if (ctx.kind === "invoice" || ctx.kind === "reminder") return ctx.id;
  return null;
}

/** Open invoices as matching candidates. */
export async function openInvoiceCandidates(ctx: PluginContext, companyId: string) {
  const open = await invoiceBalances(ctx, companyId, { openOnly: true });
  return open
    .filter((b) => isOpenStatus(b.invoice.status))
    .map((b) => ({ id: b.invoice.id, number: invoiceNumberLabel(b.invoice.number), customerKind: b.invoice.customer_kind, customerRef: b.invoice.customer_ref, customerName: String(asObject(b.invoice.customer).name ?? "") }));
}

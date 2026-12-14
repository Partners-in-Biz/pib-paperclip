/**
 * Invoices and quotes: drafting with per-line VAT codes, numbering, the
 * printable document, sending through the Mailbox after approval, voiding,
 * and recurring copies that keep every field.
 */
import { invoiceNumberLabel } from "./invoice-number.js";
import { createHash, randomUUID } from "node:crypto";
import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { getCrmCompany, getCrmContact, listCrmContactsAtCompany, type CrmCompanyBilling, type MailAddress } from "@partnersinbiz/pib-plugin-kit";
import { invoiceBalance, iso, refreshInvoiceStatus } from "./balances.js";
import { documentBrand } from "./brand.js";
import { billingSettings, defaultTaxCode, emailEnabled, loadBilling, privateR2, type BillingSettings } from "./config.js";
import { saveSentCopy } from "./sent-copy.js";
import {
  asArray,
  asObject,
  getInvoice,
  getQuote,
  grantsForInvoice,
  insertInvoice,
  insertLine,
  insertQuote,
  insertQuoteLine,
  lineExtrasOf,
  linesFor,
  quoteLinesFor,
  saveLineAmounts,
  saveInvoiceTotals,
  saveQuoteStatus,
  table,
  type InvoiceRow,
  type LineRow,
  type QuoteRow,
} from "./db.js";
import { distinctSourceFiles, planSourceFiles } from "./line-sources.js";
import { docFileName, FALLBACK_SENDER_NAME, renderDocument, type DocKind, type DocView } from "./documents.js";
import { BillingError, buildInvoiceHtml, canSeeInvoice, isOpenStatus, markSent, mergeCustomer, nextRunDate, type InvoiceState, type RecurringFrequency } from "./domain.js";
import { esc, getDelivery, invoiceEmail, mailKey, parseAddresses, queueMail, quoteEmail, type EmailContent, type MailKind } from "./mail.js";
import { assertTaxCode, computeDocument, isTaxCodeValue, type DocumentTotals } from "./money.js";
import { ensureInvoiceNumber, nextDocumentNumber } from "./numbering.js";
import { emitQuoteAccepted } from "./handoff.js";
import { emitInvoiceItem } from "./openitems.js";
import { postInvoiceIssue, postInvoiceVoid } from "./posting.js";
import { isCanaryEmail } from "./canary.js";
import { mirrorInvoiceToPartner, withdrawPartnerBills } from "./partner-bills.js";
import { activePaymentLinks, ensurePaymentLinks, retireInvoiceLinks } from "./pay/links.js";
import { percentageFieldsOf } from "./line-render.js";
import { assertOwnKey, documentKey, MAIL_LINK_SECONDS, presignGet, putObject } from "./storage.js";
import { offerQuoteToPartner } from "./partner-approval.js";
import { changedLineInput, extrasSet, newLineInput } from "./line-input.js";
import { actorLabel, currencyCode, errorMessage, optionalBoolean, optionalDate, optionalString, requiredCompany, requiredString, requirePerson } from "./util.js";

// ── Parties ────────────────────────────────────────────────────────────────

export function senderFrom(settings: BillingSettings, override: string | undefined): Record<string, unknown> {
  const base = settings.sender && typeof settings.sender === "object" ? { ...settings.sender } : {};
  if (override) base.name = override;
  if (typeof base.name !== "string" || !base.name.trim()) base.name = FALLBACK_SENDER_NAME;
  return base;
}

function detailsOf(record: { billing?: CrmCompanyBilling | null } | null): CrmCompanyBilling | null {
  const billing = record?.billing;
  return billing && typeof billing === "object" ? billing : null;
}

/**
 * The CRM company's billing details, for a company client; null for a contact client or an unknown company.
 * A failed read throws: a send must not freeze a Bill to block without the details because the projection hiccuped.
 */
export async function customerDetails(ctx: PluginContext, companyId: string, kind: string, ref: string): Promise<CrmCompanyBilling | null> {
  if (kind !== "company") return null;
  return detailsOf(await getCrmCompany(ctx, ctx.db.namespace, companyId, ref, { billing: true }));
}

/** A draft's customer block with today's CRM details. A document that has a frozen snapshot, or is past draft, is never merged. */
async function currentCustomer(
  ctx: PluginContext,
  doc: { company_id: string; status: string; customer_kind: string; customer_ref: string; customer: unknown; customer_snapshot?: unknown },
): Promise<Record<string, unknown>> {
  if (doc.customer_snapshot != null) return asObject(doc.customer_snapshot);
  const customer = asObject(doc.customer);
  if (doc.status !== "draft") return customer;
  return mergeCustomer(customer, await customerDetails(ctx, doc.company_id, doc.customer_kind, doc.customer_ref));
}

/** Customer name + details from the CRM projection, falling back to what the caller passed. */
export async function customerFrom(
  ctx: PluginContext,
  companyId: string,
  kind: "company" | "contact",
  ref: string,
  explicitName: string | undefined,
  explicitEmail?: string,
): Promise<Record<string, unknown>> {
  let customer: Record<string, unknown> = { refKind: kind, refId: ref };
  if (kind === "company") {
    const record = await getCrmCompany(ctx, ctx.db.namespace, companyId, ref, { billing: true }).catch(() => null);
    if (record) customer.name = record.name;
    customer = mergeCustomer(customer, detailsOf(record));
  } else {
    const record = await getCrmContact(ctx, ctx.db.namespace, companyId, ref).catch(() => null);
    if (record) {
      customer.name = record.name;
      if (record.emails[0]) customer.email = record.emails[0];
    }
  }
  if (explicitName) customer.name = explicitName;
  if (explicitEmail) {
    customer.email = explicitEmail;
    delete customer.emailFromCrm;
  }
  if (typeof customer.name !== "string" || !customer.name) {
    throw new BillingError("customerName is required (the customer is not in the CRM client list yet)");
  }
  return customer;
}

export function defaultDueAt(settings: BillingSettings, from = Date.now()): string | null {
  const days = Number(settings.defaultDueDays ?? 0);
  if (!Number.isFinite(days) || days <= 0) return null;
  return new Date(from + days * 86_400_000).toISOString();
}

export function defaultTax(settings: BillingSettings): number {
  const rate = Number(settings.defaultTaxRate ?? 0);
  return Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate : 0;
}

export function customerNameOf(value: unknown): string | null {
  const record = asObject(value);
  return typeof record.name === "string" ? record.name : null;
}

/**
 * Who gets the email: the invoice's `send_to`, the customer's email, else billing contacts at the company.
 * Never an address on a reserved `.invalid` name (the canary client's): a rehearsal sends nothing, so the
 * document is marked sent as it is for a customer with no address.
 */
export async function recipientsFor(
  ctx: PluginContext,
  companyId: string,
  doc: { customer_kind: string; customer_ref: string; customer: unknown; customer_snapshot?: unknown; send_to?: unknown },
): Promise<MailAddress[]> {
  return (await recipientsOf(ctx, companyId, doc)).filter((address) => !isCanaryEmail(address.email));
}

async function recipientsOf(
  ctx: PluginContext,
  companyId: string,
  doc: { customer_kind: string; customer_ref: string; customer: unknown; customer_snapshot?: unknown; send_to?: unknown },
): Promise<MailAddress[]> {
  const explicit = parseAddresses(asArray(doc.send_to));
  if (explicit.length) return explicit;
  const customer = asObject(doc.customer_snapshot ?? doc.customer);
  const direct = parseAddresses(typeof customer.email === "string" ? customer.email : "");
  if (direct.length) return direct.map((a) => ({ ...a, name: typeof customer.name === "string" ? customer.name : null }));
  if (doc.customer_kind === "company") {
    const contacts = await listCrmContactsAtCompany(ctx, ctx.db.namespace, companyId, doc.customer_ref).catch(() => []);
    const withEmail = contacts.filter((c) => c.emails[0]);
    const billing = withEmail.filter((c) => c.tags.some((t) => /bill|account|financ|invoice/i.test(t)));
    const pick = (billing.length ? billing : withEmail).slice(0, 2);
    return pick.map((c) => ({ email: c.emails[0]!.toLowerCase(), name: c.name }));
  }
  if (doc.customer_kind === "contact") {
    const contact = await getCrmContact(ctx, ctx.db.namespace, companyId, doc.customer_ref).catch(() => null);
    if (contact?.emails[0]) return [{ email: contact.emails[0].toLowerCase(), name: contact.name }];
  }
  return [];
}

// ── Access ─────────────────────────────────────────────────────────────────

export async function requireInvoice(ctx: PluginContext, companyId: string, id: string): Promise<InvoiceRow> {
  const invoice = await getInvoice(ctx, id);
  if (!invoice) throw new BillingError("Invoice was not found");
  const grants = await grantsForInvoice(ctx, invoice.id);
  if (!canSeeInvoice(companyId, invoice.company_id, grants.map((grant) => ({ granteeCompanyId: grant.grantee_company_id })))) {
    throw new BillingError("Invoice is not visible");
  }
  return invoice;
}

/** Invoices shared by a partner are read-only for the partner. */
export async function requireOwnInvoice(ctx: PluginContext, companyId: string, id: string): Promise<InvoiceRow> {
  const invoice = await requireInvoice(ctx, companyId, id);
  if (invoice.company_id !== companyId) throw new BillingError("Only the company that issued this invoice can change it");
  return invoice;
}

export async function requireQuote(ctx: PluginContext, companyId: string, id: string): Promise<QuoteRow> {
  const quote = await getQuote(ctx, id);
  if (!quote) throw new BillingError("Quote was not found");
  if (quote.company_id !== companyId) throw new BillingError("Quote is not visible");
  return quote;
}

export function assertEditableInvoice(invoice: InvoiceRow): void {
  if (invoice.status !== "draft") throw new BillingError("Lines can only be added to a draft");
  if (invoice.delivery_status === "queued") throw new BillingError("This invoice is being sent. Wait for the email result, or mark it sent.");
}

// ── Totals ─────────────────────────────────────────────────────────────────

export function totalsOf(lines: LineRow[], doc: { prices_include_vat?: boolean | null; tax_rate: number | string }): DocumentTotals {
  return computeDocument(
    lines.map((line) => ({ quantity: Number(line.quantity), unitAmountMinor: Number(line.unit_amount_minor), taxCode: line.tax_code ?? null })),
    { pricesIncludeVat: Boolean(doc.prices_include_vat), taxRatePercent: Number(doc.tax_rate ?? 0) },
  );
}

/** Recompute line and document totals and store them. total_minor stays the VAT-inclusive total. */
export async function recomputeInvoice(ctx: PluginContext, invoice: InvoiceRow): Promise<DocumentTotals> {
  const lines = await linesFor(ctx, invoice.id);
  const totals = totalsOf(lines, invoice);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const amounts = totals.lines[i]!;
    if (Number(line.net_minor) !== amounts.netMinor || Number(line.vat_minor) !== amounts.vatMinor || Number(line.gross_minor) !== amounts.grossMinor) {
      await saveLineAmounts(ctx, "invoice_lines", line.id, amounts);
    }
  }
  invoice.total_minor = totals.totalMinor;
  invoice.subtotal_minor = totals.subtotalMinor;
  invoice.vat_minor = totals.vatMinor;
  await saveInvoiceTotals(ctx, invoice);
  return totals;
}

export async function recomputeQuote(ctx: PluginContext, quote: QuoteRow): Promise<DocumentTotals> {
  const lines = await quoteLinesFor(ctx, quote.id);
  const totals = totalsOf(lines, quote);
  for (let i = 0; i < lines.length; i += 1) {
    const amounts = totals.lines[i]!;
    const line = lines[i]!;
    if (Number(line.net_minor) !== amounts.netMinor || Number(line.vat_minor) !== amounts.vatMinor || Number(line.gross_minor) !== amounts.grossMinor) {
      await saveLineAmounts(ctx, "quote_lines", line.id, amounts);
    }
  }
  quote.total_minor = totals.totalMinor;
  quote.subtotal_minor = totals.subtotalMinor;
  quote.vat_minor = totals.vatMinor;
  await saveQuoteStatus(ctx, quote);
  return totals;
}

/** A CRM deal id (optional): trimmed, at most 200 characters. */
export function dealIdParam(params: Record<string, unknown>): string | null {
  const value = optionalString(params, "dealId");
  if (!value) return null;
  if (value.length > 200 || /\s/.test(value)) throw new BillingError("dealId must be the CRM deal id");
  return value;
}

function lineTaxCode(params: Record<string, unknown>, fallback: string | null | undefined): string | null {
  const raw = params.taxCode;
  if (raw == null || raw === "") return fallback && isTaxCodeValue(fallback) ? fallback : null;
  return assertTaxCode(raw);
}

// ── Invoices ───────────────────────────────────────────────────────────────

export async function createInvoice(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const currency = currencyCode(requiredString(params, "currency"));
  const customerKind = requiredString(params, "customerKind");
  if (customerKind !== "company" && customerKind !== "contact") throw new BillingError("Customer is a company or a contact");
  const { settings } = await loadBilling(ctx, companyId);
  const customerRef = requiredString(params, "customerRef");
  const customer = await customerFrom(ctx, companyId, customerKind, customerRef, optionalString(params, "customerName"), optionalString(params, "customerEmail"));
  const pricesIncludeVat = optionalBoolean(params, "pricesIncludeVat") ?? Boolean(settings.pricesIncludeVat);
  const taxCode = params.taxCode != null && params.taxCode !== "" ? assertTaxCode(params.taxCode) : defaultTaxCode(settings);
  const row: InvoiceRow = {
    id: randomUUID(),
    company_id: companyId,
    number: null,
    status: "draft",
    currency,
    customer_kind: customerKind,
    customer_ref: customerRef,
    sender: senderFrom(settings, optionalString(params, "senderName")),
    customer,
    sender_snapshot: null,
    customer_snapshot: null,
    total_minor: 0,
    tax_rate: defaultTax(settings),
    due_at: optionalDate(params, "dueAt") ?? defaultDueAt(settings),
    approval_issue_id: null,
    pending_action: null,
    sent_at: null,
    default_tax_code: taxCode,
    prices_include_vat: pricesIncludeVat,
    notes: optionalString(params, "notes") ?? null,
    send_to: params.sendTo != null ? parseAddresses(params.sendTo) : null,
    deal_id: dealIdParam(params),
  };
  await insertInvoice(ctx, row);
  return publicInvoice({ ...row, created_at: new Date().toISOString() });
}

export async function addLine(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const invoice = await requireOwnInvoice(ctx, companyId, requiredString(params, "invoiceId"));
  assertEditableInvoice(invoice);
  const description = requiredString(params, "description");
  const input = await newLineInput(ctx, invoice.company_id, params);
  const lineId = await insertLine(ctx, {
    companyId: invoice.company_id,
    invoiceId: invoice.id,
    description,
    quantity: input.quantity,
    unitAmountMinor: input.unitAmountMinor,
    taxCode: lineTaxCode(params, invoice.default_tax_code),
    ...input.extras,
  });
  await recomputeInvoice(ctx, invoice);
  return { ...publicInvoice(invoice), lineId };
}

export async function updateLine(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const invoice = await requireOwnInvoice(ctx, companyId, requiredString(params, "invoiceId"));
  assertEditableInvoice(invoice);
  const lineId = requiredString(params, "lineId");
  const line = (await linesFor(ctx, invoice.id)).find((l) => l.id === lineId);
  if (!line) throw new BillingError("Line was not found");
  const input = await changedLineInput(ctx, invoice.company_id, line, params);
  const description = optionalString(params, "description") ?? line.description;
  const taxCode = "taxCode" in params ? (params.taxCode == null || params.taxCode === "" ? null : assertTaxCode(params.taxCode)) : line.tax_code ?? null;
  const extras = extrasSet(input.extras, 7);
  await ctx.db.execute(
    `UPDATE ${table(ctx, "invoice_lines")} SET description = $3, quantity = $4, unit_amount_minor = $5, tax_code = $6, ${extras.sql} WHERE id = $1 AND invoice_id = $2`,
    [lineId, invoice.id, description, input.quantity, input.unitAmountMinor, taxCode, ...extras.values],
  );
  await recomputeInvoice(ctx, invoice);
  return publicInvoice(invoice);
}

export async function removeLine(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const invoice = await requireOwnInvoice(ctx, companyId, requiredString(params, "invoiceId"));
  assertEditableInvoice(invoice);
  const lineId = requiredString(params, "lineId");
  // A line billed from a time entry releases the entry.
  await ctx.db.execute(`UPDATE ${table(ctx, "time_entries")} SET invoice_id = NULL, bill_token = NULL, updated_at = now() WHERE invoice_id = $1 AND id IN (SELECT time_entry_id FROM ${table(ctx, "invoice_lines")} WHERE id = $2)`, [invoice.id, lineId]);
  await ctx.db.execute(`DELETE FROM ${table(ctx, "invoice_lines")} WHERE id = $1 AND invoice_id = $2`, [lineId, invoice.id]);
  await recomputeInvoice(ctx, invoice);
  return publicInvoice(invoice);
}

export async function updateInvoice(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const invoice = await requireOwnInvoice(ctx, companyId, requiredString(params, "invoiceId"));
  const draftOnly = ["currency", "pricesIncludeVat", "defaultTaxCode", "customerName"].some((key) => key in params);
  const dealId = "dealId" in params ? dealIdParam(params) : invoice.deal_id ?? null;
  if (draftOnly) assertEditableInvoice(invoice);
  if (invoice.status === "cancelled") throw new BillingError("This invoice is cancelled");
  const dueAt = "dueAt" in params ? optionalDate(params, "dueAt") ?? null : iso(invoice.due_at);
  const notes = "notes" in params ? optionalString(params, "notes") ?? null : invoice.notes ?? null;
  const sendTo = "sendTo" in params ? parseAddresses(params.sendTo) : parseAddresses(asArray(invoice.send_to));
  const currency = "currency" in params ? currencyCode(params.currency) : invoice.currency;
  const pricesIncludeVat = optionalBoolean(params, "pricesIncludeVat") ?? Boolean(invoice.prices_include_vat);
  const defaultCode = "defaultTaxCode" in params ? (params.defaultTaxCode ? assertTaxCode(params.defaultTaxCode) : null) : invoice.default_tax_code ?? null;
  const customer = asObject(invoice.customer);
  if (optionalString(params, "customerName")) customer.name = optionalString(params, "customerName");
  await ctx.db.execute(
    `UPDATE ${table(ctx, "invoices")}
        SET due_at = $2, notes = $3, send_to = $4::jsonb, currency = $5, prices_include_vat = $6, default_tax_code = $7, customer = $8::jsonb,
            deal_id = $9, updated_at = now()
      WHERE id = $1`,
    [invoice.id, dueAt, notes, JSON.stringify(sendTo), currency, pricesIncludeVat, defaultCode, JSON.stringify(customer), dealId],
  );
  const fresh = (await getInvoice(ctx, invoice.id))!;
  if (fresh.status === "draft") await recomputeInvoice(ctx, fresh);
  else {
    await refreshInvoiceStatus(ctx, fresh.id);
    await emitInvoiceItem(ctx, fresh.id);
  }
  return publicInvoice((await getInvoice(ctx, invoice.id))!);
}

/**
 * The 0.2 "one VAT rate for the whole invoice" tool: sets the rate and clears
 * per-line codes so the rate applies to every line (legacy totals).
 */
export async function setInvoiceTax(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>, rate: number) {
  const companyId = requiredCompany(context);
  const invoice = await requireOwnInvoice(ctx, companyId, requiredString(params, "invoiceId"));
  if (invoice.status !== "draft") throw new BillingError("Tax can only be set on a draft invoice");
  invoice.tax_rate = rate;
  invoice.default_tax_code = null;
  await ctx.db.execute(`UPDATE ${table(ctx, "invoice_lines")} SET tax_code = NULL WHERE invoice_id = $1`, [invoice.id]);
  await recomputeInvoice(ctx, invoice);
  return { invoiceId: invoice.id, taxRate: rate, totalMinor: Number(invoice.total_minor) };
}

export function publicInvoice(invoice: InvoiceRow) {
  return {
    id: invoice.id,
    number: invoice.number,
    status: invoice.status,
    currency: invoice.currency,
    customerKind: invoice.customer_kind,
    customerRef: invoice.customer_ref,
    customerName: customerNameOf(invoice.customer_snapshot ?? invoice.customer),
    taxRate: Number(invoice.tax_rate ?? 0),
    defaultTaxCode: invoice.default_tax_code ?? null,
    pricesIncludeVat: Boolean(invoice.prices_include_vat),
    dueAt: iso(invoice.due_at),
    sentAt: iso(invoice.sent_at),
    paidAt: iso(invoice.paid_at),
    subtotalMinor: Number(invoice.subtotal_minor ?? 0),
    vatMinor: Number(invoice.vat_minor ?? 0),
    totalMinor: Number(invoice.total_minor),
    pendingAction: invoice.pending_action,
    approvalIssueId: invoice.approval_issue_id,
    deliveryStatus: invoice.delivery_status ?? null,
    deliveryError: invoice.delivery_error ?? null,
    ledgerStatus: invoice.ledger_status ?? null,
    ledgerError: invoice.ledger_error ?? null,
    journalNumber: invoice.issue_journal ?? null,
    notes: invoice.notes ?? null,
    sendTo: parseAddresses(asArray(invoice.send_to)),
    recurringId: invoice.recurring_id ?? null,
    subscriptionId: invoice.subscription_id ?? null,
    quoteId: invoice.quote_id ?? null,
    dealId: invoice.deal_id ?? null,
    createdAt: iso(invoice.created_at),
  };
}

// ── Quotes ─────────────────────────────────────────────────────────────────

export async function createQuote(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const currency = currencyCode(requiredString(params, "currency"));
  const customerKind = requiredString(params, "customerKind");
  if (customerKind !== "company" && customerKind !== "contact") throw new BillingError("Customer is a company or a contact");
  const { settings } = await loadBilling(ctx, companyId);
  const customerRef = requiredString(params, "customerRef");
  const customer = await customerFrom(ctx, companyId, customerKind, customerRef, optionalString(params, "customerName"), optionalString(params, "customerEmail"));
  const row: QuoteRow = {
    id: randomUUID(),
    company_id: companyId,
    number: await nextDocumentNumber(ctx, companyId, "quote", { kind: customerKind, ref: customerRef, name: String(customer.name) }, settings),
    status: "draft",
    currency,
    customer_kind: customerKind,
    customer_ref: customerRef,
    sender: senderFrom(settings, optionalString(params, "senderName")),
    customer,
    total_minor: 0,
    tax_rate: defaultTax(settings),
    valid_until: optionalDate(params, "validUntil") ?? null,
    converted_invoice_id: null,
    default_tax_code: params.taxCode ? assertTaxCode(params.taxCode) : defaultTaxCode(settings),
    prices_include_vat: optionalBoolean(params, "pricesIncludeVat") ?? Boolean(settings.pricesIncludeVat),
    notes: optionalString(params, "notes") ?? null,
    deal_id: dealIdParam(params),
  };
  await insertQuote(ctx, row);
  return publicQuote({ ...row, created_at: new Date().toISOString() });
}

function assertEditableQuote(quote: QuoteRow): void {
  if (quote.status !== "draft") throw new BillingError("Lines can only be added to a draft quote");
  if (quote.delivery_status === "queued") throw new BillingError("This quote is being sent");
}

export async function addQuoteLine(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const quote = await requireQuote(ctx, companyId, requiredString(params, "quoteId"));
  assertEditableQuote(quote);
  const description = requiredString(params, "description");
  const input = await newLineInput(ctx, quote.company_id, params);
  const lineId = await insertQuoteLine(ctx, {
    companyId: quote.company_id,
    quoteId: quote.id,
    description,
    quantity: input.quantity,
    unitAmountMinor: input.unitAmountMinor,
    taxCode: lineTaxCode(params, quote.default_tax_code),
    ...input.extras,
  });
  await recomputeQuote(ctx, quote);
  return { ...publicQuote(quote), lineId };
}

export async function updateQuoteLine(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const quote = await requireQuote(ctx, companyId, requiredString(params, "quoteId"));
  assertEditableQuote(quote);
  const lineId = requiredString(params, "lineId");
  const line = (await quoteLinesFor(ctx, quote.id)).find((l) => l.id === lineId);
  if (!line) throw new BillingError("Line was not found");
  const input = await changedLineInput(ctx, quote.company_id, line, params);
  const taxCode = "taxCode" in params ? (params.taxCode ? assertTaxCode(params.taxCode) : null) : line.tax_code ?? null;
  const extras = extrasSet(input.extras, 7);
  await ctx.db.execute(
    `UPDATE ${table(ctx, "quote_lines")} SET description = $3, quantity = $4, unit_amount_minor = $5, tax_code = $6, ${extras.sql} WHERE id = $1 AND quote_id = $2`,
    [lineId, quote.id, optionalString(params, "description") ?? line.description, input.quantity, input.unitAmountMinor, taxCode, ...extras.values],
  );
  await recomputeQuote(ctx, quote);
  return publicQuote(quote);
}

export async function removeQuoteLine(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const quote = await requireQuote(ctx, companyId, requiredString(params, "quoteId"));
  assertEditableQuote(quote);
  await ctx.db.execute(`DELETE FROM ${table(ctx, "quote_lines")} WHERE id = $1 AND quote_id = $2`, [requiredString(params, "lineId"), quote.id]);
  await recomputeQuote(ctx, quote);
  return publicQuote(quote);
}

export async function updateQuote(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const quote = await requireQuote(ctx, companyId, requiredString(params, "quoteId"));
  if (quote.status !== "draft" && ["currency", "pricesIncludeVat", "defaultTaxCode"].some((k) => k in params)) throw new BillingError("Only a draft quote can change");
  if (quote.status === "converted" && ["validUntil", "sendTo"].some((k) => k in params)) throw new BillingError("This quote is converted to an invoice; change the invoice instead");
  await ctx.db.execute(
    `UPDATE ${table(ctx, "quotes")}
        SET valid_until = $2, notes = $3, send_to = $4::jsonb, currency = $5, prices_include_vat = $6, default_tax_code = $7, deal_id = $8, updated_at = now()
      WHERE id = $1`,
    [
      quote.id,
      "validUntil" in params ? optionalDate(params, "validUntil") ?? null : iso(quote.valid_until),
      "notes" in params ? optionalString(params, "notes") ?? null : quote.notes ?? null,
      JSON.stringify("sendTo" in params ? parseAddresses(params.sendTo) : parseAddresses(asArray(quote.send_to))),
      "currency" in params ? currencyCode(params.currency) : quote.currency,
      optionalBoolean(params, "pricesIncludeVat") ?? Boolean(quote.prices_include_vat),
      "defaultTaxCode" in params ? (params.defaultTaxCode ? assertTaxCode(params.defaultTaxCode) : null) : quote.default_tax_code ?? null,
      "dealId" in params ? dealIdParam(params) : quote.deal_id ?? null,
    ],
  );
  const fresh = (await getQuote(ctx, quote.id))!;
  if (fresh.status === "draft") await recomputeQuote(ctx, fresh);
  return publicQuote(fresh);
}

const QUOTE_MOVES: Record<string, string[]> = {
  draft: ["sent", "accepted", "declined", "expired"],
  sent: ["accepted", "declined", "expired"],
  accepted: ["declined"],
  declined: ["accepted"],
  expired: ["accepted", "sent"],
};

export async function setQuoteStatus(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const quote = await requireQuote(ctx, companyId, requiredString(params, "quoteId"));
  const status = requiredString(params, "status");
  // "Sent" means a person sent it by hand; agents ask for a send with request-quote-send.
  if (status === "sent") requirePerson(context, "marking a quote sent (ask for it with request-quote-send)");
  if (!(QUOTE_MOVES[quote.status] ?? []).includes(status)) throw new BillingError(`A ${quote.status} quote cannot become ${status}`);
  const becameAccepted = status === "accepted" && quote.status !== "accepted";
  quote.status = status;
  if (status === "sent" && !quote.sent_at) quote.sent_at = new Date().toISOString();
  if (becameAccepted) quote.accepted_at = new Date().toISOString();
  await saveQuoteStatus(ctx, quote);
  if (becameAccepted) await announceAccepted(ctx, quote);
  if (status === "sent") await offerQuoteToPartner(ctx, quote);
  return publicQuote(quote);
}

/** Tell the CRM (and anyone listening) that the customer accepted: `quote.accepted`, with the deal. Never blocks the change. */
export async function announceAccepted(ctx: PluginContext, quote: QuoteRow): Promise<void> {
  try {
    await emitQuoteAccepted(ctx, quote, String(iso(quote.accepted_at) ?? new Date().toISOString()));
  } catch (error) {
    ctx.logger.info("quote.accepted hand-off not sent", { quoteId: quote.id, error: error instanceof Error ? error.message : String(error) });
  }
}

export async function convertQuote(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const quote = await requireQuote(ctx, companyId, requiredString(params, "quoteId"));
  if (quote.status !== "accepted") throw new BillingError("Only an accepted quote can be converted to an invoice");
  const { invoice } = await convertQuoteRow(ctx, quote);
  return {
    quote: publicQuote(quote),
    invoice: publicInvoice({ ...invoice, created_at: new Date().toISOString() }),
    next: `Check draft invoice ${invoiceNumberLabel(invoice.number)} (invoice-detail), then ask for it to be sent with request-invoice-send.`,
  };
}

/**
 * Turns an accepted quote into a draft invoice with the same client, lines, VAT codes and deal, and marks the quote converted.
 *
 * With `invoiceId` the work can be repeated: the invoice has that id, an invoice that is already there (a first try stopped half way)
 * is finished instead of made again, and its lines have ids made from the quote's own, so none is copied twice. That is how a signed
 * quote is invoiced (`accepted.ts`): it must make one invoice however often it is asked. Without it (a person or agent converting by
 * hand) everything is new, as before. `dealId` links the invoice to the CRM deal when the quote carries none.
 */
export async function convertQuoteRow(ctx: PluginContext, quote: QuoteRow, options: { invoiceId?: string; dealId?: string | null } = {}): Promise<{ quote: QuoteRow; invoice: InvoiceRow }> {
  const { settings } = await loadBilling(ctx, quote.company_id);
  const dealId = quote.deal_id ?? options.dealId ?? null;
  const existing = options.invoiceId ? await getInvoice(ctx, options.invoiceId) : null;
  let invoice: InvoiceRow;
  if (existing && existing.company_id === quote.company_id) invoice = existing;
  else {
    const customer = mergeCustomer(asObject(quote.customer), await customerDetails(ctx, quote.company_id, quote.customer_kind, quote.customer_ref));
    invoice = {
      id: options.invoiceId ?? randomUUID(),
      company_id: quote.company_id,
      number: null,
      status: "draft",
      currency: quote.currency,
      customer_kind: quote.customer_kind,
      customer_ref: quote.customer_ref,
      sender: asObject(quote.sender),
      customer,
      sender_snapshot: null,
      customer_snapshot: null,
      total_minor: Number(quote.total_minor),
      tax_rate: Number(quote.tax_rate ?? 0),
      due_at: defaultDueAt(settings),
      approval_issue_id: null,
      pending_action: null,
      sent_at: null,
      default_tax_code: quote.default_tax_code ?? null,
      prices_include_vat: Boolean(quote.prices_include_vat),
      notes: quote.notes ?? null,
      subtotal_minor: Number(quote.subtotal_minor ?? 0),
      vat_minor: Number(quote.vat_minor ?? 0),
      send_to: asArray(quote.send_to),
      quote_id: quote.id,
      deal_id: dealId,
    };
    await insertInvoice(ctx, invoice);
  }
  const have = new Set((await linesFor(ctx, invoice.id)).map((line) => line.id));
  for (const line of await quoteLinesFor(ctx, quote.id)) {
    const id = options.invoiceId ? `${invoice.id}:${line.id}` : undefined;
    if (id && have.has(id)) continue;
    await insertLine(ctx, {
      ...(id ? { id } : {}),
      companyId: quote.company_id,
      invoiceId: invoice.id,
      description: line.description,
      quantity: Number(line.quantity),
      unitAmountMinor: Number(line.unit_amount_minor),
      taxCode: line.tax_code ?? null,
      ...lineExtrasOf(line),
    });
  }
  await recomputeInvoice(ctx, invoice);
  quote.status = "converted";
  quote.converted_invoice_id = invoice.id;
  if (!quote.deal_id && dealId) {
    quote.deal_id = dealId;
    await ctx.db.execute(`UPDATE ${table(ctx, "quotes")} SET deal_id = $2 WHERE id = $1 AND deal_id IS NULL`, [quote.id, dealId]);
  }
  await saveQuoteStatus(ctx, quote);
  return { quote, invoice };
}

export function publicQuote(quote: QuoteRow) {
  return {
    id: quote.id,
    number: quote.number,
    status: quote.status,
    currency: quote.currency,
    customerKind: quote.customer_kind,
    customerRef: quote.customer_ref,
    customerName: customerNameOf(quote.customer),
    subtotalMinor: Number(quote.subtotal_minor ?? 0),
    vatMinor: Number(quote.vat_minor ?? 0),
    totalMinor: Number(quote.total_minor),
    validUntil: iso(quote.valid_until),
    convertedInvoiceId: quote.converted_invoice_id,
    defaultTaxCode: quote.default_tax_code ?? null,
    pricesIncludeVat: Boolean(quote.prices_include_vat),
    notes: quote.notes ?? null,
    pendingAction: quote.pending_action ?? null,
    approvalIssueId: quote.approval_issue_id ?? null,
    deliveryStatus: quote.delivery_status ?? null,
    deliveryError: quote.delivery_error ?? null,
    sendTo: parseAddresses(asArray(quote.send_to)),
    dealId: quote.deal_id ?? null,
    sentAt: iso(quote.sent_at),
    acceptedAt: iso(quote.accepted_at),
    createdAt: iso(quote.created_at),
  };
}

// ── Printable views ────────────────────────────────────────────────────────

function lineViews(lines: LineRow[], totals: DocumentTotals): DocView["lines"] {
  return lines.map((line, i) => {
    const amounts = totals.lines[i]!;
    return {
      description: line.description,
      quantity: Number(line.quantity),
      unitAmountMinor: Number(line.unit_amount_minor),
      taxCode: amounts.taxCode,
      rateBp: amounts.rateBp,
      netMinor: amounts.netMinor,
      vatMinor: amounts.vatMinor,
      grossMinor: amounts.grossMinor,
      ...(line.line_kind === "percentage"
        ? {
            lineKind: "percentage" as const,
            percentRateBp: line.rate_bp == null ? null : Number(line.rate_bp),
            baseKind: line.base_kind ?? null,
            baseAmountMinor: line.base_amount_minor == null ? null : Number(line.base_amount_minor),
            sourceLabel: line.source_label ?? null,
            sourceUrl: line.source_url ?? null,
            sourceRef: line.source_ref ?? null,
            sourceFileName: line.source_file_name ?? null,
          }
        : {}),
    };
  });
}

export async function invoiceView(ctx: PluginContext, invoice: InvoiceRow, settings: BillingSettings): Promise<DocView> {
  const lines = await linesFor(ctx, invoice.id);
  const totals = totalsOf(lines, invoice);
  const balance = await invoiceBalance(ctx, invoice.id);
  const sender = asObject(invoice.sender_snapshot ?? invoice.sender);
  const payment = asObject(sender.payment ?? settings.payment ?? {});
  return {
    kind: "invoice",
    number: invoice.number,
    status: invoice.status,
    currency: invoice.currency,
    issuedAt: iso(invoice.sent_at) ?? new Date().toISOString(),
    dueAt: iso(invoice.due_at),
    sender,
    customer: await currentCustomer(ctx, invoice),
    lines: lineViews(lines, totals),
    groups: totals.groups,
    subtotalMinor: totals.subtotalMinor,
    vatMinor: totals.vatMinor,
    totalMinor: totals.totalMinor,
    pricesIncludeVat: Boolean(invoice.prices_include_vat),
    legacy: totals.legacy,
    paidMinor: balance?.state.paidMinor ?? 0,
    creditedMinor: (balance?.state.creditedMinor ?? 0) + (balance?.state.writtenOffMinor ?? 0),
    // What is owed. The row may still be a draft while its email and PDF are made (the send freezes it as "sent" in memory first): a draft owes its whole total, never 0.
    outstandingMinor: invoice.status === "draft" || balance?.invoice.status === "draft" ? totals.totalMinor : balance?.outstandingMinor ?? totals.totalMinor,
    payment: Object.keys(payment).length ? payment : null,
    paymentLinks: (await activePaymentLinks(ctx, invoice)).map((link) => ({ provider: link.provider, label: link.label, url: link.url })),
    notes: invoice.notes ?? settings.invoiceNotes ?? null,
    brand: await documentBrand(ctx, sender, settings),
  };
}

export async function quoteView(ctx: PluginContext, quote: QuoteRow, settings: BillingSettings): Promise<DocView> {
  const lines = await quoteLinesFor(ctx, quote.id);
  const totals = totalsOf(lines, quote);
  const sender = asObject(quote.sender);
  const payment = asObject(sender.payment ?? settings.payment ?? {});
  return {
    kind: "quote",
    number: quote.number,
    status: quote.status,
    currency: quote.currency,
    issuedAt: iso(quote.sent_at) ?? iso(quote.created_at) ?? new Date().toISOString(),
    dueAt: iso(quote.valid_until),
    sender,
    customer: await currentCustomer(ctx, quote),
    lines: lineViews(lines, totals),
    groups: totals.groups,
    subtotalMinor: totals.subtotalMinor,
    vatMinor: totals.vatMinor,
    totalMinor: totals.totalMinor,
    pricesIncludeVat: Boolean(quote.prices_include_vat),
    legacy: totals.legacy,
    notes: quote.notes ?? null,
    payment: Object.keys(payment).length ? payment : null,
    brand: await documentBrand(ctx, sender, settings),
  };
}

// ── Sending ────────────────────────────────────────────────────────────────

/** Freeze sender (with today's EFT details) and customer (with today's CRM billing details) at send time. */
async function freeze(
  ctx: PluginContext,
  invoice: { company_id: string; customer_kind: string; customer_ref: string; sender: unknown; customer: unknown },
  settings: BillingSettings,
) {
  const sender = { ...asObject(invoice.sender) };
  for (const [key, value] of Object.entries(asObject(settings.sender))) {
    if (key !== "name" && typeof value === "string" && value.trim() && !sender[key]) sender[key] = value;
  }
  if (settings.payment && typeof settings.payment === "object") sender.payment = { ...settings.payment };
  const customer = mergeCustomer({ ...asObject(invoice.customer) }, await customerDetails(ctx, invoice.company_id, invoice.customer_kind, invoice.customer_ref));
  return { sender, customer };
}

/** Render the PDF and store it privately; returns a 7-day link for the Mailbox, or null without R2. */
async function storePdf(ctx: PluginContext, companyId: string, kind: DocKind, docId: string, view: DocView, settings: BillingSettings, resolver: Awaited<ReturnType<typeof loadBilling>>["resolver"]) {
  const r2 = await privateR2(resolver, settings).catch(() => null);
  if (!r2) return null;
  const bytes = await renderDocument(view);
  const filename = docFileName(view);
  const key = documentKey(r2, companyId, kind, filename, "pdf");
  await putObject(r2, key, bytes, "application/pdf");
  const tableName = kind === "invoice" ? "invoices" : kind === "quote" ? "quotes" : "credit_notes";
  await ctx.db.execute(`UPDATE ${table(ctx, tableName)} SET pdf_key = $2${kind === "invoice" ? ", pdf_at = now()" : ""} WHERE id = $1`, [docId, key]);
  return { url: presignGet(r2, key, MAIL_LINK_SECONDS, filename), filename, bytes: bytes.byteLength, data: bytes };
}

/**
 * Every path that marks a document sent stores its PDF first (pdf_key is the record of what the client got).
 * Throws when the PDF cannot be rendered or stored, including when private R2 is not set up (PAR-8201).
 */
async function requirePdf(ctx: PluginContext, companyId: string, kind: DocKind, docId: string, view: DocView, settings: BillingSettings, resolver: Awaited<ReturnType<typeof loadBilling>>["resolver"]) {
  const pdf = await storePdf(ctx, companyId, kind, docId, view, settings, resolver).catch((e: unknown) => {
    throw new InvoiceSendError(`PDF not rendered or stored: ${errorMessage(e)}`);
  });
  if (!pdf) throw new InvoiceSendError("PDF not rendered or stored: private document storage (R2) is not set up in Billing settings");
  return pdf;
}

/** The invoice is out: status sent, journal posted, open item shared. Safe to call twice. */
export async function markInvoiceSent(ctx: PluginContext, invoiceId: string, sentAt: string | null, delivery: "sent" | "manual", settings: BillingSettings): Promise<InvoiceRow | null> {
  const invoice = await getInvoice(ctx, invoiceId);
  if (!invoice) return null;
  if (invoice.status === "draft") {
    const state: InvoiceState = {
      status: invoice.status,
      sender: asObject(invoice.sender),
      customer: invoice.customer_snapshot == null ? await currentCustomer(ctx, invoice) : asObject(invoice.customer),
      senderSnapshot: invoice.sender_snapshot == null ? null : asObject(invoice.sender_snapshot),
      customerSnapshot: invoice.customer_snapshot == null ? null : asObject(invoice.customer_snapshot),
      sentAt: null,
    };
    const sent = markSent(state, sentAt ?? new Date().toISOString());
    await ctx.db.execute(
      `UPDATE ${table(ctx, "invoices")}
          SET status = 'sent', sent_at = $2, sender_snapshot = COALESCE(sender_snapshot, $3::jsonb), customer_snapshot = COALESCE(customer_snapshot, $4::jsonb),
              delivery_status = $5, delivery_error = NULL, pending_action = NULL, updated_at = now()
        WHERE id = $1 AND status = 'draft'`,
      [invoice.id, sent.sentAt, JSON.stringify(sent.senderSnapshot), JSON.stringify(sent.customerSnapshot), delivery],
    );
  } else {
    await ctx.db.execute(`UPDATE ${table(ctx, "invoices")} SET delivery_status = $2, delivery_error = NULL, updated_at = now() WHERE id = $1`, [invoice.id, delivery]);
  }
  const fresh = await getInvoice(ctx, invoice.id);
  if (!fresh) return null;
  if (fresh.status !== "draft" && fresh.status !== "cancelled") {
    await postInvoiceIssue(ctx, fresh, settings);
    await refreshInvoiceStatus(ctx, fresh.id);
    await emitInvoiceItem(ctx, fresh.id);
    // A customer that is a linked partner workspace gets it as a draft bill there (once); never fails the send.
    await mirrorInvoiceToPartner(ctx, fresh, settings).catch((error: unknown) =>
      ctx.logger.info("Invoice not mirrored to the partner workspace", { invoiceId: fresh.id, reason: errorMessage(error) }),
    );
  }
  return getInvoice(ctx, invoice.id);
}

export interface SendOutcome {
  mode: "queued" | "manual";
  key?: string;
  to?: MailAddress[];
  attached: boolean;
  note?: string;
  /** Supporting source files that did not fit the email's size budget and went as 7-day links in the body. */
  sourcesLinked?: number;
}

export class InvoiceSendError extends BillingError {}

/** Put an approval ticket back in front of its approver with the reason a send did not go out. */
export async function reopenSendApproval(ctx: PluginContext, companyId: string, issueId: string, error: string): Promise<void> {
  try {
    const issue = await ctx.issues.get(issueId, companyId);
    const userId = issue?.assigneeUserId ?? (await billingSettings(ctx, companyId)).reviewerUserId?.trim() ?? null;
    await ctx.issues.update(issueId, { status: "todo", assigneeAgentId: null, assigneeUserId: userId || null }, companyId);
    await ctx.issues.createComment(issueId, `The invoice was not sent: ${error}. This approval is open again; mark it **done** to try again or **cancelled** to refuse.`, companyId);
  } catch (e) {
    ctx.logger.info("Could not reopen the send approval", { issueId, reason: errorMessage(e) });
  }
}

/**
 * The send approval is done: freeze the invoice, attach the PDF (private R2)
 * and queue the email; without email (turned off, or no address) the PDF is
 * still stored and the invoice is marked sent. No stored PDF, no send. With `approvalIssueId`, a failure before the mail is
 * queued leaves the invoice unsent (number kept), puts `pending_action = 'send'`
 * back and reopens the ticket with the error; the error is thrown either way.
 * A delivery row for the next key means the mail is already in flight: the
 * queued UPDATE is retried once and nothing is reopened.
 */
export async function startInvoiceSend(ctx: PluginContext, invoiceId: string, createdBy: string | null, approvalIssueId?: string): Promise<SendOutcome> {
  const invoice = await getInvoice(ctx, invoiceId);
  if (!invoice) throw new BillingError("Invoice was not found");
  if (invoice.status !== "draft") throw new BillingError("Only a draft invoice can be sent");
  const { settings, resolver } = await loadBilling(ctx, invoice.company_id);
  const seq = Number(invoice.mail_seq ?? 0) + 1;
  const markQueued = (key: string) =>
    ctx.db.execute(
      `UPDATE ${table(ctx, "invoices")} SET delivery_key = $2, delivery_status = 'queued', delivery_error = NULL, mail_seq = $3, pending_action = NULL, updated_at = now() WHERE id = $1`,
      [invoice.id, key, seq],
    );
  let to: MailAddress[] = [];
  try {
    // The number is claimed here, after the person's "done", and before the snapshot and PDF so both carry it.
    await ensureInvoiceNumber(ctx, invoice, settings);
    const frozen = await freeze(ctx, invoice, settings);
    await ctx.db.execute(
      `UPDATE ${table(ctx, "invoices")} SET sender_snapshot = $2::jsonb, customer_snapshot = $3::jsonb, updated_at = now() WHERE id = $1`,
      [invoice.id, JSON.stringify(frozen.sender), JSON.stringify(frozen.customer)],
    );
    invoice.sender_snapshot = frozen.sender;
    invoice.customer_snapshot = frozen.customer;
    // The addresses shown on the approval ticket win; no frozen list (retry, older tickets) resolves them now.
    const frozenTo = parseAddresses(asArray(invoice.approval_recipients));
    to = emailEnabled(settings) ? (frozenTo.length ? frozenTo : await recipientsFor(ctx, invoice.company_id, invoice)) : [];
    if (!emailEnabled(settings) || to.length === 0) {
      // Marked sent without email still keeps the PDF as the record of what was issued.
      const sentAt = new Date().toISOString();
      await requirePdf(ctx, invoice.company_id, "invoice", invoice.id, await invoiceView(ctx, { ...invoice, status: "sent", sent_at: sentAt }, settings), settings, resolver);
      await markInvoiceSent(ctx, invoice.id, sentAt, "manual", settings);
      return { mode: "manual", attached: false, note: emailEnabled(settings) ? "No email address for this customer; marked sent without email." : "Email is off in Billing settings; marked sent." };
    }
    // Online payment: a link per enabled provider for what the invoice will owe (none while every provider is off, and EFT stays the default).
    await ensurePaymentLinks(ctx, invoice, settings, { createdBy, resolver });
    const view = await invoiceView(ctx, { ...invoice, status: "sent", sent_at: new Date().toISOString() }, settings);
    // No email goes out without its PDF.
    const pdf = await requirePdf(ctx, invoice.company_id, "invoice", invoice.id, view, settings, resolver);
    const content = invoiceEmail(view, { hasAttachment: true, signature: settings.email?.signature });
    const { key, sourcesLinked } = await queueDoc(ctx, invoice.company_id, "invoice", invoice.id, seq, to, content, pdf, settings, invoice, createdBy);
    await markQueued(key);
    // Fire-and-forget: save to Drive after the send is queued, never fail the send on Drive errors
    if (pdf.data) {
      void saveSentCopy(ctx, {
        companyId: invoice.company_id,
        kind: "invoice",
        number: invoiceNumberLabel(view.number),
        seq,
        bytes: pdf.data,
        customerKind: invoice.customer_kind,
        customerRef: invoice.customer_ref,
      });
    }
    return { mode: "queued", key, to, attached: true, sourcesLinked };
  } catch (error) {
    const message = errorMessage(error);
    const key = mailKey("invoice", invoice.id, seq);
    const inFlight = await getDelivery(ctx, key).catch(() => null);
    if (inFlight) {
      // queueMail inserted and enqueued before the failure: the mail is on its way, so only the invoice's record is retried.
      ctx.logger.info("Invoice send failed after the mail was queued; retrying the record", { invoiceId: invoice.id, key, reason: message });
      await markQueued(key);
      return { mode: "queued", key, to, attached: true };
    }
    if (approvalIssueId) {
      await ctx.db.execute(
        `UPDATE ${table(ctx, "invoices")} SET pending_action = 'send', delivery_status = 'failed', delivery_error = $2, updated_at = now() WHERE id = $1 AND approval_issue_id = $3 AND status = 'draft'`,
        [invoice.id, message, approvalIssueId],
      );
      await reopenSendApproval(ctx, invoice.company_id, approvalIssueId, message);
    }
    throw error;
  }
}

/** The PDF, then each distinct source file of a percentage line within the size budget; the rest as links in the body. */
async function queueDoc(
  ctx: PluginContext,
  companyId: string,
  kind: MailKind,
  docId: string,
  seq: number,
  to: MailAddress[],
  content: EmailContent,
  pdf: { url: string; filename: string; bytes: number; data?: Uint8Array } | null,
  settings: BillingSettings,
  doc: { customer_kind: string; customer_ref: string },
  createdBy: string | null,
): Promise<{ key: string; sourcesLinked: number }> {
  const attachments: Array<{ url: string; filename: string; mime: string; bytes: number }> = pdf ? [{ url: pdf.url, filename: pdf.filename, mime: "application/pdf", bytes: pdf.bytes }] : [];
  let body = content;
  let sourcesLinked = 0;
  if (kind === "invoice" || kind === "quote") {
    const lines = kind === "invoice" ? await linesFor(ctx, docId) : await quoteLinesFor(ctx, docId);
    const files = distinctSourceFiles(lines);
    if (files.length) {
      const { resolver } = await loadBilling(ctx, companyId);
      const r2 = await privateR2(resolver, settings).catch(() => null);
      const own = r2 ? files.filter((file) => { try { assertOwnKey(r2, companyId, file.key, "line_source"); return true; } catch { return false; } }) : [];
      if (r2 && own.length) {
        const { attach, link } = planSourceFiles(own, pdf?.bytes ?? 0);
        for (const file of attach) attachments.push({ url: presignGet(r2, file.key, MAIL_LINK_SECONDS, file.name), filename: file.name, mime: file.mime, bytes: file.bytes });
        if (link.length) {
          sourcesLinked = link.length;
          const links = link.map((file) => ({ name: file.name, url: presignGet(r2, file.key, MAIL_LINK_SECONDS, file.name) }));
          const heading = "Supporting source files too large to attach (links work for 7 days):";
          const block = `<p style="margin:14px 0 6px">${esc(heading)}</p>${links.map((l) => `<p style="margin:2px 0"><a href="${esc(l.url)}">${esc(l.name)}</a></p>`).join("")}`;
          // A replacer function, so `$&` or `$$` in a name or link is never read as a replacement pattern.
          const html = /<\/body>/i.test(content.html) ? content.html.replace(/<\/body>/i, () => `${block}</body>`) : `${content.html}${block}`;
          body = { ...content, text: `${content.text}\n\n${heading}\n${links.map((l) => `${l.name}: ${l.url}`).join("\n")}`, html };
        }
      }
    }
  }
  const key = await queueMail(ctx, companyId, {
    kind,
    docId,
    seq,
    to,
    cc: parseAddresses(settings.email?.cc ?? ""),
    bcc: parseAddresses(settings.email?.bcc ?? ""),
    from: settings.email?.from?.trim() || null,
    content: body,
    attachments,
    clientKind: doc.customer_kind,
    clientRef: doc.customer_ref,
    createdBy,
  });
  return { key, sourcesLinked };
}

export async function startQuoteSend(ctx: PluginContext, quoteId: string, createdBy: string | null): Promise<SendOutcome> {
  const quote = await getQuote(ctx, quoteId);
  if (!quote) throw new BillingError("Quote was not found");
  const { settings, resolver } = await loadBilling(ctx, quote.company_id);
  if (quote.status === "draft") {
    // A quote has no snapshot: the customer block it is sent with is the stored one, so merge the CRM details in before anything renders or reads it.
    quote.customer = await currentCustomer(ctx, quote);
    await ctx.db.execute(`UPDATE ${table(ctx, "quotes")} SET customer = $2::jsonb WHERE id = $1 AND status = 'draft'`, [quote.id, JSON.stringify(quote.customer)]);
  }
  const to = emailEnabled(settings) ? await recipientsFor(ctx, quote.company_id, quote) : [];
  if (!emailEnabled(settings) || to.length === 0) {
    const sentAt = quote.sent_at ?? new Date().toISOString();
    await requirePdf(ctx, quote.company_id, "quote", quote.id, await quoteView(ctx, { ...quote, status: "sent", sent_at: sentAt }, settings), settings, resolver);
    quote.status = quote.status === "draft" ? "sent" : quote.status;
    quote.sent_at = sentAt;
    quote.pending_action = null;
    await saveQuoteStatus(ctx, quote);
    await offerQuoteToPartner(ctx, quote);
    return { mode: "manual", attached: false, note: "Marked sent without email." };
  }
  const view = await quoteView(ctx, { ...quote, status: "sent" }, settings);
  // No email goes out without its PDF.
  const pdf = await requirePdf(ctx, quote.company_id, "quote", quote.id, view, settings, resolver);
  const seq = Number(quote.mail_seq ?? 0) + 1;
  const { key, sourcesLinked } = await queueDoc(ctx, quote.company_id, "quote", quote.id, seq, to, quoteEmail(view, { hasAttachment: true, signature: settings.email?.signature }), pdf, settings, quote, createdBy);
  await ctx.db.execute(
    `UPDATE ${table(ctx, "quotes")} SET delivery_key = $2, delivery_status = 'queued', delivery_error = NULL, mail_seq = $3, pending_action = NULL, updated_at = now() WHERE id = $1`,
    [quote.id, key, seq],
  );
  // Fire-and-forget: save to Drive after the send is queued, never fail the send on Drive errors
  if (pdf.data) {
    void saveSentCopy(ctx, {
      companyId: quote.company_id,
      kind: "quote",
      number: invoiceNumberLabel(view.number),
      seq,
      bytes: pdf.data,
      customerKind: quote.customer_kind,
      customerRef: quote.customer_ref,
    });
  }
  return { mode: "queued", key, to, attached: true, sourcesLinked };
}

/** A person marks a draft invoice sent without email (sent by hand or on WhatsApp). */
export async function markSentAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  requirePerson(context, "marking an invoice sent");
  const companyId = requiredCompany(context);
  const invoice = await requireOwnInvoice(ctx, companyId, requiredString(params, "invoiceId"));
  if (invoice.status !== "draft") throw new BillingError("Only a draft invoice can be marked sent");
  const { settings, resolver } = await loadBilling(ctx, companyId);
  await ensureInvoiceNumber(ctx, invoice, settings);
  const frozen = await freeze(ctx, invoice, settings);
  await ctx.db.execute(`UPDATE ${table(ctx, "invoices")} SET sender_snapshot = $2::jsonb, customer_snapshot = $3::jsonb WHERE id = $1`, [invoice.id, JSON.stringify(frozen.sender), JSON.stringify(frozen.customer)]);
  invoice.sender_snapshot = frozen.sender;
  invoice.customer_snapshot = frozen.customer;
  // The PDF is stored before the invoice is marked sent; no stored PDF, no mark (it stays a draft with its number).
  const sentAt = new Date().toISOString();
  await requirePdf(ctx, companyId, "invoice", invoice.id, await invoiceView(ctx, { ...invoice, status: "sent", sent_at: sentAt }, settings), settings, resolver);
  const fresh = await markInvoiceSent(ctx, invoice.id, sentAt, "manual", settings);
  return publicInvoice(fresh!);
}

/** Send again after a failure (new outbox key) or re-send a sent document. */
export async function retrySend(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const createdBy = requirePerson(context, "sending");
  const companyId = requiredCompany(context);
  const kind = requiredString(params, "kind");
  if (kind === "invoice") {
    const invoice = await requireOwnInvoice(ctx, companyId, requiredString(params, "id"));
    if (invoice.delivery_status === "queued") throw new BillingError("This invoice is already being sent");
    if (invoice.status === "draft") return startInvoiceSend(ctx, invoice.id, createdBy);
    if (invoice.status === "cancelled") throw new BillingError("This invoice is cancelled");
    const { settings, resolver } = await loadBilling(ctx, companyId);
    const to = "sendTo" in params ? parseAddresses(params.sendTo) : await recipientsFor(ctx, companyId, invoice);
    if (to.length === 0) throw new BillingError("Add an email address for this customer first");
    await ensurePaymentLinks(ctx, invoice, settings, { createdBy, resolver });
    const view = await invoiceView(ctx, invoice, settings);
    // No email goes out without its PDF.
    const pdf = await requirePdf(ctx, companyId, "invoice", invoice.id, view, settings, resolver);
    const seq = Number(invoice.mail_seq ?? 0) + 1;
    const { key, sourcesLinked } = await queueDoc(ctx, companyId, "invoice", invoice.id, seq, to, invoiceEmail(view, { hasAttachment: true, signature: settings.email?.signature }), pdf, settings, invoice, createdBy);
    await ctx.db.execute(`UPDATE ${table(ctx, "invoices")} SET delivery_key = $2, delivery_status = 'queued', delivery_error = NULL, mail_seq = $3 WHERE id = $1`, [invoice.id, key, seq]);
    // Fire-and-forget: save to Drive after the send is queued, never fail the send on Drive errors
    if (pdf.data) {
      void saveSentCopy(ctx, {
        companyId: invoice.company_id,
        kind: "invoice",
        number: invoiceNumberLabel(view.number),
        seq,
        bytes: pdf.data,
        customerKind: invoice.customer_kind,
        customerRef: invoice.customer_ref,
      });
    }
    return { mode: "queued", key, to, attached: true, sourcesLinked };
  }
  if (kind === "quote") {
    const quote = await requireQuote(ctx, companyId, requiredString(params, "id"));
    if (quote.delivery_status === "queued") throw new BillingError("This quote is already being sent");
    return startQuoteSend(ctx, quote.id, createdBy);
  }
  throw new BillingError("kind must be invoice or quote");
}

// ── Void ───────────────────────────────────────────────────────────────────

export async function cancelInvoice(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  requirePerson(context, "cancelling an invoice");
  const companyId = requiredCompany(context);
  const invoice = await requireOwnInvoice(ctx, companyId, requiredString(params, "invoiceId"));
  if (invoice.status === "cancelled") return publicInvoice(invoice);
  const balance = await invoiceBalance(ctx, invoice.id);
  if (balance && (balance.state.paidMinor > 0 || balance.state.creditedMinor > 0)) {
    throw new BillingError("This invoice has payments or credit. Issue a credit note instead of cancelling it.");
  }
  if (invoice.delivery_status === "queued") throw new BillingError("This invoice is being sent. Wait for the email result first.");
  const reason = optionalString(params, "reason") ?? null;
  const wasIssued = invoice.status !== "draft";
  await ctx.db.execute(
    `UPDATE ${table(ctx, "invoices")} SET status = 'cancelled', cancelled_at = now(), void_reason = $2, pending_action = NULL, updated_at = now() WHERE id = $1`,
    [invoice.id, reason],
  );
  await retireInvoiceLinks(ctx, invoice.id);
  if (wasIssued) {
    const { settings } = await loadBilling(ctx, companyId);
    await postInvoiceVoid(ctx, invoice, settings);
    await emitInvoiceItem(ctx, invoice.id);
    // The bill it became in a linked partner workspace is cancelled while nothing is paid on it.
    await withdrawPartnerBills(ctx, invoice, reason).catch((error: unknown) =>
      ctx.logger.info("Partner bill not withdrawn", { invoiceId: invoice.id, reason: errorMessage(error) }),
    );
  }
  return publicInvoice((await getInvoice(ctx, invoice.id))!);
}

// ── PDF download ───────────────────────────────────────────────────────────

/** Live PDF (base64) for preview/download; plus a link to the copy that was emailed, when stored. */
export async function documentPdf(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const kind = requiredString(params, "kind") as DocKind;
  const id = requiredString(params, "id");
  const { settings, resolver } = await loadBilling(ctx, companyId);
  let view: DocView;
  let storedKey: string | null = null;
  if (kind === "invoice") {
    const invoice = await requireInvoice(ctx, companyId, id);
    view = await invoiceView(ctx, invoice, settings);
    storedKey = invoice.pdf_key ?? null;
  } else if (kind === "quote") {
    const quote = await requireQuote(ctx, companyId, id);
    view = await quoteView(ctx, quote, settings);
    storedKey = quote.pdf_key ?? null;
  } else {
    throw new BillingError("kind must be invoice or quote (credit notes use credit-note-pdf)");
  }
  const bytes = await renderDocument(view);
  const filename = docFileName(view);
  let sentCopyUrl: string | null = null;
  if (storedKey) {
    const r2 = await privateR2(resolver, settings).catch(() => null);
    if (r2) sentCopyUrl = presignGet(r2, storedKey, 900, filename);
  }
  return { filename, mime: "application/pdf", base64: Buffer.from(bytes).toString("base64"), sentCopyUrl };
}

/** Agent tool `invoice-pdf`: the same PDF as `document-pdf`, with its sha256 and size, for the Drive filing script. Never a draft. */
export async function invoicePdf(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const id = requiredString(params, "invoiceId");
  const invoice = await requireInvoice(ctx, companyId, id);
  if (invoice.status === "draft") throw new BillingError("This invoice is still a draft. Only sent or paid invoices have a PDF to file.");
  const { filename, mime, base64 } = await documentPdf(ctx, context, { kind: "invoice", id });
  const bytes = Buffer.from(base64, "base64");
  return { filename, mime, base64, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
}

// ── Recurring ──────────────────────────────────────────────────────────────

/**
 * A new draft copied from a template invoice, keeping every field: sender,
 * customer, currency, VAT rate and codes, VAT-inclusive pricing, notes,
 * recipients, lines with descriptions and codes, and the due-date offset.
 */
export function copyInvoiceFields(template: InvoiceRow, overrides: Partial<InvoiceRow> & Pick<InvoiceRow, "id" | "number">, now = new Date()): InvoiceRow {
  const created = Date.parse(String(iso(template.sent_at) ?? iso(template.created_at) ?? ""));
  const due = Date.parse(String(iso(template.due_at) ?? ""));
  const offset = Number.isFinite(created) && Number.isFinite(due) && due > created ? due - created : null;
  return {
    company_id: template.company_id,
    status: "draft",
    currency: template.currency,
    customer_kind: template.customer_kind,
    customer_ref: template.customer_ref,
    sender: asObject(template.sender),
    customer: asObject(template.customer),
    sender_snapshot: null,
    customer_snapshot: null,
    total_minor: Number(template.total_minor),
    tax_rate: Number(template.tax_rate ?? 0),
    due_at: offset != null ? new Date(now.getTime() + offset).toISOString() : null,
    approval_issue_id: null,
    pending_action: null,
    sent_at: null,
    default_tax_code: template.default_tax_code ?? null,
    prices_include_vat: Boolean(template.prices_include_vat),
    notes: template.notes ?? null,
    subtotal_minor: Number(template.subtotal_minor ?? 0),
    vat_minor: Number(template.vat_minor ?? 0),
    send_to: asArray(template.send_to),
    ...overrides,
  };
}

export async function copyLines(ctx: PluginContext, fromInvoiceId: string, toInvoiceId: string, companyId: string): Promise<void> {
  for (const line of await linesFor(ctx, fromInvoiceId)) {
    await insertLine(ctx, {
      companyId,
      invoiceId: toInvoiceId,
      description: line.description,
      quantity: Number(line.quantity),
      unitAmountMinor: Number(line.unit_amount_minor),
      taxCode: line.tax_code ?? null,
      ...lineExtrasOf(line),
    });
  }
}

/**
 * Advance from the scheduled date, not from "now", so a late run does not
 * drift the schedule; a run that is several periods behind catches up one
 * period per run.
 */
export function advanceSchedule(scheduled: Date, frequency: RecurringFrequency): Date {
  return nextRunDate(scheduled, frequency);
}

export function describePeriod(start: Date, period: string): string {
  const end = nextRunDate(start, (period === "quarterly" || period === "yearly" ? period : "monthly") as RecurringFrequency);
  end.setUTCDate(end.getUTCDate() - 1);
  return `${start.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)}`;
}

export { actorLabel, isOpenStatus };

/** The printable HTML of an invoice (the `invoice-html` tool, and the copy a filing issue carries). */
export async function invoiceHtmlOf(ctx: PluginContext, invoice: InvoiceRow, settings: BillingSettings): Promise<string> {
  return invoiceHtmlFrom(invoice, await invoiceView(ctx, invoice, settings));
}

export function invoiceHtmlFrom(invoice: InvoiceRow, view: DocView): string {
  return buildInvoiceHtml({
    kind: "Invoice",
    number: invoiceNumberLabel(invoice.number),
    status: invoice.status,
    currency: invoice.currency,
    sender: view.sender,
    customer: view.customer,
    lines: view.lines.map((line) => ({ description: line.description, quantity: line.quantity, unitAmountMinor: line.unitAmountMinor, ...percentageFieldsOf(line) })),
    taxRate: view.legacy ? Number(invoice.tax_rate ?? 0) : 0,
    totals: view.legacy ? undefined : { subtotalMinor: view.subtotalMinor, vatMinor: view.vatMinor, totalMinor: view.totalMinor },
    payment: view.payment ?? null,
    notes: view.notes ?? null,
    issuedAt: invoice.sent_at == null ? null : String(iso(invoice.sent_at)),
    dueAt: iso(invoice.due_at),
  });
}

/**
 * Invoice and quote line input: fixed lines (quantity × unit) and percentage lines (profit share, commission:
 * a rate of a base figure, PAR-19490), plus the supporting source a line may carry (a private file, an https link,
 * a reference). A percentage line stores its computed amount in `unit_amount_minor` with quantity 1, so totals,
 * VAT, the ledger and payment links read it like any other line.
 *
 * Edit rules (plan Q12): a line's kind is fixed at creation; on an update an omitted field is kept, `null` clears
 * it and a value replaces it. File details travel with the file key; a percentage line always keeps one source.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { loadBilling, privateR2 } from "./config.js";
import { table, type BaseKind, type LineExtras, type LineKind, type LineRow } from "./db.js";
import { BillingError } from "./domain.js";
import { computePercentageMinor, formatRatePercent, percentToBp } from "./money.js";
import { assertOwnKey, LINE_SOURCE_MAX_BYTES, LINE_SOURCE_MIME, presignGet, VIEW_LINK_SECONDS } from "./storage.js";
import { integer } from "./util.js";

export const BASE_KINDS: readonly BaseKind[] = ["gross_profit", "attributed_revenue"];
export const LINE_KINDS: readonly LineKind[] = ["fixed", "percentage"];
export const BASE_LABELS: Record<BaseKind, string> = { gross_profit: "Gross profit", attributed_revenue: "Attributed revenue" };

const PERCENT_FIELDS = ["ratePercent", "baseKind", "baseAmountMinor"] as const;
const FILE_DETAILS = ["sourceFileName", "sourceFileMime", "sourceFileBytes"] as const;
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface LineInput {
  quantity: number;
  unitAmountMinor: number;
  extras: LineExtras;
}

const given = (params: Record<string, unknown>, key: string) => params[key] !== undefined && params[key] !== null && params[key] !== "";
/** `undefined`: omitted (keep); `null`: clear; else the value. */
function change(params: Record<string, unknown>, key: string): unknown {
  if (!(key in params) || params[key] === undefined) return undefined;
  return params[key] === null || params[key] === "" ? null : params[key];
}

function text(value: unknown, key: string, max: number): string {
  if (typeof value !== "string") throw new BillingError(`${key} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) throw new BillingError(`${key} is empty`);
  if (trimmed.length > max) throw new BillingError(`${key} is at most ${max} characters`);
  if (CONTROL.test(trimmed)) throw new BillingError(`${key} has characters that are not allowed`);
  return trimmed;
}

/** Only an https link: never http, javascript:, data: or anything with spaces or control characters. */
export function sourceUrlOf(value: unknown): string {
  const raw = text(value, "sourceUrl", 2000);
  if (/\s/.test(raw)) throw new BillingError("sourceUrl must be an https:// link");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BillingError("sourceUrl must be an https:// link");
  }
  if (url.protocol !== "https:" || !url.hostname) throw new BillingError("sourceUrl must be an https:// link");
  return raw;
}

function baseKindOf(value: unknown): BaseKind {
  if (!BASE_KINDS.includes(value as BaseKind)) throw new BillingError(`baseKind is one of ${BASE_KINDS.join(", ")}`);
  return value as BaseKind;
}

function baseAmountOf(value: unknown): number {
  const amount = integer(value, "baseAmountMinor");
  if (amount < 0 || !Number.isSafeInteger(amount)) throw new BillingError("baseAmountMinor must be a non-negative integer in minor units");
  return amount;
}

function lineKindOf(value: unknown): LineKind {
  if (value == null || value === "") return "fixed";
  if (!LINE_KINDS.includes(value as LineKind)) throw new BillingError(`lineKind is one of ${LINE_KINDS.join(", ")}`);
  return value as LineKind;
}

async function assertSourceKey(ctx: PluginContext, companyId: string, key: string): Promise<void> {
  const { settings, resolver } = await loadBilling(ctx, companyId);
  const r2 = await privateR2(resolver, settings);
  if (!r2) throw new BillingError("Source files need the private R2 bucket. Fill in the R2 section of the Billing settings.");
  assertOwnKey(r2, companyId, key, "line_source");
}

type Sources = Pick<LineExtras, "sourceLabel" | "sourceUrl" | "sourceRef" | "sourceFileKey" | "sourceFileName" | "sourceFileMime" | "sourceFileBytes">;

/** The sources after this call: `current` with the params applied (omitted keep, null clear, value replace). */
async function sourcesOf(ctx: PluginContext, companyId: string, params: Record<string, unknown>, current: Sources): Promise<Sources> {
  const next: Sources = { ...current };
  const label = change(params, "sourceLabel");
  if (label !== undefined) next.sourceLabel = label === null ? null : text(label, "sourceLabel", 200);
  const url = change(params, "sourceUrl");
  if (url !== undefined) next.sourceUrl = url === null ? null : sourceUrlOf(url);
  const ref = change(params, "sourceRef");
  if (ref !== undefined) next.sourceRef = ref === null ? null : text(ref, "sourceRef", 200);

  const key = change(params, "sourceFileKey");
  if (key === undefined) {
    // File details belong to one file: they only change together with its key.
    if (FILE_DETAILS.some((name) => given(params, name))) throw new BillingError("Send sourceFileKey with the file's name, type and size");
    return next;
  }
  if (key === null) {
    if (FILE_DETAILS.some((name) => given(params, name))) throw new BillingError("File details need a sourceFileKey");
    return { ...next, sourceFileKey: null, sourceFileName: null, sourceFileMime: null, sourceFileBytes: null };
  }
  const fileKey = text(key, "sourceFileKey", 512);
  await assertSourceKey(ctx, companyId, fileKey);
  const mime = given(params, "sourceFileMime") ? String(params.sourceFileMime) : null;
  if (mime !== null && !LINE_SOURCE_MIME[mime]) throw new BillingError("sourceFileMime is a PDF, image, CSV or XLSX type");
  const bytes = given(params, "sourceFileBytes") ? integer(params.sourceFileBytes, "sourceFileBytes") : null;
  if (bytes !== null && (bytes <= 0 || bytes > LINE_SOURCE_MAX_BYTES)) throw new BillingError("Source files are limited to 10 MB");
  return {
    ...next,
    sourceFileKey: fileKey,
    sourceFileName: given(params, "sourceFileName") ? text(params.sourceFileName, "sourceFileName", 200) : null,
    sourceFileMime: mime,
    sourceFileBytes: bytes,
  };
}

const hasSource = (s: Sources) => Boolean(s.sourceFileKey || s.sourceUrl || s.sourceRef);
const NO_SOURCE = "A percentage line needs a source: a file, an https:// link or a reference (sourceFileKey, sourceUrl or sourceRef)";
const EMPTY_SOURCES: Sources = { sourceLabel: null, sourceUrl: null, sourceRef: null, sourceFileKey: null, sourceFileName: null, sourceFileMime: null, sourceFileBytes: null };

function fixedAmounts(params: Record<string, unknown>, current?: { quantity: number; unit: number }): { quantity: number; unit: number } {
  const quantity = current && params.quantity == null ? current.quantity : integer(params.quantity, "quantity");
  const unit = current && params.unitAmountMinor == null ? current.unit : integer(params.unitAmountMinor, "unitAmountMinor");
  if (quantity < 1) throw new BillingError("Quantity must be a positive integer");
  if (unit < 0) throw new BillingError("Unit amount must be a non-negative integer in minor units");
  return { quantity, unit };
}

function assertNoPercentFields(params: Record<string, unknown>): void {
  if (PERCENT_FIELDS.some((name) => given(params, name))) throw new BillingError("ratePercent, baseKind and baseAmountMinor are for percentage lines (lineKind: percentage)");
}

function assertPercentQuantity(params: Record<string, unknown>): void {
  if (given(params, "unitAmountMinor")) throw new BillingError("A percentage line's amount is computed: send ratePercent and baseAmountMinor, not unitAmountMinor");
  if (given(params, "quantity") && Number(params.quantity) !== 1) throw new BillingError("A percentage line has quantity 1");
}

/** A new line from add-line / add-quote-line params. */
export async function newLineInput(ctx: PluginContext, companyId: string, params: Record<string, unknown>): Promise<LineInput> {
  const lineKind = lineKindOf(params.lineKind);
  const sources = await sourcesOf(ctx, companyId, params, EMPTY_SOURCES);
  if (lineKind === "fixed") {
    assertNoPercentFields(params);
    const { quantity, unit } = fixedAmounts(params);
    return { quantity, unitAmountMinor: unit, extras: { lineKind, ...sources } };
  }
  assertPercentQuantity(params);
  for (const name of PERCENT_FIELDS) if (!given(params, name)) throw new BillingError(`${name} is required on a percentage line`);
  const rateBp = percentToBp(params.ratePercent);
  const baseKind = baseKindOf(params.baseKind);
  const baseAmountMinor = baseAmountOf(params.baseAmountMinor);
  if (!hasSource(sources)) throw new BillingError(NO_SOURCE);
  return { quantity: 1, unitAmountMinor: computePercentageMinor(baseAmountMinor, rateBp), extras: { lineKind, rateBp, baseKind, baseAmountMinor, ...sources } };
}

/** An existing line after update-line / update-quote-line params. The kind never changes. */
export async function changedLineInput(ctx: PluginContext, companyId: string, line: LineRow, params: Record<string, unknown>): Promise<LineInput> {
  const lineKind: LineKind = line.line_kind === "percentage" ? "percentage" : "fixed";
  if (given(params, "lineKind") && params.lineKind !== lineKind) throw new BillingError("A line's type cannot change. Remove the line and add it again.");
  const current: Sources = {
    sourceLabel: line.source_label ?? null,
    sourceUrl: line.source_url ?? null,
    sourceRef: line.source_ref ?? null,
    sourceFileKey: line.source_file_key ?? null,
    sourceFileName: line.source_file_name ?? null,
    sourceFileMime: line.source_file_mime ?? null,
    sourceFileBytes: line.source_file_bytes ?? null,
  };
  const sources = await sourcesOf(ctx, companyId, params, current);
  if (lineKind === "fixed") {
    assertNoPercentFields(params);
    const { quantity, unit } = fixedAmounts(params, { quantity: Number(line.quantity), unit: Number(line.unit_amount_minor) });
    return { quantity, unitAmountMinor: unit, extras: { lineKind, ...sources } };
  }
  assertPercentQuantity(params);
  const rateBp = given(params, "ratePercent") ? percentToBp(params.ratePercent) : Number(line.rate_bp);
  const baseKind = given(params, "baseKind") ? baseKindOf(params.baseKind) : (line.base_kind as BaseKind);
  const baseAmountMinor = given(params, "baseAmountMinor") ? baseAmountOf(params.baseAmountMinor) : Number(line.base_amount_minor);
  if (!hasSource(sources)) throw new BillingError(NO_SOURCE);
  return { quantity: 1, unitAmountMinor: computePercentageMinor(baseAmountMinor, rateBp), extras: { lineKind, rateBp, baseKind, baseAmountMinor, ...sources } };
}

/** SET clause and values for the extras of an update (parameters from `$first`). */
export function extrasSet(extras: LineExtras, first: number): { sql: string; values: unknown[] } {
  const pairs: Array<[string, unknown]> = [
    ["rate_bp", extras.rateBp ?? null],
    ["base_kind", extras.baseKind ?? null],
    ["base_amount_minor", extras.baseAmountMinor ?? null],
    ["source_label", extras.sourceLabel ?? null],
    ["source_url", extras.sourceUrl ?? null],
    ["source_ref", extras.sourceRef ?? null],
    ["source_file_key", extras.sourceFileKey ?? null],
    ["source_file_name", extras.sourceFileName ?? null],
    ["source_file_mime", extras.sourceFileMime ?? null],
    ["source_file_bytes", extras.sourceFileBytes ?? null],
  ];
  return { sql: pairs.map(([column], i) => `${column} = $${first + i}`).join(", "), values: pairs.map(([, value]) => value) };
}

/** The percentage and source fields of a line on invoice and quote detail. The R2 key itself never leaves. */
export function lineExtrasOut(line: LineRow) {
  const percentage = line.line_kind === "percentage";
  return {
    lineKind: percentage ? ("percentage" as const) : ("fixed" as const),
    percentRateBp: percentage ? Number(line.rate_bp) : null,
    ratePercentLabel: percentage ? formatRatePercent(Number(line.rate_bp)) : null,
    baseKind: percentage ? (line.base_kind ?? null) : null,
    baseAmountMinor: percentage && line.base_amount_minor != null ? Number(line.base_amount_minor) : null,
    sourceLabel: line.source_label ?? null,
    sourceUrl: line.source_url ?? null,
    sourceRef: line.source_ref ?? null,
    hasSourceFile: Boolean(line.source_file_key),
    sourceFileName: line.source_file_name ?? null,
    sourceFileMime: line.source_file_mime ?? null,
    sourceFileBytes: line.source_file_bytes ?? null,
  };
}

/**
 * A short-lived link to a line's source file. The line is loaded bound to its document and company, so a line id
 * from another document is "not found"; the caller has already checked the document is this company's own.
 */
export async function lineSourceFileUrl(ctx: PluginContext, companyId: string, kind: "invoice" | "quote", documentId: string, lineId: string) {
  const lineTable = kind === "invoice" ? "invoice_lines" : "quote_lines";
  const column = kind === "invoice" ? "invoice_id" : "quote_id";
  const rows = await ctx.db.query<{ source_file_key: string | null; source_file_name: string | null }>(
    `SELECT source_file_key, source_file_name FROM ${table(ctx, lineTable)} WHERE id = $1 AND ${column} = $2 AND company_id = $3`,
    [lineId, documentId, companyId],
  );
  const row = rows[0];
  if (!row) throw new BillingError("Line was not found");
  if (!row.source_file_key) throw new BillingError("This line has no source file");
  const { settings, resolver } = await loadBilling(ctx, companyId);
  const r2 = await privateR2(resolver, settings);
  if (!r2) throw new BillingError("The private R2 bucket is not configured");
  assertOwnKey(r2, companyId, row.source_file_key, "line_source");
  return { url: presignGet(r2, row.source_file_key, VIEW_LINK_SECONDS, row.source_file_name ?? undefined), fileName: row.source_file_name, expiresInSeconds: VIEW_LINK_SECONDS };
}

import type { CSSProperties, Dispatch, SetStateAction } from "react";
import { Field, Input, Select, errorText, tokens } from "@partnersinbiz/pib-plugin-ui";
import { FilePicker, Muted, SmallButton, minorToInput, money, openUrl, toMinor, tryMinor, useBilling } from "./parts.js";
import type { Call } from "./parts.js";
import { previewPercentageMinor, rateLabel, tryRateBp } from "./amount.js";
import type { Line } from "./types.js";

export type BaseKind = "gross_profit" | "attributed_revenue";
export const BASE_LABEL: Record<BaseKind, string> = { gross_profit: "Gross profit", attributed_revenue: "Attributed revenue" };
const SOURCE_ACCEPT = "application/pdf,image/*,text/csv,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,.xlsx";
const SOURCE_MAX_BYTES = 10 * 1024 * 1024;

export interface SourceFile { key: string; fileName: string; mime: string; bytes: number }
/** keep = leave the stored file alone, clear = remove it from the line, replace = `file` is the new one. */
export type FileMode = "keep" | "clear" | "replace";

/** The percentage half of the add / edit form. `lineKind` is chosen when a line is added and never changes after. */
export interface PercentDraft {
  baseKind: BaseKind;
  base: string;
  rate: string;
  sourceLabel: string;
  sourceUrl: string;
  sourceRef: string;
  file: SourceFile | null;
  fileMode: FileMode;
}

export const EMPTY_PERCENT: PercentDraft = { baseKind: "gross_profit", base: "", rate: "", sourceLabel: "", sourceUrl: "", sourceRef: "", file: null, fileMode: "replace" };

export function percentDraftOf(line: Line): PercentDraft {
  return {
    baseKind: line.baseKind ?? "gross_profit",
    base: minorToInput(line.baseAmountMinor ?? 0),
    rate: line.percentRateBp ? rateLabel(line.percentRateBp).replace("%", "") : "",
    sourceLabel: line.sourceLabel ?? "",
    sourceUrl: line.sourceUrl ?? "",
    sourceRef: line.sourceRef ?? "",
    file: null,
    fileMode: "keep",
  };
}

const label = (value: string) => value.trim() || null;

/** Does the line still have a file, link or reference once this draft is applied? */
function hasSource(d: PercentDraft, stored: boolean): boolean {
  const file = d.fileMode === "replace" ? d.file !== null : d.fileMode === "keep" ? stored : false;
  return file || d.sourceUrl.trim() !== "" || d.sourceRef.trim() !== "";
}

/** A message for the first thing wrong with the draft, or null. Mirrors the server's checks so the person sees them before the call. */
export function percentProblem(d: PercentDraft, stored = false): string | null {
  if (tryMinor(d.base) == null || (tryMinor(d.base) ?? 0) < 0) return "Enter the base amount";
  if (tryRateBp(d.rate) == null) return "Enter a rate above 0 and up to 100, with at most 2 decimals";
  const url = d.sourceUrl.trim();
  if (url && (!/^https:\/\//i.test(url) || url.length > 2000)) return "The source link must start with https://";
  if (!hasSource(d, stored)) return "Add a source: upload a file, or give a link or a reference";
  return null;
}

/** add-line / add-quote-line params for a percentage line (no quantity, no unit amount). */
export function percentAddParams(d: PercentDraft): Record<string, unknown> {
  return { lineKind: "percentage", ...percentFields(d), ...(d.file ? fileParams(d.file) : {}), ...optionalText(d) };
}

/** update-line / update-quote-line params: omitted keeps, null clears (plan Q12). */
export function percentEditParams(d: PercentDraft): Record<string, unknown> {
  const file = d.fileMode === "replace" && d.file ? fileParams(d.file) : d.fileMode === "clear" ? { sourceFileKey: null } : {};
  return {
    ...percentFields(d),
    sourceLabel: label(d.sourceLabel),
    sourceUrl: label(d.sourceUrl),
    sourceRef: label(d.sourceRef),
    ...file,
  };
}

function percentFields(d: PercentDraft) {
  return { ratePercent: (tryRateBp(d.rate) ?? 0) / 100, baseKind: d.baseKind, baseAmountMinor: toMinor(d.base) };
}
function fileParams(f: SourceFile) {
  return { sourceFileKey: f.key, sourceFileName: f.fileName, sourceFileMime: f.mime, sourceFileBytes: f.bytes };
}
function optionalText(d: PercentDraft) {
  return { ...(label(d.sourceLabel) ? { sourceLabel: label(d.sourceLabel) } : {}), ...(label(d.sourceUrl) ? { sourceUrl: label(d.sourceUrl) } : {}), ...(label(d.sourceRef) ? { sourceRef: label(d.sourceRef) } : {}) };
}

/** Presigned PUT of a source file: invoices through upload-url (purpose line_source), quotes through their own action. */
export async function uploadSource(call: Call, kind: "invoice" | "quote", documentId: string, file: File): Promise<SourceFile> {
  if (file.size > SOURCE_MAX_BYTES) throw new Error("Source files are limited to 10 MB");
  const lower = file.name.toLowerCase();
  const mime = file.type || (lower.endsWith(".pdf") ? "application/pdf" : lower.endsWith(".csv") ? "text/csv" : lower.endsWith(".xlsx") ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "");
  const base = { fileName: file.name, mime, bytes: file.size };
  const presign = kind === "invoice"
    ? await call<{ uploadUrl: string; key: string; headers: Record<string, string> }>("billing.upload-url", { purpose: "line_source", ...base })
    : await call<{ uploadUrl: string; key: string; headers: Record<string, string> }>("billing.quote-line-source-upload-url", { quoteId: documentId, ...base });
  const res = await fetch(presign.uploadUrl, { method: "PUT", headers: presign.headers, body: file });
  if (!res.ok) throw new Error(`Upload failed (HTTP ${res.status}). Check the bucket's CORS settings.`);
  return { key: presign.key, fileName: file.name, mime, bytes: file.size };
}

const wrap: CSSProperties = { overflowWrap: "anywhere", minWidth: 0 };
const fieldGrid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 6, alignItems: "end" };

/** Fixed / Percentage switch, shown in the add form only. */
export function KindToggle({ value, onChange }: { value: "fixed" | "percentage"; onChange: (kind: "fixed" | "percentage") => void }) {
  return (
    <div role="group" aria-label="Line type" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
      <SmallButton variant={value === "fixed" ? "primary" : "secondary"} aria-pressed={value === "fixed"} onClick={() => onChange("fixed")}>Fixed price</SmallButton>
      <SmallButton variant={value === "percentage" ? "primary" : "secondary"} aria-pressed={value === "percentage"} onClick={() => onChange("percentage")}>Percentage (profit share)</SmallButton>
    </div>
  );
}

/** Base type, base amount, rate, live computed amount, and the supporting source. */
export function PercentageFields({ draft, onChange, cur, kind, documentId, storedFile, storedFileName, disabled }: {
  draft: PercentDraft;
  onChange: Dispatch<SetStateAction<PercentDraft>>;
  cur: string;
  kind: "invoice" | "quote";
  documentId: string;
  storedFile?: boolean;
  storedFileName?: string | null;
  disabled?: boolean;
}) {
  const { call, snapshot, say } = useBilling();
  const baseMinor = tryMinor(draft.base);
  const bp = tryRateBp(draft.rate);
  const computed = baseMinor != null && baseMinor >= 0 && bp != null ? previewPercentageMinor(baseMinor, bp) : null;
  const r2 = Boolean(snapshot.features?.r2);
  const showStored = storedFile && draft.fileMode === "keep";
  return (
    <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
      <div style={fieldGrid}>
        <Field label="Base figure">
          <Select value={draft.baseKind} onChange={(e) => onChange({ ...draft, baseKind: e.target.value as BaseKind })}>
            <option value="gross_profit">{BASE_LABEL.gross_profit}</option>
            <option value="attributed_revenue">{BASE_LABEL.attributed_revenue}</option>
          </Select>
        </Field>
        <Field label={`Base amount (${cur})`}><Input value={draft.base} inputMode="decimal" onChange={(e) => onChange({ ...draft, base: e.target.value })} placeholder="0.00" /></Field>
        <Field label="Rate (%)"><Input value={draft.rate} inputMode="decimal" onChange={(e) => onChange({ ...draft, rate: e.target.value })} placeholder="15" /></Field>
      </div>
      <div aria-live="polite" style={{ fontSize: 13, color: tokens.muted, ...wrap }}>
        {computed != null && bp != null
          ? <>Line amount: <strong style={{ color: tokens.fg, fontVariantNumeric: "tabular-nums" }}>{money(computed, cur)}</strong> ({rateLabel(bp)} of {money(baseMinor ?? 0, cur)}). VAT follows the line's VAT code.</>
          : "Enter the base amount and the rate to see the line amount."}
      </div>
      <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
        <span style={{ fontSize: 12, fontWeight: 600 }}>Supporting source (at least one)</span>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
          {r2 ? (
            <FilePicker label={draft.file || showStored ? "Replace file" : "Upload file"} accept={SOURCE_ACCEPT} disabled={disabled} onFile={(file) => {
              uploadSource(call, kind, documentId, file).then((f) => onChange((prev) => ({ ...prev, file: f, fileMode: "replace" }))).catch((error: unknown) => say(errorText(error)));
            }} />
          ) : <Muted>Set up the private R2 bucket in Billing settings to upload a file; a link or reference works without it.</Muted>}
          {draft.fileMode === "replace" && draft.file ? <span style={{ fontSize: 12, ...wrap }}>{draft.file.fileName}</span> : null}
          {showStored ? <span style={{ fontSize: 12, ...wrap }}>Current file: {storedFileName ?? "attached"}</span> : null}
          {showStored ? <SmallButton onClick={() => onChange({ ...draft, fileMode: "clear" })}>Remove file</SmallButton> : null}
          {draft.fileMode === "clear" ? <><span style={{ fontSize: 12, color: tokens.muted }}>File will be removed</span><SmallButton onClick={() => onChange({ ...draft, fileMode: "keep" })}>Keep it</SmallButton></> : null}
          {draft.fileMode === "replace" && draft.file && storedFile ? <SmallButton onClick={() => onChange({ ...draft, file: null, fileMode: "keep" })}>Cancel replace</SmallButton> : null}
          {draft.fileMode === "replace" && draft.file && !storedFile ? <SmallButton onClick={() => onChange({ ...draft, file: null })}>Remove file</SmallButton> : null}
        </div>
        <div style={fieldGrid}>
          <Field label="Source label"><Input value={draft.sourceLabel} onChange={(e) => onChange({ ...draft, sourceLabel: e.target.value })} placeholder="Nov 2026 P&L" /></Field>
          <Field label="Source link (https://)"><Input value={draft.sourceUrl} onChange={(e) => onChange({ ...draft, sourceUrl: e.target.value })} placeholder="https://" /></Field>
          <Field label="Source reference"><Input value={draft.sourceRef} onChange={(e) => onChange({ ...draft, sourceRef: e.target.value })} placeholder="PAR-19345" /></Field>
        </div>
      </div>
    </div>
  );
}

/** The grey sub-line of a rendered line: the fixed breakdown, or rate × base for a percentage line. */
export function lineBreakdown(l: Line, cur: string, tax: string): string {
  if (l.lineKind === "percentage" && l.percentRateBp && l.baseKind) {
    return `${rateLabel(l.percentRateBp)} of ${BASE_LABEL[l.baseKind]} (${money(l.baseAmountMinor ?? 0, cur)}) · ${tax}`;
  }
  return `${l.quantity} × ${money(l.unitAmountMinor, cur)} · ${tax}`;
}

/** Sources of a rendered percentage line: label, reference, a safe external link, and a "View source" button for the file. */
export function LineSource({ line, onView }: { line: Line; onView?: () => Promise<void> }) {
  const { say } = useBilling();
  if (line.lineKind !== "percentage") return null;
  const safe = line.sourceUrl && /^https:\/\//i.test(line.sourceUrl) ? line.sourceUrl : null;
  const name = line.sourceLabel || line.sourceFileName || line.sourceRef || (safe ? "Source link" : "Source");
  return (
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", fontSize: 12, color: tokens.muted, minWidth: 0 }}>
      <span style={wrap}>Source: {name}</span>
      {line.sourceRef && line.sourceRef !== name ? <span style={wrap}>· Ref {line.sourceRef}</span> : null}
      {line.hasSourceFile && line.sourceFileName && line.sourceFileName !== name ? <span style={wrap}>· File {line.sourceFileName}</span> : null}
      {line.hasSourceFile && onView ? <SmallButton onClick={() => void onView().catch((e: unknown) => say(errorText(e)))}>View source</SmallButton> : null}
      {safe ? <a href={safe} target="_blank" rel="noopener noreferrer" style={{ color: tokens.fg, ...wrap }}>Open link</a> : null}
    </div>
  );
}

/** Presigned download of a line's file, opened in a new tab. */
export async function viewSource(call: Call, key: "billing.invoice-line-source-file" | "billing.quote-line-source-file", id: string, lineId: string): Promise<void> {
  const { url } = await call<{ url: string }>(key, { id, lineId });
  openUrl(url);
}

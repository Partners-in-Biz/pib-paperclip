/**
 * How a percentage line (profit share, commission) and its supporting source read on a printed document,
 * an HTML copy and a partner bill. Pure. Never prints a storage key or a presigned link.
 */
import { formatRatePercent } from "./money.js";

export const BASE_KIND_LABELS: Record<string, string> = {
  gross_profit: "Gross profit",
  attributed_revenue: "Attributed revenue",
};

/** The PDF prints a link only when it fits on a line (same rule as payment links). */
export const SOURCE_URL_PRINT_MAX = 160;

export interface PercentageLineFields {
  lineKind?: "fixed" | "percentage";
  /** The commission rate in basis points. Not the VAT rate. */
  percentRateBp?: number | null;
  baseKind?: string | null;
  baseAmountMinor?: number | null;
  sourceLabel?: string | null;
  sourceUrl?: string | null;
  sourceRef?: string | null;
  sourceFileName?: string | null;
}

export function isPercentageLine(line: PercentageLineFields): boolean {
  return line.lineKind === "percentage" && line.percentRateBp != null && line.baseAmountMinor != null;
}

export function hasPercentageLine(lines: PercentageLineFields[]): boolean {
  return lines.some(isPercentageLine);
}

export function baseKindLabel(kind: string | null | undefined): string {
  return (kind && BASE_KIND_LABELS[kind]) || "Base amount";
}

/** The short name of the source: label, else file name, else reference. */
function sourceName(line: PercentageLineFields): string {
  return (line.sourceLabel || line.sourceFileName || line.sourceRef || "").trim();
}

/** "15% of Gross profit (R 100,000.00)": the calculation, no source. */
export function percentageSummary(line: PercentageLineFields, money: (minor: number) => string): string {
  return `${formatRatePercent(Number(line.percentRateBp))} of ${baseKindLabel(line.baseKind)} (${money(Number(line.baseAmountMinor))})`;
}

/** The second line under a percentage line's description. */
export function percentageSubline(line: PercentageLineFields, money: (minor: number) => string): string {
  const name = sourceName(line);
  return `${percentageSummary(line, money)}${name ? ` · Source: ${name}` : ""}`;
}

/** One entry per line that has a source, for the "Supporting sources" section. */
export function sourceEntries(lines: Array<PercentageLineFields & { description: string }>): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const parts: string[] = [];
    if (line.sourceLabel?.trim()) parts.push(line.sourceLabel.trim());
    if (line.sourceFileName?.trim()) parts.push(`File: ${line.sourceFileName.trim()}`);
    if (line.sourceRef?.trim()) parts.push(`Ref: ${line.sourceRef.trim()}`);
    if (line.sourceUrl && line.sourceUrl.length <= SOURCE_URL_PRINT_MAX) parts.push(line.sourceUrl);
    if (parts.length === 0) continue;
    out.push(`${line.description}: ${parts.join(" · ")}`);
  }
  return out;
}

/** The percentage and source fields of a document line, to carry onto the HTML builder's line. */
export function percentageFieldsOf(line: PercentageLineFields): PercentageLineFields {
  return {
    lineKind: line.lineKind,
    percentRateBp: line.percentRateBp,
    baseKind: line.baseKind,
    baseAmountMinor: line.baseAmountMinor,
    sourceLabel: line.sourceLabel,
    sourceUrl: line.sourceUrl,
    sourceRef: line.sourceRef,
    sourceFileName: line.sourceFileName,
  };
}

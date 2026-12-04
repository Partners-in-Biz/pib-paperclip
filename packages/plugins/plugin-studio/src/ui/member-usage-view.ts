/** Spend by member, the page's pure helpers (PAR-16280): labels, deltas, averages and sorting. No React, so tests can import it. */
import type { MemberUsageRow } from "../member-usage.js";

export type SortKey = "member" | "credits" | "share" | "change" | "average";
export type SortDir = "asc" | "desc";

export const UNATTRIBUTED = "Unattributed";
export const FORMER_USER = "Former user";

/** A person's name from the directory. Missing from a directory that loaded: a former user. Directory not loaded: a short id, never "Former user". */
export function memberLabel(userId: string | null, names: ReadonlyMap<string, string>, directoryLoaded: boolean): string {
  if (userId === null) return UNATTRIBUTED;
  const name = names.get(userId);
  if (name) return name;
  return directoryLoaded ? FORMER_USER : userId.slice(0, 8);
}

/** Percent change from `before` to `now`, or null when there is nothing to compare with. */
export function pctChange(now: number, before: number): number | null {
  return before > 0 ? ((now - before) / before) * 100 : null;
}

/** The mean spend of the people who spent this period; Unattributed is not a person. Null with nobody to average. */
export function teamAverage(rows: MemberUsageRow[]): number | null {
  const spenders = rows.filter((r) => r.userId !== null && r.credits > 0);
  return spenders.length === 0 ? null : spenders.reduce((a, r) => a + r.credits, 0) / spenders.length;
}

export function deltaText(pct: number | null): string {
  if (pct === null) return "–";
  const rounded = Math.round(pct);
  return rounded === 0 ? "0%" : `${rounded > 0 ? "+" : "−"}${Math.abs(rounded)}%`;
}

export function share(credits: number, total: number): number {
  return total > 0 ? (credits / total) * 100 : 0;
}

export function sortRows(rows: MemberUsageRow[], key: SortKey, dir: SortDir, label: (r: MemberUsageRow) => string, average: number | null): MemberUsageRow[] {
  const value = (r: MemberUsageRow): number | string => {
    if (key === "member") return label(r).toLowerCase();
    if (key === "change") return pctChange(r.credits, r.previousCredits) ?? Number.NEGATIVE_INFINITY;
    if (key === "average") return average === null || r.userId === null ? Number.NEGATIVE_INFINITY : pctChange(r.credits, average) ?? Number.NEGATIVE_INFINITY;
    return r.credits;
  };
  const sign = dir === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    const order = typeof x === "string" || typeof y === "string" ? String(x).localeCompare(String(y)) : x === y ? 0 : x < y ? -1 : 1;
    return order * sign || label(a).localeCompare(label(b));
  });
}

export const FOOTER_NOTE =
  "Credits are what Studio charged in the month, net of refunds and price changes, to the person responsible for each generation: the person who started it or, for an agent's run, the person responsible for that run. " +
  "A person who commented on a task can be charged for an agent's later run on it. Routine runs with no person, and the local board, are shown as Unattributed.";

/**
 * True when the server refused this caller rather than failed. The access guard refuses a restricted owner before the
 * handler runs (`AccessRefused`, code `PERMISSION_DENIED`); the handler refuses others with `forbidden`. Either way the
 * section renders nothing. Any other error (network, bad answer) stays an error.
 */
export function isRefusedForMember(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { name, code } = err as { name?: unknown; code?: unknown };
  return name === "AccessRefused" || code === "forbidden" || code === "PERMISSION_DENIED";
}

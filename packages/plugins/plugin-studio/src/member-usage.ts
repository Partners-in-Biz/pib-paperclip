/**
 * Spend by member (PAR-16280, plan PAR-16278 Ticket 1): the pure maths. No database, no imports, so the page can use the
 * types and the tests can run it alone.
 *
 * - A member is `generations.user_id`, else `acting_user_id`, else the person responsible for the run
 *   (`public.heartbeat_runs.responsible_user_id`). Blank, `local-board` or nothing at all is "Unattributed" (`userId: null`).
 * - Rounding (one rule): SQL sums the unrounded `numeric`; the cells (member x provider) are rounded ONCE, by largest
 *   remainder in 1e-4 units, so the cells add up to exactly the period total that `usage()` reports.
 */

export const PERIOD_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
/** Run ids looked up per query. */
export const RUN_BATCH = 500;
/** Periods offered in the month picker, newest first. */
export const MAX_PERIODS = 24;
const LOCAL_BOARD = "local-board";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MemberProviderCredits {
  provider: string;
  credits: number;
}

export interface MemberUsageRow {
  /** Null: Unattributed. */
  userId: string | null;
  credits: number;
  previousCredits: number;
  /** This period, by provider, largest first. */
  providers: MemberProviderCredits[];
}

export interface MemberUsagePayload {
  period: string;
  previousPeriod: string;
  /** Newest first, at most MAX_PERIODS; the current period is always in it. */
  periods: string[];
  totalCredits: number;
  previousTotalCredits: number;
  members: MemberUsageRow[];
}

/** One group of ledger rows as the database returns it: provider x person x (run, only when no person is on the row). */
export interface LedgerGroup {
  provider: string;
  userId: string | null;
  runId: string | null;
  /** The unrounded `SUM(credits)::text`. */
  credits: string | number;
}

export function previousPeriod(period: string): string {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  return month <= 1 ? `${String(year - 1).padStart(4, "0")}-12` : `${period.slice(0, 5)}${String(month - 1).padStart(2, "0")}`;
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** Only real uuids go to the run query; the rest could never match a row (and would fail the `uuid[]` cast). */
export function runIdsToLookUp(groups: LedgerGroup[]): string[] {
  return [...new Set(groups.filter((g) => !g.userId && isUuid(g.runId)).map((g) => String(g.runId)))];
}

export function chunk<T>(items: T[], size = RUN_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** A usable person id, or null (blank, the local board, nothing). */
export function personId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id === "" || id === LOCAL_BOARD ? null : id;
}

export function resolveMember(group: LedgerGroup, runOwners: ReadonlyMap<string, string | null>): string | null {
  if (group.userId) return personId(group.userId);
  return group.runId ? personId(runOwners.get(group.runId)) : null;
}

const UNIT = 10_000;

/**
 * `values` rounded to 4 places so that they add up to exactly `total` (also rounded to 4 places): each is floored in
 * 1e-4 units, then the units still missing go to the largest fractions first.
 */
export function apportion(values: number[], total: number): number[] {
  const target = Math.round(total * UNIT);
  const raw = values.map((v) => v * UNIT);
  const units = raw.map((v) => Math.floor(v + 1e-9));
  let missing = target - units.reduce((a, b) => a + b, 0);
  const order = raw.map((v, i) => ({ i, frac: v - units[i]! })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; missing !== 0 && order.length > 0 && k < 10 * order.length; k++) {
    const slot = order[(missing > 0 ? k : order.length - 1 - (k % order.length)) % order.length]!;
    units[slot.i]! += missing > 0 ? 1 : -1;
    missing += missing > 0 ? -1 : 1;
  }
  return units.map((u) => u / UNIT);
}

interface Cell {
  member: string | null;
  provider: string;
  raw: number;
}

/** One period's cells (member x provider), their sum rounded to exactly `total`. */
export function periodCells(groups: LedgerGroup[], runOwners: ReadonlyMap<string, string | null>, total: number): Array<{ member: string | null; provider: string; credits: number }> {
  const cells = new Map<string, Cell>();
  for (const g of groups) {
    const member = resolveMember(g, runOwners);
    const key = `${member ?? ""}\u0000${g.provider}`;
    const cell = cells.get(key) ?? { member, provider: g.provider, raw: 0 };
    cell.raw += Number(g.credits) || 0;
    cells.set(key, cell);
  }
  const list = [...cells.values()].sort((a, b) => (a.member ?? "").localeCompare(b.member ?? "") || a.provider.localeCompare(b.provider));
  const rounded = apportion(list.map((c) => c.raw), total);
  return list.map((c, i) => ({ member: c.member, provider: c.provider, credits: rounded[i]! }));
}

/** The members of the selected period and the previous one, joined by person. Largest spender first, Unattributed last of equals. */
export function buildMembers(
  current: Array<{ member: string | null; provider: string; credits: number }>,
  previous: Array<{ member: string | null; provider: string; credits: number }>,
): MemberUsageRow[] {
  const rows = new Map<string, MemberUsageRow>();
  const row = (member: string | null) => {
    const key = member ?? "";
    let r = rows.get(key);
    if (!r) rows.set(key, (r = { userId: member, credits: 0, previousCredits: 0, providers: [] }));
    return r;
  };
  for (const c of current) {
    const r = row(c.member);
    r.credits = sum4(r.credits + c.credits);
    r.providers.push({ provider: c.provider, credits: c.credits });
  }
  for (const c of previous) {
    const r = row(c.member);
    r.previousCredits = sum4(r.previousCredits + c.credits);
  }
  const out = [...rows.values()];
  for (const r of out) r.providers.sort((a, b) => b.credits - a.credits || a.provider.localeCompare(b.provider));
  return out.sort((a, b) => b.credits - a.credits || (a.userId === null ? 1 : 0) - (b.userId === null ? 1 : 0) || (a.userId ?? "").localeCompare(b.userId ?? ""));
}

const sum4 = (n: number) => Math.round(n * UNIT) / UNIT;

/** The picker's months: distinct ledger periods and the current one, newest first, capped (the current period wins the 24th place). */
export function periodChoices(ledgerPeriods: string[], current: string, selected?: string): string[] {
  const all = [...new Set([...ledgerPeriods.filter((p) => PERIOD_PATTERN.test(p)), current])].sort().reverse();
  const kept = all.slice(0, MAX_PERIODS);
  if (!kept.includes(current)) kept[kept.length - 1] = current;
  if (selected && !kept.includes(selected) && kept.length >= MAX_PERIODS) kept.pop();
  if (selected && !kept.includes(selected)) kept.push(selected);
  return [...new Set(kept)].sort().reverse();
}

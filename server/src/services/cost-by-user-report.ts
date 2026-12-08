import { centsToUnits, normalizeCents, unitsToCents, type CostByUser, type CostByUserReport } from "@paperclipai/shared";

/** Pure assembly of `costs.byUser` (PAR-16289). The service reads the rows in
 * one snapshot; all maths lives here. `userId: null` is Unattributed: the SQL
 * join already folds non-members, `local-board` and missing users into it.
 *
 * Money is summed in exact 1e-7 cent units and converted to a number once;
 * each money field also has an exact `*Exact` string (PAR-16728).
 * Shares are unrounded: `(row units * 100) / company units`, one IEEE double
 * division of exact integers; the UI rounds for display. */

export interface ByUserMember { userId: string; status: string; userName: string | null; userImage: string | null }
export interface ByUserLlmRow {
  userId: string | null; eventCount: number; estimatedEventCount: number; unpricedEventCount: number;
  costCentsExact: string; inputTokens: number; cachedInputTokens: number; outputTokens: number; runCount: number;
}
export interface ByUserNotionalRow { userId: string | null; notionalCentsExact: string; unpricedRunCount: number }
export interface ByUserExternalRow { userId: string | null; biller: string; netCentsExact: string; estimatedNetCentsExact: string; estimated: boolean }
export interface ByUserPriorRow { userId: string | null; centsExact: string }

export interface ByUserReportInput {
  members: ByUserMember[];
  llm: ByUserLlmRow[];
  notional: ByUserNotionalRow[];
  external: ByUserExternalRow[];
  /** LLM cost and external net rows of the prior window; null when the range is unbounded. */
  prior: { llm: ByUserPriorRow[]; external: ByUserPriorRow[] } | null;
}

const UNATTRIBUTED = "\u0000unattributed";
const keyOf = (userId: string | null) => userId ?? UNATTRIBUTED;
const toNumber = (units: bigint) => Number(unitsToCents(units));
const toExact = (units: bigint) => unitsToCents(units);

function share(part: number | bigint, total: number | bigint): number {
  if (typeof total === "bigint" ? total <= 0n : total <= 0) return 0;
  return (Number(part) * 100) / Number(total);
}

function mean(values: bigint[]): number {
  return values.length === 0 ? 0 : Number(values.reduce((sum, value) => sum + value, 0n)) / values.length / 1e7;
}

function median(values: bigint[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? toNumber(sorted[middle]!) : Number(sorted[middle - 1]! + sorted[middle]!) / 2 / 1e7;
}

interface Bucket {
  userId: string | null;
  llm: ByUserLlmRow | null;
  notionalUnits: bigint;
  notionalUnpricedRunCount: number;
  externalUnits: bigint;
  externalEstimatedUnits: bigint;
  billers: Map<string, { units: bigint; estimated: boolean }>;
  priorUnits: bigint;
}

export function assembleCostByUserReport(input: ByUserReportInput): CostByUserReport {
  const buckets = new Map<string, Bucket>();
  const bucket = (userId: string | null) => {
    const key = keyOf(userId);
    let found = buckets.get(key);
    if (!found) {
      found = { userId, llm: null, notionalUnits: 0n, notionalUnpricedRunCount: 0, externalUnits: 0n, externalEstimatedUnits: 0n, billers: new Map(), priorUnits: 0n };
      buckets.set(key, found);
    }
    return found;
  };

  for (const row of input.llm) bucket(row.userId).llm = row;
  for (const row of input.notional) {
    const target = bucket(row.userId);
    target.notionalUnits += centsToUnits(row.notionalCentsExact);
    target.notionalUnpricedRunCount += row.unpricedRunCount;
  }
  for (const row of input.external) {
    const target = bucket(row.userId);
    const units = centsToUnits(row.netCentsExact);
    target.externalUnits += units;
    target.externalEstimatedUnits += centsToUnits(row.estimatedNetCentsExact);
    const biller = target.billers.get(row.biller) ?? { units: 0n, estimated: false };
    biller.units += units;
    biller.estimated ||= row.estimated;
    target.billers.set(row.biller, biller);
  }
  // Prior-window spend only decorates rows of the current window.
  const prior = new Map<string, bigint>();
  for (const row of [...(input.prior?.llm ?? []), ...(input.prior?.external ?? [])]) {
    prior.set(keyOf(row.userId), (prior.get(keyOf(row.userId)) ?? 0n) + centsToUnits(row.centsExact));
  }

  const activeMembers = input.members.filter(member => member.status === "active");
  const activeIds = new Set(activeMembers.map(member => member.userId));
  const directory = new Map(input.members.map(member => [member.userId, member]));
  const spending = [...buckets.values()];
  for (const member of activeMembers) bucket(member.userId);

  const billedUnits = (entry: Bucket) => centsToUnits(entry.llm?.costCentsExact ?? 0) + entry.externalUnits;
  const tokens = (entry: Bucket) => (entry.llm?.inputTokens ?? 0) + (entry.llm?.cachedInputTokens ?? 0) + (entry.llm?.outputTokens ?? 0);
  const all = [...buckets.values()];
  const companyBilledUnits = all.reduce((sum, entry) => sum + billedUnits(entry), 0n);
  const companyNotionalUnits = all.reduce((sum, entry) => sum + entry.notionalUnits, 0n);
  const companyTokens = all.reduce((sum, entry) => sum + tokens(entry), 0);

  const toRow = (entry: Bucket, idle = false): CostByUser => {
    const llm = entry.llm;
    const billed = billedUnits(entry);
    const member = entry.userId ? directory.get(entry.userId) : undefined;
    return {
      userId: entry.userId,
      userName: entry.userId ? member?.userName ?? (idle ? "Unknown user" : "Former user") : null,
      userImage: entry.userId ? member?.userImage ?? null : null,
      eventCount: llm?.eventCount ?? 0,
      estimatedEventCount: llm?.estimatedEventCount ?? 0,
      unpricedEventCount: llm?.unpricedEventCount ?? 0,
      costCents: Number(llm?.costCentsExact ?? 0),
      costCentsExact: normalizeCents(llm?.costCentsExact ?? 0),
      inputTokens: llm?.inputTokens ?? 0,
      cachedInputTokens: llm?.cachedInputTokens ?? 0,
      outputTokens: llm?.outputTokens ?? 0,
      runCount: llm?.runCount ?? 0,
      notionalCents: toNumber(entry.notionalUnits),
      notionalCentsExact: toExact(entry.notionalUnits),
      notionalUnpricedRunCount: entry.notionalUnpricedRunCount,
      externalCostCents: toNumber(entry.externalUnits),
      externalCostCentsExact: toExact(entry.externalUnits),
      externalEstimatedCents: toNumber(entry.externalEstimatedUnits),
      externalEstimatedCentsExact: toExact(entry.externalEstimatedUnits),
      externalByBiller: [...entry.billers.entries()]
        .sort(([nameA, a], [nameB, b]) => (a.units > b.units ? -1 : a.units < b.units ? 1 : nameA.localeCompare(nameB)))
        .map(([biller, value]) => ({ biller, netCents: toNumber(value.units), netCentsExact: toExact(value.units), estimated: value.estimated })),
      totalBilledCents: toNumber(billed),
      totalBilledCentsExact: toExact(billed),
      shareOfBilledPct: share(billed, companyBilledUnits),
      shareOfTokensPct: share(tokens(entry), companyTokens),
      prevPeriodBilledCents: input.prior ? toNumber(prior.get(keyOf(entry.userId)) ?? 0n) : null,
      prevPeriodBilledCentsExact: input.prior ? toExact(prior.get(keyOf(entry.userId)) ?? 0n) : null,
    };
  };

  // Rows with any activity first (highest billed, then id, Unattributed last
  // among ties), then the idle active members by name, as before.
  const byBilled = (a: Bucket, b: Bucket) => {
    const left = billedUnits(a), right = billedUnits(b);
    if (left !== right) return left > right ? -1 : 1;
    if (a.userId === b.userId) return 0;
    if (a.userId === null) return 1;
    if (b.userId === null) return -1;
    return a.userId < b.userId ? -1 : 1;
  };
  const spendingKeys = new Set(spending.map(entry => keyOf(entry.userId)));
  const idle = activeMembers
    .filter(member => !spendingKeys.has(member.userId))
    .sort((a, b) => (a.userName ?? a.userId).localeCompare(b.userName ?? b.userId))
    .map(member => buckets.get(member.userId)!);
  const rows = [...spending.sort(byBilled).map(entry => toRow(entry)), ...idle.map(entry => toRow(entry, true))];

  const activeEntries = all.filter(entry => entry.userId !== null && activeIds.has(entry.userId));
  const billedPeers = activeEntries.map(billedUnits).filter(units => units > 0n);
  const notionalPeers = activeEntries.map(entry => entry.notionalUnits).filter(units => units > 0n);
  return {
    activeUserCount: activeMembers.length,
    rows,
    team: {
      avgBilledCents: mean(billedPeers),
      medianBilledCents: median(billedPeers),
      avgNotionalCents: mean(notionalPeers),
      companyTotalBilledCents: toNumber(companyBilledUnits),
      companyTotalNotionalCents: toNumber(companyNotionalUnits),
      companyTotalBilledCentsExact: toExact(companyBilledUnits),
      companyTotalNotionalCentsExact: toExact(companyNotionalUnits),
      notionalUnpricedRunCount: all.reduce((sum, entry) => sum + entry.notionalUnpricedRunCount, 0),
    },
  };
}

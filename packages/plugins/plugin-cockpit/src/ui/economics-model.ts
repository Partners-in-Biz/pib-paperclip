/**
 * Member Economics view model (PAR-16300, PAR-16278 Stage 8). Pure: joins the worker's revenue
 * windows with the host's cost report into the rows, KPIs and trends the page shows. No I/O.
 *
 * Money rules (PAR-16278): billed cost and notional flat-plan cost are never added; the
 * "Originated by" figure never enters a total; only ZAR revenue is summed.
 */
import type { PluginCostsByUserReport as CostReport } from "@paperclipai/plugin-sdk";
import type { Bucket, CurrencyTotal, WindowKey, WindowResult } from "../member-economics-model.js";

export interface EconomicsData {
  generatedAt: string;
  usdRate: number;
  windows: WindowResult[];
  cost: Record<WindowKey, CostReport | null>;
  costError: string | null;
}

export type SortKey = "member" | "paid" | "billed" | "notional" | "net" | "ratio" | "share" | "vsTeam";
export const HOUSE_KEY = "house";
export const FORMER_KEY = "former";
export const FORMER_LABEL = "Former users";

export interface EconomicsRow {
  key: string;
  name: string;
  house: boolean;
  /** Cost of users who are not active members (removed or suspended). Never a person in the KPIs. */
  former: boolean;
  paidZar: number;
  priorPaidZar: number;
  billedUsd: number;
  billedZar: number;
  priorBilledUsd: number | null;
  llmUsd: number;
  billers: Array<{ biller: string; usd: number; estimated: boolean }>;
  notionalUsd: number;
  notionalZar: number;
  notionalUnpriced: number;
  netZar: number;
  /** Billed ZAR as a percent of paid ZAR; null with no paid revenue. */
  ratio: number | null;
  /** Unrounded share of the company's billed spend. */
  sharePct: number;
  /** Billed cost against the team average, as a percent (+20 = 20% above); null with no average. */
  vsTeamPct: number | null;
  originatedZar: number;
  originatedClients: number;
  otherCurrencies: CurrencyTotal[];
}

export interface Trend {
  /** Percent change against the prior window; null when there is nothing to compare. */
  pct: number | null;
  direction: "up" | "down" | "flat" | "none";
}

export interface EconomicsKpis {
  highestRoi: { name: string; multiple: number } | null;
  highestSpend: { name: string; usd: number } | null;
  teamAvgRatio: number | null;
  totalBilledUsd: number;
  /** Sum of the rows' billed ZAR (each row rounded to a whole ZAR cent), never a separate conversion. */
  totalBilledZar: number;
  totalPaidZar: number;
  billedTrend: Trend;
  paidTrend: Trend;
}

export interface EconomicsView {
  rows: EconomicsRow[];
  kpis: EconomicsKpis;
  otherCurrencies: CurrencyTotal[];
  costMissing: boolean;
  /** Row billed cents add up to the host's company total, exactly. True when there is no cost report. */
  costReconciled: boolean;
  notionalUnpriced: number;
}

export function trendOf(current: number, prior: number | null): Trend {
  if (prior == null || prior <= 0) return { pct: null, direction: "none" };
  const pct = ((current - prior) / prior) * 100;
  return { pct, direction: Math.abs(pct) < 0.5 ? "flat" : pct > 0 ? "up" : "down" };
}

const major = (minor: number) => minor / 100;

/** Rows, KPIs and trends for one window. A missing cost report leaves the revenue and marks the cost as missing. */
export function economicsView(data: EconomicsData, windowKey: WindowKey, nameOf: (userId: string) => string | null = () => null): EconomicsView {
  const window = data.windows.find((w) => w.window.key === windowKey) ?? data.windows[0]!;
  const report = data.cost[window.window.key] ?? null;
  const activeKeys = new Set(window.members.map((m) => m.key));
  const costRows = report?.rows ?? [];
  const costByUser = new Map(costRows.filter((r) => r.userId && activeKeys.has(r.userId)).map((r) => [r.userId as string, r]));
  // A user with cost who is not an active member (removed or suspended) lands in one "Former users" row.
  const formerRows = costRows.filter((r) => r.userId && !activeKeys.has(r.userId));
  const unattributed = costRows.filter((r) => !r.userId);
  // Cents are summed as integers; merged cost rows keep every figure the page shows.
  const merge = (list: CostReport["rows"]): CostReport["rows"][number] | null => {
    if (list.length === 0) return null;
    if (list.length === 1) return list[0]!;
    const sum = (f: (r: CostReport["rows"][number]) => number) => list.reduce((a, r) => a + f(r), 0);
    const billers = new Map<string, { biller: string; netCents: number; estimated: boolean }>();
    for (const r of list) for (const b of r.externalByBiller ?? []) {
      const cur = billers.get(b.biller);
      billers.set(b.biller, { biller: b.biller, netCents: (cur?.netCents ?? 0) + b.netCents, estimated: (cur?.estimated ?? false) || b.estimated });
    }
    return {
      ...list[0]!,
      userId: null, userName: null, userImage: null,
      totalBilledCents: sum((r) => r.totalBilledCents),
      costCents: sum((r) => r.costCents),
      notionalCents: sum((r) => r.notionalCents),
      notionalUnpricedRunCount: sum((r) => r.notionalUnpricedRunCount),
      shareOfBilledPct: sum((r) => r.shareOfBilledPct),
      prevPeriodBilledCents: list.every((r) => r.prevPeriodBilledCents != null) ? sum((r) => r.prevPeriodBilledCents ?? 0) : null,
      externalByBiller: [...billers.values()],
    };
  };
  const team = report?.team;
  const rate = data.usdRate;

  // Rounding rule: USD stays in exact cents; each row's ZAR is cents x rate rounded once to a whole ZAR cent.
  const zarMinorOf = (usdCents: number) => Math.round(usdCents * rate);
  const make = (bucket: Bucket, cost: CostReport["rows"][number] | null | undefined, name: string, house: boolean, former = false): EconomicsRow => {
    const billedUsd = major(cost?.totalBilledCents ?? 0);
    const billedZar = major(zarMinorOf(cost?.totalBilledCents ?? 0));
    const paidZar = major(bucket.zarMinor);
    const notionalUsd = major(cost?.notionalCents ?? 0);
    const avg = team && team.avgBilledCents > 0 ? team.avgBilledCents : 0;
    return {
      key: bucket.key,
      name,
      house,
      former,
      paidZar,
      priorPaidZar: major(bucket.priorZarMinor),
      billedUsd,
      billedZar,
      priorBilledUsd: cost?.prevPeriodBilledCents == null ? null : major(cost.prevPeriodBilledCents),
      llmUsd: major(cost?.costCents ?? 0),
      billers: (cost?.externalByBiller ?? []).map((b) => ({ biller: b.biller, usd: major(b.netCents), estimated: b.estimated })),
      notionalUsd,
      notionalZar: notionalUsd * rate,
      notionalUnpriced: cost?.notionalUnpricedRunCount ?? 0,
      netZar: paidZar - billedZar,
      ratio: paidZar > 0 ? (billedZar / paidZar) * 100 : null,
      sharePct: cost?.shareOfBilledPct ?? 0,
      vsTeamPct: house || former || !avg ? null : ((cost?.totalBilledCents ?? 0) / avg - 1) * 100,
      originatedZar: major(bucket.originated.zarMinor),
      originatedClients: bucket.originated.clients,
      otherCurrencies: bucket.otherCurrencies,
    };
  };

  const rows = window.members.map((b) => {
    const cost = costByUser.get(b.key);
    return make(b, cost, cost?.userName?.trim() || nameOf(b.key) || "Former user", false);
  });
  const emptyBucket = (key: string): Bucket => ({ key, zarMinor: 0, priorZarMinor: 0, otherCurrencies: [], clients: [], originated: { clients: 0, zarMinor: 0 } });
  const formerCost = merge(formerRows);
  if (formerCost) rows.push(make(emptyBucket(FORMER_KEY), formerCost, FORMER_LABEL, false, true));
  rows.push(make(window.house, merge(unattributed), "Unassigned / House", true));

  const people = rows.filter((r) => !r.house && !r.former);
  const withRoi = people.filter((r) => r.billedUsd > 0 && r.paidZar > 0);
  const roiOf = (r: EconomicsRow) => r.paidZar / r.billedZar;
  const best = withRoi.reduce<EconomicsRow | null>((a, r) => (!a || roiOf(r) > roiOf(a) ? r : a), null);
  const top = people.reduce<EconomicsRow | null>((a, r) => (r.billedUsd > 0 && (!a || r.billedUsd > a.billedUsd) ? r : a), null);
  const ratios = people.map((r) => r.ratio).filter((v): v is number => v != null);
  const totalBilledCents = team?.companyTotalBilledCents ?? 0;
  const totalBilledUsd = major(totalBilledCents);
  const rowCents = costRows.reduce((s, r) => s + r.totalBilledCents, 0);
  const costReconciled = !report || rowCents === totalBilledCents;
  const totalBilledZarMinor = rows.reduce((s, r) => s + Math.round(r.billedZar * 100), 0);
  const priorBilled = report && report.rows.every((r) => r.prevPeriodBilledCents != null) ? major(report.rows.reduce((s, r) => s + (r.prevPeriodBilledCents ?? 0), 0)) : null;
  return {
    rows,
    kpis: {
      highestRoi: best ? { name: best.name, multiple: roiOf(best) } : null,
      highestSpend: top ? { name: top.name, usd: top.billedUsd } : null,
      teamAvgRatio: ratios.length ? ratios.reduce((s, v) => s + v, 0) / ratios.length : null,
      totalBilledUsd,
      totalBilledZar: major(totalBilledZarMinor),
      totalPaidZar: major(window.totalZarMinor),
      billedTrend: trendOf(totalBilledUsd, priorBilled),
      paidTrend: trendOf(major(window.totalZarMinor), major(window.priorTotalZarMinor)),
    },
    otherCurrencies: window.otherCurrencies,
    costMissing: !report,
    costReconciled,
    notionalUnpriced: team?.notionalUnpricedRunCount ?? 0,
  };
}

const SORT_VALUE: Record<Exclude<SortKey, "member">, (r: EconomicsRow) => number | null> = {
  paid: (r) => r.paidZar,
  billed: (r) => r.billedUsd,
  notional: (r) => r.notionalUsd,
  net: (r) => r.netZar,
  ratio: (r) => r.ratio,
  share: (r) => r.sharePct,
  vsTeam: (r) => r.vsTeamPct,
};

/** Sorted copy. The House row always stays last. Missing values sort after present ones either way. */
export function sortRows(rows: EconomicsRow[], key: SortKey, dir: "asc" | "desc"): EconomicsRow[] {
  const people = rows.filter((r) => !r.house && !r.former);
  const house = rows.filter((r) => r.house || r.former).sort((a, b) => Number(a.house) - Number(b.house));
  const sign = dir === "asc" ? 1 : -1;
  people.sort((a, b) => {
    if (key === "member") return sign * a.name.localeCompare(b.name);
    const x = SORT_VALUE[key](a);
    const y = SORT_VALUE[key](b);
    if (x == null && y == null) return a.name.localeCompare(b.name);
    if (x == null) return 1;
    if (y == null) return -1;
    return sign * (x - y) || a.name.localeCompare(b.name);
  });
  return [...people, ...house];
}

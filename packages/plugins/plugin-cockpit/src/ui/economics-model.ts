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

export interface EconomicsRow {
  key: string;
  name: string;
  house: boolean;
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
  const costByUser = new Map((report?.rows ?? []).filter((r) => r.userId).map((r) => [r.userId as string, r]));
  const unattributed = report?.rows.find((r) => !r.userId) ?? null;
  const team = report?.team;
  const rate = data.usdRate;

  const make = (bucket: Bucket, cost: CostReport["rows"][number] | null | undefined, name: string, house: boolean): EconomicsRow => {
    const billedUsd = major(cost?.totalBilledCents ?? 0);
    const billedZar = billedUsd * rate;
    const paidZar = major(bucket.zarMinor);
    const notionalUsd = major(cost?.notionalCents ?? 0);
    const avg = team && team.avgBilledCents > 0 ? team.avgBilledCents : 0;
    return {
      key: bucket.key,
      name,
      house,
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
      vsTeamPct: house || !avg ? null : ((cost?.totalBilledCents ?? 0) / avg - 1) * 100,
      originatedZar: major(bucket.originated.zarMinor),
      originatedClients: bucket.originated.clients,
      otherCurrencies: bucket.otherCurrencies,
    };
  };

  const rows = window.members.map((b) => {
    const cost = costByUser.get(b.key);
    return make(b, cost, cost?.userName?.trim() || nameOf(b.key) || "Former user", false);
  });
  rows.push(make(window.house, unattributed, "Unassigned / House", true));

  const people = rows.filter((r) => !r.house);
  const withRoi = people.filter((r) => r.billedUsd > 0 && r.paidZar > 0);
  const roiOf = (r: EconomicsRow) => r.paidZar / r.billedZar;
  const best = withRoi.reduce<EconomicsRow | null>((a, r) => (!a || roiOf(r) > roiOf(a) ? r : a), null);
  const top = people.reduce<EconomicsRow | null>((a, r) => (r.billedUsd > 0 && (!a || r.billedUsd > a.billedUsd) ? r : a), null);
  const ratios = people.map((r) => r.ratio).filter((v): v is number => v != null);
  const totalBilledUsd = major(team?.companyTotalBilledCents ?? 0);
  const priorBilled = report && report.rows.every((r) => r.prevPeriodBilledCents != null) ? major(report.rows.reduce((s, r) => s + (r.prevPeriodBilledCents ?? 0), 0)) : null;
  return {
    rows,
    kpis: {
      highestRoi: best ? { name: best.name, multiple: roiOf(best) } : null,
      highestSpend: top ? { name: top.name, usd: top.billedUsd } : null,
      teamAvgRatio: ratios.length ? ratios.reduce((s, v) => s + v, 0) / ratios.length : null,
      totalBilledUsd,
      totalBilledZar: totalBilledUsd * rate,
      totalPaidZar: major(window.totalZarMinor),
      billedTrend: trendOf(totalBilledUsd, priorBilled),
      paidTrend: trendOf(major(window.totalZarMinor), major(window.priorTotalZarMinor)),
    },
    otherCurrencies: window.otherCurrencies,
    costMissing: !report,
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
  const people = rows.filter((r) => !r.house);
  const house = rows.filter((r) => r.house);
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

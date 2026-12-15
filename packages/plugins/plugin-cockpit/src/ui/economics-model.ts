/**
 * Member Economics view model (PAR-16300, PAR-16278 Stage 8). Pure: joins the worker's revenue
 * windows with the host's cost report into the rows, KPIs and trends the page shows. No I/O.
 *
 * Money rules (PAR-16278): billed cost and notional flat-plan cost are never added; the
 * "Originated by" figure never enters a total; only ZAR revenue is summed.
 */
import type { PluginCostsByUserReport as CostReport } from "@paperclipai/plugin-sdk";
import type { Bucket, CurrencyTotal, ProjectLine, UsageSplit, UsageTotals, WindowKey, WindowResult, WindowUsage } from "../member-economics-model.js";

export interface EconomicsData {
  generatedAt: string;
  usdRate: number;
  windows: WindowResult[];
  cost: Record<WindowKey, CostReport | null>;
  costError: string | null;
  /** The client map is still being read (cold cache): the company view and the usage split are hidden (Q18). */
  linksPending?: boolean;
  /** A last-good client map is shown while it refreshes. */
  linksStale?: boolean;
  /** Percent (0 to 100) of runs that touch more than one project (Q17); absent when the host did not measure it. */
  multiProjectRunShare?: number | null;
}

export type SortKey = "member" | "tokens" | "runs" | "paid" | "billed" | "notional" | "net" | "ratio" | "share" | "vsTeam";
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
  /** Tokens (input + cached input + output) and runs of this person, from the cost report. Runs are per person. */
  tokens: number;
  runs: number;
  /** Where this member's usage went; null for House and Former users, with no cost read, or while the links are pending. */
  usageSplit: UsageSplitView | null;
}

/** The share of a member's tokens that went to no client and no project, above which the row is flagged . */
export const NO_WORK_FLAG_PCT = 50;

export type SplitKey = "managedClients" | "otherClients" | "noClient" | "noProject";
export const SPLIT_LABELS: Record<SplitKey, string> = { managedClients: "Managed clients", otherClients: "Other clients", noClient: "No client", noProject: "No project" };

export interface SplitBucketView {
  key: SplitKey;
  label: string;
  tokens: number;
  runs: number;
  billedZar: number;
  notionalZar: number;
}

export interface UsageSplitView {
  buckets: SplitBucketView[];
  totalTokens: number;
  /** No client + no project tokens, as a percent of the member's tokens; null with no tokens. */
  noWorkSharePct: number | null;
  flagged: boolean;
  /** Paid ZAR of the clients this member manages, beside the usage. */
  managedRevenueZar: number;
}

const zarOf = (usdCents: number, rate: number): number => Math.round(usdCents * rate) / 100;

/** Buckets and the over-50% flag of one member's split. Pure. */
export function splitView(split: UsageSplit, rate: number): UsageSplitView {
  const keys: SplitKey[] = ["managedClients", "otherClients", "noClient", "noProject"];
  const buckets = keys.map((key): SplitBucketView => ({ key, label: SPLIT_LABELS[key], tokens: split[key].tokens, runs: split[key].runs, billedZar: zarOf(split[key].billedCents, rate), notionalZar: zarOf(split[key].notionalCents, rate) }));
  const totalTokens = buckets.reduce((s, b) => s + b.tokens, 0);
  const noWork = split.noClient.tokens + split.noProject.tokens;
  const noWorkSharePct = totalTokens > 0 ? (noWork / totalTokens) * 100 : null;
  return { buckets, totalTokens, noWorkSharePct, flagged: noWorkSharePct != null && noWorkSharePct > NO_WORK_FLAG_PCT, managedRevenueZar: major(split.managedRevenueZarMinor) };
}

export type UsageViewKey = "member" | "project" | "company";

export interface UsageTotalsView {
  tokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  runs: number;
  billedZar: number;
  billedUsd: number;
  notionalZar: number;
}

export function totalsView(t: UsageTotals, rate: number): UsageTotalsView {
  return { tokens: t.tokens, inputTokens: t.inputTokens, cachedInputTokens: t.cachedInputTokens, outputTokens: t.outputTokens, runs: t.runs, billedZar: zarOf(t.billedCents, rate), billedUsd: major(t.billedCents), notionalZar: zarOf(t.notionalCents, rate) };
}

/** A person's display name in one window's cost report; null for Unattributed. */
export function personName(data: EconomicsData, windowKey: WindowKey, userId: string | null): string {
  if (!userId) return "Unattributed";
  const row = data.cost[windowKey]?.rows.find((r) => r.userId === userId);
  return row?.userName?.trim() || "Former user";
}

export interface ProjectGroup {
  kind: "client" | "noClient" | "noProject" | "flat";
  clientRef: string | null;
  clientName: string | null;
  /** The client's own paid ZAR, shown once on the group header (Q4); null when not a client. */
  revenueZar: number | null;
  lines: ProjectLine[];
  usage: UsageTotalsView;
}

/** Projects grouped under their client (Q4). With the links pending there are no client names, so one flat group. */
export function projectGroups(usage: WindowUsage, pending: boolean, rate: number): ProjectGroup[] {
  const sum = (lines: ProjectLine[]): UsageTotalsView => {
    const t: UsageTotals = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, tokens: 0, runs: 0, billedCents: 0, notionalCents: 0 };
    for (const l of lines) for (const k of Object.keys(t) as Array<keyof UsageTotals>) t[k] += l.usage[k];
    return totalsView(t, rate);
  };
  const real = usage.byProject.filter((l) => l.projectId !== null);
  const none = usage.byProject.filter((l) => l.projectId === null);
  if (pending) return [{ kind: "flat", clientRef: null, clientName: null, revenueZar: null, lines: [...real, ...none], usage: sum(usage.byProject) }];
  const revenue = new Map((usage.byCompany?.clients ?? []).map((c) => [c.clientRef, major(c.revenueZarMinor)]));
  const groups = new Map<string, ProjectGroup>();
  const noClient: ProjectLine[] = [];
  for (const l of real) {
    if (!l.clientRef) { noClient.push(l); continue; }
    let g = groups.get(l.clientRef);
    if (!g) groups.set(l.clientRef, (g = { kind: "client", clientRef: l.clientRef, clientName: l.clientName ?? l.clientRef, revenueZar: revenue.get(l.clientRef) ?? 0, lines: [], usage: totalsView({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, tokens: 0, runs: 0, billedCents: 0, notionalCents: 0 }, rate) }));
    g.lines.push(l);
  }
  const out = [...groups.values()].map((g) => ({ ...g, usage: sum(g.lines) })).sort((a, b) => b.usage.tokens - a.usage.tokens || (a.clientName ?? "").localeCompare(b.clientName ?? ""));
  if (noClient.length) out.push({ kind: "noClient", clientRef: null, clientName: null, revenueZar: null, lines: noClient, usage: sum(noClient) });
  if (none.length) out.push({ kind: "noProject", clientRef: null, clientName: null, revenueZar: null, lines: none, usage: sum(none) });
  return out;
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
      inputTokens: sum((r) => r.inputTokens),
      cachedInputTokens: sum((r) => r.cachedInputTokens),
      outputTokens: sum((r) => r.outputTokens),
      runCount: sum((r) => r.runCount),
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
      tokens: (cost?.inputTokens ?? 0) + (cost?.cachedInputTokens ?? 0) + (cost?.outputTokens ?? 0),
      runs: cost?.runCount ?? 0,
      usageSplit: !house && !former && bucket.usageSplit ? splitView(bucket.usageSplit, rate) : null,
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
  tokens: (r) => r.tokens,
  runs: (r) => r.runs,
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

/**
 * The tab to show once the data gates are answered. A refused economics read keeps the economics tab so
 * its "Not available" card shows; only an absent Growth route falls back to Overview (PAR-20254).
 */
export function tabAfterGates<T extends string>(tab: T, gates: { growthGone: boolean }): T | "overview" {
  return tab === "growth" && gates.growthGone ? "overview" : tab;
}

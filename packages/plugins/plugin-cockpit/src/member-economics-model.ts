/**
 * Member Economics, pure part (PAR-16299, PAR-16278 Stage 7). No I/O.
 *
 * Revenue is what Billing's `invoice.paid` reported (`client_revenue`). It is credited to the
 * client's Account Owner. A client with no owner, a contact client, or an owner who is no longer
 * an active member goes to Unassigned / House. The Deal Closer is shown beside it ("Originated
 * by") and is never added to a total.
 *
 * Only ZAR is summed. Any other currency is listed, never converted or added.
 * Invariant: sum of member ZAR + House ZAR == total ZAR, in whole minor units.
 */

import type { PluginCostsByUserProjectReport as CostByUserProjectReport } from "@paperclipai/plugin-sdk";

export const HOUSE = "house";
export const BASE_CURRENCY = "ZAR";
const DAY_MS = 86_400_000;

export type WindowKey = "30d" | "month" | "90d";

export interface RevenueWindow {
  key: WindowKey;
  label: string;
  /** ISO, inclusive. */
  from: string;
  /** ISO, exclusive. */
  to: string;
  priorFrom: string;
  priorTo: string;
}

/** Paid invoices of one client in one currency over a time range (already summed by the reader). */
export interface PaidAggregate {
  clientRef: string | null;
  currency: string;
  totalMinor: number;
  invoices: number;
}

export interface ClientInfo {
  clientRef: string;
  name: string;
  ownerUserId: string | null;
}

export interface MemberInfo {
  userId: string;
  role: string | null;
}

export interface CurrencyTotal {
  currency: string;
  totalMinor: number;
  invoices: number;
}

export interface ClientLine {
  clientRef: string;
  name: string;
  zarMinor: number;
  otherCurrencies: CurrencyTotal[];
  closerUserId: string | null;
}

/** Tokens, runs and cents of a set of (person, project) cells. `runs` is a sum of per-person run counts (a run with two people counts once each). */
export interface UsageTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** input + cached input + output. */
  tokens: number;
  runs: number;
  /** Billed LLM cents. External spend has no project cut and is never in these. */
  billedCents: number;
  /** Flat-plan list price of subscription runs. Not billed, never added to `billedCents`. */
  notionalCents: number;
}

/** Where one person's usage went (Q6, Q12). Managed = the clients whose Account Owner (accountOwnerOf) is this person. */
export interface UsageSplit {
  managedClients: UsageTotals;
  otherClients: UsageTotals;
  noClient: UsageTotals;
  noProject: UsageTotals;
  /** Paid ZAR of the managed clients (the member's revenue). Beside the usage, never added to it. */
  managedRevenueZarMinor: number;
}

export interface Bucket {
  /** Member user id, or `house`. */
  key: string;
  zarMinor: number;
  priorZarMinor: number;
  otherCurrencies: CurrencyTotal[];
  clients: ClientLine[];
  /** Non-adding: revenue of the clients this person closed (first win). Not part of any total. */
  originated: { clients: number; zarMinor: number };
  /** This person's usage by where it went. Null with no cost read, or while the client links are pending. */
  usageSplit?: UsageSplit | null;
}

export interface ProjectLine {
  /** Null = No project. */
  projectId: string | null;
  projectName: string | null;
  /** The project's client, when linked and the links are read; null = No client (or pending). */
  clientRef: string | null;
  clientName: string | null;
  usage: UsageTotals;
  /** Billed LLM in the prior window ("billed LLM only"); null when the window has no prior. */
  priorBilledCents: number | null;
}

export interface CarriedBy {
  /** Null = Unattributed. A former member is listed by id. */
  userId: string | null;
  usage: UsageTotals;
}

export interface CompanyLine {
  clientRef: string;
  name: string;
  /** Who the client's revenue goes to: the Account Owner, or `house`. */
  accountOwner: string;
  /** The client's own paid ZAR in the window. */
  revenueZarMinor: number;
  projectCount: number;
  usage: UsageTotals;
  carriedBy: CarriedBy[];
}

/** One window's usage views, all from one `byUserProject` read. */
export interface WindowUsage {
  byProject: ProjectLine[];
  /** Null while the client links are pending. */
  byCompany: { clients: CompanyLine[]; noClient: UsageTotals; noProject: UsageTotals } | null;
  /** Every cell: Σ byProject = this. */
  total: UsageTotals;
  /** Usage of people who are not active members, and of Unattributed. */
  formerUsage: UsageTotals;
  unattributedUsage: UsageTotals;
  /** Net external (finance) cents of every person: the "External, no project cut" line. */
  externalNoProjectCents: number;
  /** Prior-window billed LLM total over projects; null when unbounded. */
  priorBilledCents: number | null;
}

export interface WindowResult {
  window: RevenueWindow;
  members: Bucket[];
  house: Bucket;
  totalZarMinor: number;
  priorTotalZarMinor: number;
  /** Every non-ZAR currency paid in the window, listed and never summed into the ZAR totals. */
  otherCurrencies: CurrencyTotal[];
  /** Null when this window's cost read failed or there was no usage input. */
  usage?: WindowUsage | null;
}

export interface MemberEconomicsInput {
  now: Date;
  members: MemberInfo[];
  clients: ClientInfo[];
  /** clientRef -> closer user id (first win). */
  closers: Record<string, string>;
  /** Per window key: what was paid in the window and in the prior one. */
  payments: Record<WindowKey, { current: PaidAggregate[]; prior: PaidAggregate[] }>;
  /** The host's `byUserProject` report per window; null for a window whose read failed. Absent: no usage views. */
  usage?: Partial<Record<WindowKey, CostByUserProjectReport | null>>;
  /** Project id -> `company:<id>`, with the reader's flags. Absent is treated as pending. */
  links?: { map: ReadonlyMap<string, string>; pending: boolean; stale: boolean };
}

/** The three windows and the prior one of each, ending at `now` (UTC; the month is the calendar month so far). */
export function revenueWindows(now: Date): RevenueWindow[] {
  const end = now.getTime();
  const iso = (ms: number) => new Date(ms).toISOString();
  const rolling = (key: WindowKey, label: string, days: number): RevenueWindow => ({
    key,
    label,
    from: iso(end - days * DAY_MS),
    to: iso(end),
    priorFrom: iso(end - 2 * days * DAY_MS),
    priorTo: iso(end - days * DAY_MS),
  });
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const priorMonthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1);
  return [
    rolling("30d", "Last 30 days", 30),
    {
      key: "month",
      label: "This month (vs last month)",
      from: iso(monthStart),
      to: iso(end),
      priorFrom: iso(priorMonthStart),
      priorTo: iso(monthStart),
    },
    rolling("90d", "Last 90 days", 90),
  ];
}

/** Where a client's revenue goes: its owner when that person is an active member, else House. */
export function accountOwnerOf(client: ClientInfo | undefined, activeUserIds: ReadonlySet<string>): string {
  if (!client || client.clientRef.startsWith("contact:")) return HOUSE;
  const owner = client.ownerUserId;
  return owner && activeUserIds.has(owner) ? owner : HOUSE;
}

function addCurrency(map: Map<string, CurrencyTotal>, currency: string, totalMinor: number, invoices: number): void {
  const entry = map.get(currency) ?? { currency, totalMinor: 0, invoices: 0 };
  entry.totalMinor += totalMinor;
  entry.invoices += invoices;
  map.set(currency, entry);
}

const sortedCurrencies = (map: Map<string, CurrencyTotal>): CurrencyTotal[] => [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency));

const zeroUsage = (): UsageTotals => ({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, tokens: 0, runs: 0, billedCents: 0, notionalCents: 0 });

type Cell = CostByUserProjectReport["projects"][number];

function addCell(t: UsageTotals, c: Cell): void {
  t.inputTokens += c.inputTokens;
  t.cachedInputTokens += c.cachedInputTokens;
  t.outputTokens += c.outputTokens;
  t.tokens += c.inputTokens + c.cachedInputTokens + c.outputTokens;
  t.runs += c.runCount;
  t.billedCents += c.costCents;
  t.notionalCents += c.notionalCents;
}

const emptySplit = (): UsageSplit => ({ managedClients: zeroUsage(), otherClients: zeroUsage(), noClient: zeroUsage(), noProject: zeroUsage(), managedRevenueZarMinor: 0 });

/** One window's usage views. Pure: every figure comes from the one report. */
function buildWindowUsage(
  report: CostByUserProjectReport,
  ctx: { active: ReadonlySet<string>; clientByRef: Map<string, ClientInfo>; links: NonNullable<MemberEconomicsInput["links"]>; zarByClient: Map<string, number>; splits: Map<string, UsageSplit> },
): WindowUsage {
  const { active, clientByRef, links, zarByClient, splits } = ctx;
  const hidden = links.pending;
  // A project's client: only a linked company that still exists (a deleted or canary client is never in the map, or is unknown here).
  const clientOf = (projectId: string | null): string | null => {
    if (!projectId || hidden) return null;
    const ref = links.map.get(projectId);
    return ref && clientByRef.has(ref) ? ref : null;
  };
  const total = zeroUsage();
  const formerUsage = zeroUsage();
  const unattributedUsage = zeroUsage();
  const projects = new Map<string, ProjectLine>();
  const companies = new Map<string, { line: CompanyLine; carried: Map<string | null, UsageTotals>; projects: Set<string> }>();
  const noClient = zeroUsage();
  const noProject = zeroUsage();
  const lineOf = (projectId: string | null, projectName: string | null): ProjectLine => {
    const key = projectId ?? "";
    let line = projects.get(key);
    if (!line) {
      const clientRef = clientOf(projectId);
      line = { projectId, projectName, clientRef, clientName: clientRef ? (clientByRef.get(clientRef)?.name ?? null) : null, usage: zeroUsage(), priorBilledCents: null };
      projects.set(key, line);
    }
    return line;
  };
  const companyOf = (clientRef: string, revenue: number) => {
    let c = companies.get(clientRef);
    if (!c) {
      const info = clientByRef.get(clientRef)!;
      c = { line: { clientRef, name: info.name, accountOwner: accountOwnerOf(info, active), revenueZarMinor: revenue, projectCount: 0, usage: zeroUsage(), carriedBy: [] }, carried: new Map(), projects: new Set() };
      companies.set(clientRef, c);
    }
    return c;
  };
  for (const cell of report.projects) {
    addCell(total, cell);
    if (cell.userId === null) addCell(unattributedUsage, cell);
    else if (!active.has(cell.userId)) addCell(formerUsage, cell);
    addCell(lineOf(cell.projectId, cell.projectName).usage, cell);
    const clientRef = clientOf(cell.projectId);
    if (cell.projectId === null) addCell(noProject, cell);
    else if (!clientRef) addCell(noClient, cell);
    else {
      const c = companyOf(clientRef, zarByClient.get(clientRef) ?? 0);
      addCell(c.line.usage, cell);
      c.projects.add(cell.projectId);
      let who = c.carried.get(cell.userId);
      if (!who) c.carried.set(cell.userId, (who = zeroUsage()));
      addCell(who, cell);
    }
    // The person's split. Former members and Unattributed own no client, so a client's usage is "other clients" for them.
    const key = cell.userId ?? "";
    let split = splits.get(key);
    if (!split) splits.set(key, (split = emptySplit()));
    if (cell.projectId === null) addCell(split.noProject, cell);
    else if (!clientRef) addCell(split.noClient, cell);
    else if (cell.userId !== null && accountOwnerOf(clientByRef.get(clientRef), active) === cell.userId) addCell(split.managedClients, cell);
    else addCell(split.otherClients, cell);
  }
  let priorBilledCents: number | null = null;
  if (report.projectPrior) {
    priorBilledCents = 0;
    for (const p of report.projectPrior) {
      priorBilledCents += p.costCents;
      const line = lineOf(p.projectId, p.projectName);
      line.priorBilledCents = (line.priorBilledCents ?? 0) + p.costCents;
    }
    for (const line of projects.values()) line.priorBilledCents ??= 0;
  }
  // Clients with revenue but no usage still get a row, so the company view shows who earns without using.
  if (!hidden) for (const [ref, zar] of zarByClient) if (zar > 0 && ref.startsWith("company:") && clientByRef.has(ref)) companyOf(ref, zar);
  const clients = [...companies.values()]
    .map(({ line, carried, projects: ps }) => ({
      ...line,
      projectCount: ps.size,
      carriedBy: [...carried.entries()].map(([userId, usage]) => ({ userId, usage })).sort((a, b) => b.usage.tokens - a.usage.tokens || String(a.userId).localeCompare(String(b.userId))),
    }))
    .sort((a, b) => b.usage.tokens - a.usage.tokens || a.name.localeCompare(b.name));
  return {
    byProject: [...projects.values()].sort((a, b) => b.usage.tokens - a.usage.tokens || (a.projectName ?? "").localeCompare(b.projectName ?? "")),
    byCompany: hidden ? null : { clients, noClient, noProject },
    total,
    formerUsage,
    unattributedUsage,
    externalNoProjectCents: report.members.rows.reduce((s, r) => s + r.externalCostCents, 0),
    priorBilledCents,
  };
}

export function buildMemberEconomics(input: MemberEconomicsInput): { windows: WindowResult[]; linksPending: boolean; linksStale: boolean } {
  const active = new Set(input.members.map((m) => m.userId));
  const clientByRef = new Map(input.clients.map((c) => [c.clientRef, c]));
  const windows = revenueWindows(input.now).map((window): WindowResult => {
    const bucketKeys = [...input.members.map((m) => m.userId), HOUSE];
    const acc = new Map(
      bucketKeys.map((key) => [
        key,
        { zar: 0, prior: 0, other: new Map<string, CurrencyTotal>(), clients: new Map<string, ClientLine>(), originatedClients: new Set<string>(), originatedZar: 0 },
      ]),
    );
    const allOther = new Map<string, CurrencyTotal>();
    const zarByClient = new Map<string, number>();
    let total = 0;
    let priorTotal = 0;

    const bucketOf = (clientRef: string | null) => acc.get(clientRef ? accountOwnerOf(clientByRef.get(clientRef), active) : HOUSE)!;

    for (const row of input.payments[window.key].current) {
      const bucket = bucketOf(row.clientRef);
      const currency = row.currency.toUpperCase();
      const ref = row.clientRef ?? "";
      const info = row.clientRef ? clientByRef.get(row.clientRef) : undefined;
      const line = bucket.clients.get(ref) ?? { clientRef: ref, name: info?.name ?? (ref || "No client"), zarMinor: 0, otherCurrencies: [], closerUserId: input.closers[ref] ?? null };
      bucket.clients.set(ref, line);
      if (currency === BASE_CURRENCY) {
        bucket.zar += row.totalMinor;
        total += row.totalMinor;
        line.zarMinor += row.totalMinor;
        if (row.clientRef) zarByClient.set(row.clientRef, (zarByClient.get(row.clientRef) ?? 0) + row.totalMinor);
      } else {
        addCurrency(bucket.other, currency, row.totalMinor, row.invoices);
        addCurrency(allOther, currency, row.totalMinor, row.invoices);
        const existing = line.otherCurrencies.find((c) => c.currency === currency);
        if (existing) {
          existing.totalMinor += row.totalMinor;
          existing.invoices += row.invoices;
        } else line.otherCurrencies.push({ currency, totalMinor: row.totalMinor, invoices: row.invoices });
      }
      // Originated by: the closer's own bucket, beside the owner's. Never added to a total.
      const closer = row.clientRef ? input.closers[row.clientRef] : undefined;
      if (closer && acc.has(closer) && closer !== HOUSE) {
        const mine = acc.get(closer)!;
        mine.originatedClients.add(ref);
        if (currency === BASE_CURRENCY) mine.originatedZar += row.totalMinor;
      }
    }
    for (const row of input.payments[window.key].prior) {
      if (row.currency.toUpperCase() !== BASE_CURRENCY) continue;
      bucketOf(row.clientRef).prior += row.totalMinor;
      priorTotal += row.totalMinor;
    }

    const links = input.links ?? { map: new Map<string, string>(), pending: true, stale: false };
    const report = input.usage?.[window.key] ?? null;
    const splits = new Map<string, UsageSplit>();
    const usage = report ? buildWindowUsage(report, { active, clientByRef, links, zarByClient, splits }) : null;

    const toBucket = (key: string): Bucket => {
      const a = acc.get(key)!;
      return {
        key,
        zarMinor: a.zar,
        priorZarMinor: a.prior,
        otherCurrencies: sortedCurrencies(a.other),
        clients: [...a.clients.values()].sort((x, y) => y.zarMinor - x.zarMinor || x.name.localeCompare(y.name)),
        originated: { clients: a.originatedClients.size, zarMinor: a.originatedZar },
        usageSplit: usage && !links.pending && key !== HOUSE ? { ...(splits.get(key) ?? emptySplit()), managedRevenueZarMinor: a.zar } : null,
      };
    };
    return {
      window,
      members: input.members.map((m) => toBucket(m.userId)),
      house: toBucket(HOUSE),
      totalZarMinor: total,
      priorTotalZarMinor: priorTotal,
      otherCurrencies: sortedCurrencies(allOther),
      usage,
    };
  });
  const links = input.links;
  return { windows, linksPending: !links || links.pending, linksStale: !!links && links.stale };
}

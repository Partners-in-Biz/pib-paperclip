/**
 * Monthly cost per project (PAR-21483 T2a): pure parts. Report bounds (a closed
 * or a partial month), row assembly, the markdown table and the CSV. No I/O.
 *
 * Two money columns are never added together: the notional token USD of the
 * runs (list price; the flat plan covers it) and the cash spend from the
 * finance ledger. Cash in a currency other than USD stays in its own currency.
 */

export const NOTIONAL_HEADER = "notional, covered by subscription";
export const NOT_YET_ATTRIBUTED = "not yet attributed";
export const NO_PROJECT = "No project";
export const SHARED_PLUGIN_AI = "Shared plugin AI";
/** Studio's finance categories: the only rows that are generations (Q17). */
export const GENERATION_CATEGORIES = ["studio_media", "studio_text"] as const;

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

export interface ReportBounds {
  /** `YYYY-MM`. */
  month: string;
  /** First instant of the month, UTC (inclusive). */
  start: string;
  /** End of the report window (exclusive): the next month's first instant, or `now` for the current month. */
  end: string;
  /** True for the current month: the figures run to `end` only. */
  partial: boolean;
}

/**
 * The window of a report month. A closed month runs to the next month's first instant; the current month runs to
 * `now` and is partial; a future month or a bad value is refused.
 */
export function reportBounds(month: string, now: Date): ReportBounds {
  const raw = String(month ?? "").trim();
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(raw);
  if (!m) throw new Error(`Month must look like 2026-11 (got "${raw.slice(0, 20)}").`);
  const start = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1));
  const next = new Date(Date.UTC(Number(m[1]), Number(m[2]), 1));
  if (start.getTime() > now.getTime()) throw new Error(`${m[1]}-${m[2]} has not started yet: ask for the current or an earlier month.`);
  const partial = next.getTime() > now.getTime();
  return { month: `${m[1]}-${m[2]}`, start: start.toISOString(), end: (partial ? now : next).toISOString(), partial };
}

// ---------------------------------------------------------------------------
// Inputs (one per read) and rows
// ---------------------------------------------------------------------------

/** Runs per project (null: runs with no issue, or an issue with no project). */
export interface RunsByProject {
  projectId: string | null;
  runs: number;
  wallSec: number;
  notionalUsd: number;
}

/** Net cash per bucket, biller and currency. `plugin` is set only on a row with no project. */
export interface CashByBucket {
  projectId: string | null;
  plugin: string | null;
  biller: string;
  currency: string;
  /** Debit minus credit, in cents of `currency`. */
  netCents: number;
}

export interface CountByProject {
  projectId: string | null;
  count: number;
}

export interface ClientLinks {
  /** `company:<crm id>`. */
  clientRef: string;
  name: string;
  projectIds: string[];
}

export interface CostReportInput {
  bounds: ReportBounds;
  projectNames: Map<string, string>;
  runs: RunsByProject[];
  cash: CashByBucket[];
  generations: CountByProject[];
  unknownBilling: CountByProject[];
  /** Null when the CRM links could not be read this time (the report says so; project rows still stand). */
  clients: ClientLinks[] | null;
  clientsNote?: string | null;
}

export type RowKind = "project" | "no_project" | "shared_plugin" | "client";

export interface CostRow {
  kind: RowKind;
  /** Project id, `plugin:<id>` for one plugin's shared AI, `company:<id>` for a client; null for No project and the shared total. */
  key: string | null;
  label: string;
  runs: number;
  agentHours: number;
  notionalUsd: number;
  /** Net cash in USD (USD rows only). */
  cashUsd: number;
  /** Net cash in every other currency, cents per currency (never converted). */
  cashOther: Record<string, number>;
  /** Net cash cents per biller and currency, `biller|CUR`: the CSV breakdown. */
  cashByBiller: Record<string, number>;
  generations: number;
  unknownBilling: number;
}

export interface CostReport {
  month: string;
  partial: boolean;
  start: string;
  end: string;
  /** The table rows: projects (most spend first), No project, Shared plugin AI, then clients. */
  rows: CostRow[];
  /** One row per plugin behind "Shared plugin AI" (the CSV lists these instead of the total). */
  sharedPlugins: CostRow[];
  /** Projects linked to two or more clients: counted on each of their client rows. */
  sharedProjects: Array<{ projectId: string; label: string; clients: string[] }>;
  totals: { runs: number; agentHours: number; notionalUsd: number; cashUsd: number; cashOther: Record<string, number>; generations: number; unknownBilling: number };
  notes: string[];
}

const round = (n: number, places = 2): number => {
  const f = 10 ** places;
  return Math.round((Number.isFinite(n) ? n : 0) * f) / f;
};

function emptyRow(kind: RowKind, key: string | null, label: string): CostRow {
  return { kind, key, label, runs: 0, agentHours: 0, notionalUsd: 0, cashUsd: 0, cashOther: {}, cashByBiller: {}, generations: 0, unknownBilling: 0 };
}

function addCash(row: CostRow, c: CashByBucket): void {
  const currency = (c.currency || "USD").toUpperCase();
  if (currency === "USD") row.cashUsd += c.netCents / 100;
  else row.cashOther[currency] = (row.cashOther[currency] ?? 0) + c.netCents;
  const k = `${c.biller || "unknown"}|${currency}`;
  row.cashByBiller[k] = (row.cashByBiller[k] ?? 0) + c.netCents;
}

function addInto(target: CostRow, source: CostRow): void {
  target.runs += source.runs;
  target.agentHours += source.agentHours;
  target.notionalUsd += source.notionalUsd;
  target.cashUsd += source.cashUsd;
  for (const [cur, cents] of Object.entries(source.cashOther)) target.cashOther[cur] = (target.cashOther[cur] ?? 0) + cents;
  for (const [k, cents] of Object.entries(source.cashByBiller)) target.cashByBiller[k] = (target.cashByBiller[k] ?? 0) + cents;
  target.generations += source.generations;
  target.unknownBilling += source.unknownBilling;
}

function finish(row: CostRow): CostRow {
  const cashOther: Record<string, number> = {};
  for (const [cur, cents] of Object.entries(row.cashOther).sort(([a], [b]) => a.localeCompare(b))) if (round(cents, 4) !== 0) cashOther[cur] = round(cents, 4);
  const cashByBiller: Record<string, number> = {};
  for (const [k, cents] of Object.entries(row.cashByBiller).sort(([a], [b]) => a.localeCompare(b))) if (round(cents, 4) !== 0) cashByBiller[k] = round(cents, 4);
  return { ...row, agentHours: round(row.agentHours), notionalUsd: round(row.notionalUsd), cashUsd: round(row.cashUsd), cashOther, cashByBiller };
}

const isEmpty = (r: CostRow): boolean =>
  r.runs === 0 && r.notionalUsd === 0 && r.cashUsd === 0 && Object.keys(r.cashOther).length === 0 && r.generations === 0 && r.unknownBilling === 0;

/** Assemble the report from the four reads, the project names and the client links. */
export function costReport(input: CostReportInput): CostReport {
  const projects = new Map<string, CostRow>();
  const noProject = emptyRow("no_project", null, NO_PROJECT);
  const plugins = new Map<string, CostRow>();
  const project = (id: string | null): CostRow => {
    if (!id) return noProject;
    let row = projects.get(id);
    if (!row) projects.set(id, (row = emptyRow("project", id, input.projectNames.get(id) ?? `Project ${id.slice(0, 8)} (name not readable)`)));
    return row;
  };

  for (const r of input.runs) {
    const row = project(r.projectId);
    row.runs += r.runs;
    row.agentHours += r.wallSec / 3600;
    row.notionalUsd += r.notionalUsd;
  }
  for (const c of input.cash) {
    if (!c.projectId && c.plugin) {
      let row = plugins.get(c.plugin);
      if (!row) plugins.set(c.plugin, (row = emptyRow("shared_plugin", `plugin:${c.plugin}`, `${SHARED_PLUGIN_AI}: ${c.plugin}`)));
      addCash(row, c);
    } else addCash(project(c.projectId), c);
  }
  for (const g of input.generations) project(g.projectId).generations += g.count;
  for (const u of input.unknownBilling) project(u.projectId).unknownBilling += u.count;

  const projectRows = [...projects.values()].map(finish).filter((r) => !isEmpty(r));
  projectRows.sort((a, b) => b.cashUsd + b.notionalUsd - (a.cashUsd + a.notionalUsd) || b.agentHours - a.agentHours || a.label.localeCompare(b.label));
  const sharedPlugins = [...plugins.values()].map(finish).filter((r) => !isEmpty(r)).sort((a, b) => a.label.localeCompare(b.label));
  const shared = emptyRow("shared_plugin", null, SHARED_PLUGIN_AI);
  for (const p of sharedPlugins) addInto(shared, p);

  // Clients: the sum of each CRM company's linked projects that had any figure this month.
  const byId = new Map(projectRows.map((r) => [r.key!, r]));
  const linkedBy = new Map<string, string[]>();
  const clientRows: CostRow[] = [];
  for (const client of input.clients ?? []) {
    const row = emptyRow("client", client.clientRef, client.name || client.clientRef);
    for (const id of new Set(client.projectIds)) {
      const p = byId.get(id);
      if (!p) continue;
      addInto(row, p);
      linkedBy.set(id, [...(linkedBy.get(id) ?? []), row.label]);
    }
    const done = finish(row);
    if (!isEmpty(done)) clientRows.push(done);
  }
  clientRows.sort((a, b) => b.cashUsd + b.notionalUsd - (a.cashUsd + a.notionalUsd) || a.label.localeCompare(b.label));
  const sharedProjects = [...linkedBy.entries()]
    .filter(([, names]) => names.length > 1)
    .map(([projectId, clients]) => ({ projectId, label: byId.get(projectId)!.label, clients: [...clients].sort() }));

  const rows = [...projectRows];
  const np = finish(noProject);
  if (!isEmpty(np)) rows.push(np);
  const sp = finish(shared);
  if (!isEmpty(sp)) rows.push(sp);
  rows.push(...clientRows);

  // Totals over projects, No project and Shared plugin AI only: a client row repeats its projects.
  const total = emptyRow("project", null, "Total");
  for (const r of rows) if (r.kind !== "client") addInto(total, r);
  const t = finish(total);

  const notes = [
    `Agent hours: run wall-clock time (finished minus started) of runs started in the window, by the project of the run's issue. Runs with no issue or no project are on "${NO_PROJECT}".`,
    `"${NOTIONAL_HEADER}" is the token cost of the runs at API list price; the subscription covers it. It is never added to cash.`,
    "Cash: the company's finance ledger, debits minus credits. Provider-wide cost imports are left out (no project, and they would count the same spend twice). A currency other than USD stays in its own currency and is never added to USD.",
    "Generations: distinct Studio generations whose net spend in the window is above 0; a fully refunded one counts 0. Voice, telephony and Decisions spend is cash, not generations.",
    "Unknown billing: cost events with billing type unknown. They are counted; no price is invented.",
    `"${SHARED_PLUGIN_AI}": plugin AI spend with no project (one row per plugin in the CSV).`,
    `Client rows add up each CRM company's linked projects; they repeat project figures and are not in the totals. Client media spend (pass-through): ${NOT_YET_ATTRIBUTED}.`,
  ];
  if (input.clients === null) notes.push(`Client rows not read this time${input.clientsNote ? ` (${input.clientsNote})` : ""}; run the report again.`);
  for (const s of sharedProjects) notes.push(`${s.label} is linked to ${s.clients.length} clients (${s.clients.join(", ")}) and counted on each.`);

  return {
    month: input.bounds.month,
    partial: input.bounds.partial,
    start: input.bounds.start,
    end: input.bounds.end,
    rows,
    sharedPlugins,
    sharedProjects,
    totals: { runs: t.runs, agentHours: t.agentHours, notionalUsd: t.notionalUsd, cashUsd: t.cashUsd, cashOther: t.cashOther, generations: t.generations, unknownBilling: t.unknownBilling },
    notes,
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export const COST_COLUMNS = ["Row", "Agent hours", "Runs", NOTIONAL_HEADER, "Cash AI and generations (USD)", "Cash, other currencies", "Generations", "Unknown billing", "Client media spend (pass-through)"] as const;

const usd = (n: number): string => `$${n.toFixed(2)}`;
const other = (byCur: Record<string, number>): string =>
  Object.entries(byCur)
    .map(([cur, cents]) => `${cur} ${(cents / 100).toFixed(2)}`)
    .join("; ");
const cell = (s: string): string => s.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");

export function reportTitle(r: Pick<CostReport, "month" | "partial" | "end">): string {
  return `Project cost report ${r.month}${r.partial ? ` (partial, to ${r.end})` : ""}`;
}

export function costReportMarkdown(r: CostReport): string {
  const line = (cols: string[]) => `| ${cols.join(" | ")} |`;
  const body = r.rows.map((row) =>
    line([
      cell(row.kind === "client" ? `Client: ${row.label}` : row.label),
      row.agentHours.toFixed(2),
      String(row.runs),
      usd(row.notionalUsd),
      usd(row.cashUsd),
      other(row.cashOther) || "-",
      String(row.generations),
      String(row.unknownBilling),
      row.kind === "client" ? NOT_YET_ATTRIBUTED : "-",
    ]),
  );
  const t = r.totals;
  const totals = line(["**Total (projects, No project, Shared plugin AI)**", t.agentHours.toFixed(2), String(t.runs), usd(t.notionalUsd), usd(t.cashUsd), other(t.cashOther) || "-", String(t.generations), String(t.unknownBilling), "-"]);
  return [
    `## ${reportTitle(r)}`,
    "",
    `Window: ${r.start} to ${r.end} (UTC).`,
    "",
    line([...COST_COLUMNS]),
    line(COST_COLUMNS.map(() => "---")),
    ...(body.length ? body : [line(["(no runs or spend in this window)", "", "", "", "", "", "", "", ""])]),
    totals,
    "",
    ...r.notes.map((n) => `- ${n}`),
  ].join("\n");
}

export const CSV_HEADER = ["row_kind", "row_key", "label", "agent_hours", "runs", NOTIONAL_HEADER, "cash_usd", "cash_other_currencies", "cash_by_biller", "generations", "unknown_billing", "client_media_spend"] as const;

/** Quote a CSV field; a leading = + - @ gets a ' so a spreadsheet never runs a name as a formula. */
export function csvField(value: string | number): string {
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The CSV: every table row except "Shared plugin AI", which is split into one row per plugin. */
export function costReportCsv(r: CostReport): string {
  const biller = (m: Record<string, number>) =>
    Object.entries(m)
      .map(([k, cents]) => {
        const [b, cur] = k.split("|");
        return `${b} ${cur} ${(cents / 100).toFixed(2)}`;
      })
      .join("; ");
  const out = (row: CostRow) =>
    [row.kind, row.key ?? "", row.label, row.agentHours.toFixed(2), row.runs, row.notionalUsd.toFixed(2), row.cashUsd.toFixed(2), other(row.cashOther), biller(row.cashByBiller), row.generations, row.unknownBilling, row.kind === "client" ? NOT_YET_ATTRIBUTED : ""].map(csvField).join(",");
  const lines = [CSV_HEADER.map(csvField).join(",")];
  for (const row of r.rows) {
    if (row.kind === "shared_plugin") lines.push(...r.sharedPlugins.map(out));
    else lines.push(out(row));
  }
  return `${lines.join("\r\n")}\r\n`;
}

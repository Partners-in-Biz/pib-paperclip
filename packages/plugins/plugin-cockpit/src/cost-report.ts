/**
 * Monthly cost per project (PAR-21483 T2a), read side. Four month-bounded reads,
 * each scoped by `company_id` (the host has no row guard on core tables: the
 * `WHERE company_id = $1` here, and on every `issues` join, is the tenant fence):
 *
 * - runs: `heartbeat_runs` by the project of the run's issue (agent hours, runs, notional USD);
 * - cash: `finance_events` debit minus credit by project (else the issue's project), biller and currency;
 * - generations: distinct Studio `generationId` with net spend above 0 (Q17);
 * - unknown billing: `cost_events` with `billing_type = 'unknown'`;
 * - ad spend: the Cockpit's own `client_ad_spend` copy of Paid ads' daily spend (`ad-spend.ts`), by scope (T6).
 *
 * No query selects a per-person column (`responsible_user_id`, `agent_id`, `description`): the report holds
 * company-level figures only (plan Q14). Assembly and rendering are in `cost-report-model.ts`.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { crmClients } from "./clients.js";
import { readLinks } from "./client-cost.js";
import { readAdSpend } from "./ad-spend.js";
import {
  GENERATION_CATEGORIES,
  adSpendDays,
  costReport,
  costReportCsv,
  costReportMarkdown,
  reportBounds,
  type AdSpendByScope,
  type CashByBucket,
  type ClientLinks,
  type CostReport,
  type CountByProject,
  type ReportBounds,
  type RunsByProject,
} from "./cost-report-model.js";
import type { Env } from "./env.js";
import { message } from "./env.js";
import { usage } from "./measure.js";

type Raw = Record<string, unknown>;

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const text = (v: unknown): string | null => (v == null || v === "" ? null : String(v));

/** Signed amount of a finance row: a credit (refund) takes away. */
const NET = `CASE WHEN fe.direction = 'credit' THEN -fe.amount_cents ELSE fe.amount_cents END`;
/** Rows that are spend: not the provider-wide import (host totals skip it too), not a prepaid-balance top-up. */
const SPEND = `(fe.metadata_json ->> 'source') IS DISTINCT FROM 'provider_cost_report' AND fe.event_kind NOT IN ('credit_purchase', 'credit_refund')`;
/** The row's project, else its issue's project (Voice sets only `issueId`). */
const FE_PROJECT = `coalesce(fe.project_id, i.project_id)`;
const FE_FROM = `public.finance_events fe LEFT JOIN public.issues i ON i.id = fe.issue_id AND i.company_id = $1::uuid
  WHERE fe.company_id = $1::uuid AND fe.occurred_at >= $2::timestamptz AND fe.occurred_at < $3::timestamptz AND ${SPEND}`;

/** The report's SQL, exported so a test can check that no per-person column is read. `$1` company, `$2` start, `$3` end. */
export const COST_REPORT_SQL = {
  runs: `SELECT i.project_id::text AS project_id, count(*)::text AS runs,
      coalesce(sum(CASE WHEN r.finished_at IS NOT NULL AND r.finished_at >= r.started_at THEN EXTRACT(EPOCH FROM (r.finished_at - r.started_at))::double precision END), 0)::text AS wall_sec,
      coalesce(sum(${usage("costUsd")}), 0)::text AS usd
    FROM public.heartbeat_runs r LEFT JOIN public.issues i ON i.id = r.issue_id AND i.company_id = $1::uuid
    WHERE r.company_id = $1::uuid AND r.started_at >= $2::timestamptz AND r.started_at < $3::timestamptz
    GROUP BY i.project_id`,
  cash: `SELECT ${FE_PROJECT}::text AS project_id,
      CASE WHEN ${FE_PROJECT} IS NULL THEN nullif(fe.metadata_json ->> 'plugin', '') END AS plugin,
      fe.biller, upper(fe.currency) AS currency, sum(${NET})::text AS net_cents
    FROM ${FE_FROM}
    GROUP BY 1, 2, 3, 4`,
  generations: `SELECT g.project_id, count(*)::text AS n FROM (
      SELECT ${FE_PROJECT}::text AS project_id, fe.metadata_json ->> 'generationId' AS generation_id, sum(${NET}) AS net
        FROM ${FE_FROM} AND fe.metadata_json ->> 'category' IN (${GENERATION_CATEGORIES.map((c) => `'${c}'`).join(", ")}) AND fe.metadata_json ->> 'generationId' IS NOT NULL
       GROUP BY 1, 2) g
    WHERE g.net > 0 GROUP BY g.project_id`,
  unknownBilling: `SELECT coalesce(ce.project_id, i.project_id)::text AS project_id, count(*)::text AS n
    FROM public.cost_events ce LEFT JOIN public.issues i ON i.id = ce.issue_id AND i.company_id = $1::uuid
    WHERE ce.company_id = $1::uuid AND ce.billing_type = 'unknown' AND ce.occurred_at >= $2::timestamptz AND ce.occurred_at < $3::timestamptz
    GROUP BY 1`,
  projects: `SELECT id::text AS id, name FROM public.projects WHERE company_id = $1::uuid`,
} as const;

export interface CostReportReads {
  runs: RunsByProject[];
  cash: CashByBucket[];
  generations: CountByProject[];
  unknownBilling: CountByProject[];
  projectNames: Map<string, string>;
}

/** The four month reads and the project names, in parallel. */
export async function readCostMonth(ctx: PluginContext, companyId: string, bounds: ReportBounds): Promise<CostReportReads> {
  const p = [companyId, bounds.start, bounds.end];
  const [runs, cash, generations, unknown, projects] = await Promise.all([
    ctx.db.query<Raw>(COST_REPORT_SQL.runs, p),
    ctx.db.query<Raw>(COST_REPORT_SQL.cash, p),
    ctx.db.query<Raw>(COST_REPORT_SQL.generations, p),
    ctx.db.query<Raw>(COST_REPORT_SQL.unknownBilling, p),
    ctx.db.query<Raw>(COST_REPORT_SQL.projects, [companyId]),
  ]);
  return {
    runs: runs.map((r) => ({ projectId: text(r.project_id), runs: num(r.runs), wallSec: num(r.wall_sec), notionalUsd: num(r.usd) })),
    cash: cash.map((r) => ({ projectId: text(r.project_id), plugin: text(r.plugin), biller: String(r.biller ?? "unknown"), currency: String(r.currency ?? "USD"), netCents: num(r.net_cents) })),
    generations: generations.map((r) => ({ projectId: text(r.project_id), count: num(r.n) })),
    unknownBilling: unknown.map((r) => ({ projectId: text(r.project_id), count: num(r.n) })),
    projectNames: new Map(projects.map((r) => [String(r.id), String(r.name ?? "")])),
  };
}

/** Each CRM company's linked projects. Null, with the reason, when they cannot be read this time. */
async function readClientLinks(env: Env, companyId: string): Promise<{ clients: ClientLinks[] | null; note: string | null }> {
  try {
    const companies = (await crmClients(env.ctx, companyId, 500)).filter((c) => c.kind === "company");
    const links = await readLinks(env, companyId, companies);
    return { clients: companies.map((c) => ({ clientRef: `company:${c.id}`, name: c.name, projectIds: links.get(c.id) ?? [] })), note: null };
  } catch (error) {
    env.ctx.logger.info("Cockpit cost report client links failed", { companyId, error: message(error) });
    return { clients: null, note: message(error).slice(0, 200) };
  }
}

/** Ad spend per Paid-ads scope in the window. Null, with the reason, when it cannot be read this time. */
async function readAdSpendFor(env: Env, companyId: string, bounds: ReportBounds): Promise<{ adSpend: AdSpendByScope[] | null; note: string | null }> {
  try {
    const days = adSpendDays(bounds);
    return { adSpend: await readAdSpend(env.ctx, companyId, days.from, days.to), note: null };
  } catch (error) {
    env.ctx.logger.info("Cockpit cost report ad spend failed", { companyId, error: message(error) });
    return { adSpend: null, note: message(error).slice(0, 200) };
  }
}

export interface CostReportResult {
  report: CostReport;
  markdown: string;
  csv: string;
  elapsedMs: number;
}

/** The `project-cost-report` tool: one company's report for a closed month, or the current month as a partial. */
export async function projectCostReport(env: Env, companyId: string, month: string): Promise<CostReportResult> {
  const started = Date.now();
  const bounds = reportBounds(month, env.now());
  const [reads, links, ads] = await Promise.all([readCostMonth(env.ctx, companyId, bounds), readClientLinks(env, companyId), readAdSpendFor(env, companyId, bounds)]);
  const report = costReport({ bounds, ...reads, clients: links.clients, clientsNote: links.note, adSpend: ads.adSpend, adSpendNote: ads.note });
  return { report, markdown: costReportMarkdown(report), csv: costReportCsv(report), elapsedMs: Date.now() - started };
}

/**
 * The monthly project cost report (PAR-21588): the 1st of each month, for `previousMonth(now)`, one Operator issue per
 * company-month (no project, so it stays company-level) and the CSV on the company Drive. Same shape as
 * `runVerificationReport`.
 */
import { configSaved, createWorkIssue, driveSave } from "@partnersinbiz/pib-plugin-kit";
import { projectCostReport } from "./cost-report.js";
import { ORIGIN, ORIGIN_ID } from "./constants.js";
import { listRoles } from "./db.js";
import type { Env } from "./env.js";
import { message, throwIfEveryCompanyFailed } from "./env.js";
import { previousMonth } from "./verification-month-model.js";

/** Below the job's own budget: a slow Drive gives "not saved", not a failed report. */
const COST_CSV_ACK_TIMEOUT_MS = 20_000;

/** `YYYY-MM-DD Project cost report YYYY-MM v1.csv`: the CRM's `NAME_PATTERN` is anchored on the date and the version. */
export function costCsvName(now: Date, month: string): string {
  return `${now.toISOString().slice(0, 10)} Project cost report ${month} v1.csv`;
}

export type CostReportAction = { action: "opened" | "updated"; issueId: string } | { action: "no_operator"; issueId: null };

/** One company's report for a closed month: one issue per company-month; a rerun updates its description. */
export async function runCostReport(env: Env, companyId: string, operatorAgentId: string | null, month = previousMonth(env.now()), ackTimeoutMs = COST_CSV_ACK_TIMEOUT_MS): Promise<CostReportAction> {
  if (!operatorAgentId) return { action: "no_operator", issueId: null };
  const report = await projectCostReport(env, companyId, month);
  // A Drive that does not answer never fails the report: the issue says the CSV was not saved.
  const saved = await driveSave(env.ctx, {
    companyId,
    kind: "company",
    name: costCsvName(env.now(), month),
    mimeType: "text/csv",
    bytes: Buffer.from(report.csv, "utf8"),
    subfolder: "04 Reports",
    ownWork: true,
    timeoutMs: ackTimeoutMs,
  });
  const csvLine = saved.status === "saved" ? `CSV on Drive: ${saved.url}` : `CSV not saved to Drive (${saved.status === "failed" ? saved.reason : "no answer"}); the next run saves it.`;
  if (saved.status !== "saved") env.ctx.logger.info("Cost report CSV not saved", { companyId, month, status: saved.status });
  const body = `${report.markdown}\n\n${csvLine}`;
  const originId = `${ORIGIN_ID.costMonth}${companyId}:${month}`;
  const found = (await env.ctx.issues.list({ companyId, originKind: ORIGIN.costMonth as `plugin:${string}`, limit: 200 })) as unknown as Array<{ id: string; originId?: string | null }>;
  const existing = found.find((i) => i.originId === originId);
  if (existing) {
    await env.ctx.issues.update(existing.id, { description: body }, companyId);
    return { action: "updated", issueId: existing.id };
  }
  const issue = await createWorkIssue(env.ctx, {
    companyId,
    title: `Project cost report ${month}`,
    description: body,
    priority: "low",
    originKind: ORIGIN.costMonth as `plugin:${string}`,
    originId,
    assigneeAgentId: operatorAgentId,
    wakeReason: "Monthly project cost report",
  });
  return { action: "opened", issueId: issue.id };
}

/** Monthly job: every company with an Operator role. A company that fails is logged and skipped; all failing throws. */
export async function costReportMonthReports(env: Env): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  let tried = 0;
  for (const row of await listRoles(env.ctx)) {
    if (!row.operatorAgentId) {
      counts.no_operator = (counts.no_operator ?? 0) + 1;
      continue;
    }
    if (!(await configSaved(env.ctx, row.companyId))) continue;
    tried += 1;
    let key: string;
    try {
      key = (await runCostReport(env, row.companyId, row.operatorAgentId)).action;
    } catch (error) {
      key = "failed";
      env.ctx.logger.info("Cost report failed for a company", { companyId: row.companyId, error: message(error) });
    }
    counts[key] = (counts[key] ?? 0) + 1;
  }
  throwIfEveryCompanyFailed("The cost report", tried, counts.failed ?? 0);
  return counts;
}

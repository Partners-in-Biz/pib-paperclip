/** SQL for the seven-day verdict (tables of migration 016). A verdict is written once; nothing here updates or deletes one. */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { briefRow, type BriefRow } from "./briefs-db.js";
import { dayOf, isoTime } from "./dates.js";
import { table } from "./db.js";
import { toInt, toNum } from "./money.js";
import type { Verdict } from "./verdict-rules.js";

type Raw = Record<string, unknown>;
const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

export interface VerdictRun {
  status: "open" | "judging" | "done";
  claimedAt: string | null;
  failedSince: string | null;
  failedOn: string | null;
  failedDays: number;
  issueId: string | null;
  learningId: string | null;
}

/** A brief that has its campaign, with both ids present. */
export type BuiltBrief = BriefRow & { account_id: string; campaign_external_id: string };

/** The account's briefs with a campaign that has no finished verdict run. A campaign not made from a brief is never here. */
export async function briefsToJudge(ctx: PluginContext, companyId: string, accountId: string): Promise<BuiltBrief[]> {
  const rows = await ctx.db.query<Raw>(
    `SELECT b.* FROM ${table(ctx, "ad_briefs")} b WHERE b.company_id = $1 AND b.account_id = $2 AND b.status = 'built' AND b.campaign_external_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM ${table(ctx, "ad_verdict_runs")} r WHERE r.brief_id = b.id AND r.status = 'done') ORDER BY b.created_at, b.id`,
    [companyId, accountId],
  );
  return rows.map((r) => briefRow(r) as BuiltBrief);
}

/** The brief's run, made when it is not there yet. */
export async function verdictRun(ctx: PluginContext, companyId: string, brief: BuiltBrief): Promise<VerdictRun> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "ad_verdict_runs")} (brief_id, company_id, scope_key, account_id, campaign_external_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [brief.id, companyId, brief.scope_key, brief.account_id, brief.campaign_external_id],
  );
  const [r] = await ctx.db.query<Raw>(`SELECT * FROM ${table(ctx, "ad_verdict_runs")} WHERE company_id = $1 AND brief_id = $2`, [companyId, brief.id]);
  return {
    status: r!.status as VerdictRun["status"],
    claimedAt: isoTime(r!.claimed_at),
    failedSince: dayOf(r!.failed_since),
    failedOn: dayOf(r!.failed_on),
    failedDays: toInt(r!.failed_days),
    issueId: text(r!.issue_id),
    learningId: text(r!.learning_id),
  };
}

/** Takes the run for judging. False when another sync has it (and had it after `staleBefore`) or it is finished. */
export async function claimVerdictRun(ctx: PluginContext, companyId: string, briefId: string, at: string, staleBefore: string): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "ad_verdict_runs")} SET status = 'judging', claimed_at = $3::timestamptz WHERE company_id = $1 AND brief_id = $2 AND (status = 'open' OR (status = 'judging' AND claimed_at < $4::timestamptz))`,
    [companyId, briefId, at, staleBefore],
  );
  return res.rowCount > 0;
}

/** Gives a claimed run back after an error, so the next sync finishes it. */
export async function releaseVerdictRun(ctx: PluginContext, companyId: string, briefId: string, claimedAt: string): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "ad_verdict_runs")} SET status = 'open' WHERE company_id = $1 AND brief_id = $2 AND status = 'judging' AND claimed_at = $3::timestamptz`, [companyId, briefId, claimedAt]);
}

export async function finishVerdictRun(ctx: PluginContext, companyId: string, briefId: string, result: { issueId: string | null; learningId: string | null; at: string }): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "ad_verdict_runs")} SET status = 'done', issue_id = $3::text, learning_id = $4::text, finished_at = $5::timestamptz WHERE company_id = $1 AND brief_id = $2`,
    [companyId, briefId, result.issueId, result.learningId, result.at],
  );
}

/** Counts a day on which the ad read was no good (once per day), and returns the run with it. */
export async function noteFailedRead(ctx: PluginContext, companyId: string, brief: BuiltBrief, day: string, error: string): Promise<VerdictRun> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "ad_verdict_runs")} SET failed_days = failed_days + (CASE WHEN failed_on IS NULL OR failed_on < $3::date THEN 1 ELSE 0 END), failed_since = COALESCE(failed_since, $4::date), failed_on = $5::date, last_error = $6
     WHERE company_id = $1 AND brief_id = $2`,
    [companyId, brief.id, day, day, day, error.slice(0, 400)],
  );
  return verdictRun(ctx, companyId, brief);
}

export async function noteGoodRead(ctx: PluginContext, companyId: string, briefId: string): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "ad_verdict_runs")} SET failed_days = 0, failed_since = NULL, failed_on = NULL, last_error = NULL WHERE company_id = $1 AND brief_id = $2 AND failed_days > 0`, [companyId, briefId]);
}

/** The days this campaign spent on, from the campaign-level numbers, oldest first. */
export async function campaignSpendDays(ctx: PluginContext, companyId: string, accountId: string, campaignExternalId: string): Promise<string[]> {
  const rows = await ctx.db.query<Raw>(`SELECT day::text AS day FROM ${table(ctx, "daily")} WHERE company_id = $1 AND account_id = $2 AND campaign_external_id = $3 AND spend_minor > 0 ORDER BY day`, [companyId, accountId, campaignExternalId]);
  return rows.map((r) => dayOf(r.day)!);
}

/** The names the last sync gave these ads. */
export async function adNames(ctx: PluginContext, companyId: string, accountId: string, adIds: string[]): Promise<Map<string, string>> {
  if (adIds.length === 0) return new Map();
  const rows = await ctx.db.query<Raw>(`SELECT external_id, name FROM ${table(ctx, "ads")} WHERE company_id = $1 AND account_id = $2 AND external_id IN (${adIds.map((_, i) => `$${i + 3}`).join(", ")})`, [companyId, accountId, ...adIds]);
  return new Map(rows.map((r) => [String(r.external_id), String(r.name)]));
}

export interface StoredVerdict {
  adExternalId: string;
  adName: string;
  windowStart: string;
  windowEnd: string;
  event: string;
  verdict: Verdict;
  winner: boolean;
  reason: string;
  spendMinor: number;
  impressions: number;
  clicks: number;
  /** Null when the event has no mapping in Meta's answer. */
  leads: number | null;
  costPerLeadMinor: number | null;
  frequency: number;
  currency: string;
}

/** Writes all of a campaign's verdicts in one statement, so a stop never leaves half a campaign judged. */
export async function insertVerdicts(ctx: PluginContext, companyId: string, brief: BuiltBrief, verdicts: StoredVerdict[]): Promise<void> {
  if (verdicts.length === 0) return;
  const types = ["text", "text", "text", "text", "text", "text", "text", "text", "date", "date", "text", "text", "boolean", "text", "bigint", "bigint", "bigint", "numeric", "bigint", "numeric", "text"];
  const params: unknown[] = [];
  const values = verdicts.map((v) => {
    const row = [randomUUID(), companyId, brief.scope_key, brief.id, brief.account_id, brief.campaign_external_id, v.adExternalId, v.adName, v.windowStart, v.windowEnd, v.event, v.verdict, v.winner, v.reason, v.spendMinor, v.impressions, v.clicks, v.leads, v.costPerLeadMinor, v.frequency, v.currency];
    return `(${row.map((value, i) => `$${params.push(value)}::${types[i]}`).join(", ")})`;
  });
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "ad_verdicts")} (id, company_id, scope_key, brief_id, account_id, campaign_external_id, ad_external_id, ad_name, window_start, window_end, event, verdict, winner, reason, spend_minor, impressions, clicks, leads, cost_per_lead_minor, frequency, currency)
     VALUES ${values.join(", ")} ON CONFLICT DO NOTHING`,
    params,
  );
}

/** A brief's verdicts, winner first. */
export async function verdictsOfBrief(ctx: PluginContext, companyId: string, brief: Pick<BriefRow, "id" | "scope_key">): Promise<StoredVerdict[]> {
  const rows = await ctx.db.query<Raw>(
    `SELECT ad_external_id, ad_name, window_start::text AS window_start, window_end::text AS window_end, event, verdict, winner, reason, spend_minor, impressions, clicks, leads, cost_per_lead_minor, frequency, currency
     FROM ${table(ctx, "ad_verdicts")} WHERE company_id = $1 AND scope_key = $2 AND brief_id = $3 ORDER BY winner DESC, ad_name, ad_external_id`,
    [companyId, brief.scope_key, brief.id],
  );
  return rows.map((r) => ({
    adExternalId: String(r.ad_external_id),
    adName: String(r.ad_name),
    windowStart: dayOf(r.window_start)!,
    windowEnd: dayOf(r.window_end)!,
    event: String(r.event),
    verdict: r.verdict as Verdict,
    winner: r.winner === true,
    reason: String(r.reason),
    spendMinor: toInt(r.spend_minor),
    impressions: toInt(r.impressions),
    clicks: toInt(r.clicks),
    leads: r.leads === null ? null : toNum(r.leads),
    costPerLeadMinor: r.cost_per_lead_minor === null ? null : toInt(r.cost_per_lead_minor),
    frequency: toNum(r.frequency),
    currency: String(r.currency),
  }));
}

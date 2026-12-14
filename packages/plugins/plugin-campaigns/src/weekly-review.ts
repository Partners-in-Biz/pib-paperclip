/**
 * The weekly Campaign review issue (plan PAR-9192 rev. 2, 5.3, Stage 5a).
 *
 * One issue per scope (PiB's own work, or one client) per ISO week, for the Campaigns agent, and only when the scope has
 * a running campaign (active, in Safe or Auto). It lists each running campaign with its numbers and the open Growth
 * proposals. It is never the Growth approval issue: nothing is decided on it; proposals are decided where they are.
 *
 * Idempotent on origin id `campaign-review:<scope>:<isoWeek>`; the week is UTC, as the Growth Lab counts it.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { CAMPAIGN_MODE_LABELS, isModuleEnabled, isoWeek, type ClientScope, type KitChange, type KitExperiment } from "@partnersinbiz/pib-plugin-kit";
import { inlineData } from "@partnersinbiz/pib-plugin-kit/handoff";
import { listCampaigns, stepEventStats, table } from "./db.js";
import { campaignScope, type CampaignDraft } from "./domain.js";
import { CAMPAIGNS_CHANNEL } from "./growth-adapter.js";
import { campaignsGrowthStore } from "./growth-host.js";
import { campaignAssignee, openIssueOnce } from "./mail.js";
import { PLUGIN_ID } from "./namespace.js";
import { projectForCampaign } from "./projects.js";

export const REVIEW_ORIGIN_PREFIX = "campaign-review:";

/** `own`, or `company:<id>` / `contact:<id>`. */
export const scopeKey = (scope: ClientScope): string => (scope ? `${scope.kind}:${scope.id}` : "own");
export const reviewOrigin = (scope: ClientScope, week: string): string => `${REVIEW_ORIGIN_PREFIX}${scopeKey(scope)}:${week}`;

/** Running means active and in Safe or Auto (a paused, finished or Off campaign has nothing to review). */
export const isRunning = (c: Pick<CampaignDraft, "status" | "autopilotMode">): boolean => c.status === "active" && (c.autopilotMode === "safe" || c.autopilotMode === "full");

interface Line {
  campaign: CampaignDraft;
  sent: number;
  replies: number;
  bounces: number;
  complaints: number;
  unsubscribes: number;
}

async function numbers(ctx: PluginContext, campaign: CampaignDraft): Promise<Line> {
  const line: Line = { campaign, sent: 0, replies: 0, bounces: 0, complaints: 0, unsubscribes: 0 };
  for (const s of await stepEventStats(ctx, campaign.id)) {
    line.sent += s.sent;
    line.replies += s.replies;
    line.bounces += s.bounces;
    line.complaints += s.complaints;
    line.unsubscribes += s.unsubscribes;
  }
  return line;
}

const rate = (n: number, of: number) => (of > 0 ? `${Math.round((n / of) * 1000) / 10}%` : "n/a");

export function reviewDescription(label: string, week: string, lines: Line[], experiments: Array<Pick<KitExperiment, "hypothesis" | "id">>, changes: Array<Pick<KitChange, "diff" | "id">>): string {
  const out = [
    `Weekly Campaign review for ${inlineData(label)}, week ${week} (UTC). This issue only lists what is running; nothing is decided here.`,
    "",
    "## Running campaigns",
  ];
  for (const l of lines) {
    out.push(
      `- ${inlineData(l.campaign.name)} (${CAMPAIGN_MODE_LABELS[l.campaign.autopilotMode ?? "safe"]}, ${inlineData(l.campaign.id)}): ${l.sent} sent · ${l.replies} replies (${rate(l.replies, l.sent)}) · ${l.bounces} bounces (${rate(l.bounces, l.sent)}) · ${l.complaints} complaints · ${l.unsubscribes} opt-outs`,
    );
  }
  out.push("", "## Open proposals");
  if (!experiments.length && !changes.length) out.push("None.");
  for (const e of experiments) out.push(`- Experiment: ${inlineData(e.hypothesis)} (${inlineData(e.id)})`);
  for (const c of changes) out.push(`- Playbook change: ${inlineData(c.diff)} (${inlineData(c.id)})`);
  if (experiments.length || changes.length) out.push("", "Proposals are decided on the Growth approval issue or the Weekly review tab, not here.");
  out.push("", "Look for a campaign that needs a change (pause, a new variant, a winner) and propose it with the Campaigns tools. Close this issue when you have reviewed the week.");
  return out.join("\n");
}

export interface WeeklyReviewSummary {
  scopes: number;
  opened: number;
  existing: number;
  errors: number;
}

/** One scope's issue. Returns whether it was opened now. */
async function reviewScope(ctx: PluginContext, companyId: string, scope: ClientScope, running: CampaignDraft[], week: string): Promise<"opened" | "existing"> {
  const originId = reviewOrigin(scope, week);
  // `openIssueOnce` checks again; this read only tells a new issue from an existing one for the summary.
  const existing = await ctx.issues.list({ companyId, originKind: `plugin:${PLUGIN_ID}`, originId, limit: 1 }).catch(() => []);
  if (existing[0]) return "existing";
  const label = scope ? running.find((c) => c.clientName)?.clientName ?? scope.id : "PiB's own campaigns";
  const store = campaignsGrowthStore(ctx);
  const program = (await store.findProgram(companyId, CAMPAIGNS_CHANNEL, scope).catch(() => null)) as { id: string } | null;
  const [experiments, changes] = program
    ? await Promise.all([store.listExperiments(companyId, program.id, ["proposed"]) as Promise<KitExperiment[]>, store.listChanges(companyId, program.id, "pending") as Promise<KitChange[]>])
    : [[], []];
  const lines = await Promise.all(running.map((c) => numbers(ctx, c)));
  const projectId = await projectForCampaign(ctx, companyId, running[0] ?? null);
  await openIssueOnce(ctx, {
    companyId,
    originId,
    title: `${scope ? `[${label.replace(/\s+/g, " ").trim().slice(0, 60)}] ` : ""}Weekly campaign review (${week})`,
    description: reviewDescription(label, week, lines, experiments, changes),
    assignee: await campaignAssignee(ctx, companyId, null),
    wakeReason: "Weekly campaign review",
    ...(projectId ? { projectId } : {}),
  });
  return "opened";
}

/** The weekly job: every company with the module on, every scope with a running campaign. One failing scope does not stop the rest. */
export async function weeklyReviewJob(ctx: PluginContext, now: Date = new Date()): Promise<WeeklyReviewSummary> {
  const week = isoWeek(now, "UTC");
  const summary: WeeklyReviewSummary = { scopes: 0, opened: 0, existing: 0, errors: 0 };
  const rows = await ctx.db.query<{ company_id: string }>(`SELECT DISTINCT company_id FROM ${table(ctx, "campaigns")} WHERE status = 'active' AND autopilot_mode IN ('safe', 'full')`);
  for (const { company_id: companyId } of rows) {
    if (!(await isModuleEnabled(ctx, companyId, PLUGIN_ID))) continue;
    const scopes = new Map<string, { scope: ClientScope; campaigns: CampaignDraft[] }>();
    for (const c of await listAllRunning(ctx, companyId)) {
      const scope = campaignScope(c);
      const entry = scopes.get(scopeKey(scope)) ?? { scope, campaigns: [] };
      entry.campaigns.push(c);
      scopes.set(scopeKey(scope), entry);
    }
    for (const { scope, campaigns } of scopes.values()) {
      summary.scopes += 1;
      try {
        summary[(await reviewScope(ctx, companyId, scope, campaigns, week)) === "opened" ? "opened" : "existing"] += 1;
      } catch (error) {
        summary.errors += 1;
        ctx.logger.info("Weekly campaign review failed", { companyId, scope: scopeKey(scope), error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return summary;
}

async function listAllRunning(ctx: PluginContext, companyId: string): Promise<CampaignDraft[]> {
  const rows = await ctx.db.query<{ client_kind: string | null; client_ref: string | null }>(
    `SELECT DISTINCT client_kind, client_ref FROM ${table(ctx, "campaigns")} WHERE company_id = $1 AND status = 'active' AND autopilot_mode IN ('safe', 'full')`,
    [companyId],
  );
  const out: CampaignDraft[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const scope: ClientScope = r.client_ref ? { kind: r.client_kind === "contact" ? "contact" : "company", id: r.client_ref } : null;
    // A null client_kind reads as a company, so two rows can name one scope.
    if (seen.has(scopeKey(scope))) continue;
    seen.add(scopeKey(scope));
    out.push(...(await listCampaigns(ctx, companyId, scope)).filter(isRunning));
  }
  return out;
}

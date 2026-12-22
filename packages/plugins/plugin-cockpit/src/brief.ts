/**
 * The Operator's view of the company (worker side): the same merge the page
 * does, from the projection plus host records the worker can read. Backs the
 * agent tools.
 */
import type { PluginContext, ToolRunContext, ToolResult } from "@paperclipai/plugin-sdk";
import { emptySnapshot, isModuleEnabled, TEAM_ROLES, toolFail, toolOk, withholdInstructionLikeResult, type SetupStatus } from "@partnersinbiz/pib-plugin-kit";
import { formatAmount } from "./activity.js";
import { askWaitingItem, type AskView } from "./ask-model.js";
import { openAskViews } from "./asks.js";
import { assignableUser, ORIGIN, PLUGIN_KEY } from "./constants.js";
import { getBriefIssue, getRoles, listSnapshots, saveBriefIssue } from "./db.js";
import { briefBudget, type BriefBudget } from "./budget.js";
import { message, type Env } from "./env.js";
import { outwardSendsToday } from "./outward-sends.js";
import { listRepairs, type RepairRow } from "./repairs.js";
import { buildFlows, type FlowStageView } from "./flows.js";
import { goalViews, goalViewsBrief } from "./goals.js";
import { countBlockedUncovered } from "./metrics.js";
import { collectProblems, expectedPlugins, linkFor, listAgents, storedSnapshots } from "./health.js";
import { readHoldsUp } from "./holds-up.js";
import { improvementsBrief } from "./improvements.js";
import { agentMeasureBriefs, type AgentMeasureBrief } from "./measure.js";
import {
  activityGroups,
  agentRows,
  groupKpis,
  healthGroups,
  hostWaiting,
  activeAgentIdsOf,
  mergeWaiting,
  othersData,
  postIdOf,
  setupMissingCount,
  shownIssueIds,
  splitOwnerWaiting,
  staleChecks,
  todayLine,
  unassignedWaiting,
  worstOf,
  type AgentLite,
  type ApprovalLite,
  type CockpitSnapshot,
  type WaitingItem,
  type IssueLite,
  type RunStat,
  type WaitingEntry,
} from "./merge.js";
import { ownSnapshot } from "./own.js";
import { withTriggerIfUnset } from "./run-trigger.js";
import { ownerFilter, type OwnerFilterResult } from "./owner-filter.js";
import type { DecisionRights } from "./decision-rights-model.js";
import { currentRoles } from "./roles.js";
import { TOOL_NAMES } from "./tools.js";
import { mondayLabel, weekKey } from "./week.js";

/** ISO time from a Date or a core-read text timestamp (`2026-09-25 17:09:53.8+02`: Safari cannot parse that form). */
const iso = (value: unknown): string | null => {
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "string" || !value) return null;
  const t = Date.parse(value.includes("T") ? value : value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
  return Number.isFinite(t) ? new Date(t).toISOString() : value;
};

export async function listApprovals(ctx: PluginContext, companyId: string): Promise<ApprovalLite[]> {
  try {
    const rows = await ctx.approvals.list({ companyId });
    return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      type: String(row.type ?? ""),
      status: String(row.status ?? ""),
      payload: row.payload && typeof row.payload === "object" ? (row.payload as Record<string, unknown>) : null,
      createdAt: iso(row.createdAt),
    }));
  } catch (error) {
    ctx.logger.info("Cockpit approvals read failed", { companyId, error: message(error) });
    return [];
  }
}

/** Statuses that mean the work is over: nothing waits on the owner any more. */
const CLOSED_ISSUE = new Set(["done", "cancelled", "hidden"]);

/** `<prefix>:(review|task):<id>`, e.g. `seo:needs-you:<sprintId>:review:<taskId>`, `social:review:<postId>`. Prefix keeps sprints apart. */
const REVIEW_OR_TASK_KEY = /^(.*):(review|task):([^:]+)$/;

function dedupeId(w: WaitingItem): string {
  return `${w.kind}|${w.title.trim().replace(/\s+/g, " ").toLowerCase()}`;
}

function sinceTime(w: WaitingItem): number {
  const t = w.since ? Date.parse(w.since) : Number.NaN;
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Plugins list their own waiting rows and can leave stale ones behind. Drop a row whose linked issue is done,
 * cancelled, hidden or gone (`statuses` has no entry), and a `<prefix>:task:<id>` row when the same sign-off already shows as `<prefix>:review:<id>`.
 * Then, among the rows left, a sign-off (`…:review:<id>` / `…:task:<id>` key) repeated under the same kind and title is listed once, newest kept.
 * Other rows (e.g. two quote approvals of the same size) are never merged by title.
 * `statuses` is null when the lookup failed: then only the duplicate rules run (never hide a row on a failed read).
 */
export function pruneStaleWaiting(snapshots: CockpitSnapshot[], statuses: Map<string, string> | null): CockpitSnapshot[] {
  return snapshots.map((snapshot) => {
    const reviewKeys = new Set<string>();
    for (const w of snapshot.waiting) {
      const m = REVIEW_OR_TASK_KEY.exec(w.key);
      if (m && m[2] === "review") reviewKeys.add(`${m[1]}|${m[3]}`);
    }
    // Stale first, so a closed newer row cannot hide a still-open older one.
    const live = snapshot.waiting.filter((w) => {
      const m = REVIEW_OR_TASK_KEY.exec(w.key);
      if (m && m[2] === "task" && reviewKeys.has(`${m[1]}|${m[3]}`)) return false;
      if (statuses && w.issueId) {
        const status = statuses.get(w.issueId);
        if (status === undefined || CLOSED_ISSUE.has(status)) return false;
      }
      return true;
    });
    const newest = new Map<string, WaitingItem>();
    for (const w of live) {
      if (!REVIEW_OR_TASK_KEY.test(w.key)) continue;
      const id = dedupeId(w);
      const cur = newest.get(id);
      if (!cur || sinceTime(w) > sinceTime(cur)) newest.set(id, w);
    }
    const waiting = live.filter((w) => !REVIEW_OR_TASK_KEY.test(w.key) || newest.get(dedupeId(w)) === w);
    return waiting.length === snapshot.waiting.length ? snapshot : { ...snapshot, waiting };
  });
}

export async function issueStatuses(ctx: PluginContext, companyId: string, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  // The ids go as one JSON value: the host binds each array element as its own parameter, so an array cannot be cast to text[].
  const rows = await ctx.db.query<Record<string, unknown>>(`SELECT id, CASE WHEN hidden_at IS NOT NULL THEN 'hidden' ELSE status END AS status FROM public.issues WHERE company_id = $1 AND id::text IN (SELECT jsonb_array_elements_text($2::jsonb))`, [companyId, JSON.stringify(ids)]);
  for (const row of rows) out.set(String(row.id), String(row.status ?? ""));
  return out;
}

/** Most owner issues listed; past this the rest are counted but not shown. */
export const OWNER_ISSUE_CEILING = 500;
const OWNER_ISSUE_PAGE = 100;

/** Open issues assigned to a person (core read of public.issues): every one, paged, up to {@link OWNER_ISSUE_CEILING}. The owner's daily digest issue is a list of work, not work, so it is left out. `total` is the real count; `more` is set when some are not shown. */
export async function listUserIssues(ctx: PluginContext, companyId: string, userId: string | null): Promise<{ items: IssueLite[]; total: number; more: boolean }> {
  if (!userId) return { items: [], total: 0, more: false };
  const items: IssueLite[] = [];
  const seen = new Set<string>();
  let total = 0;
  let offset = 0;
  try {
    while (offset < OWNER_ISSUE_CEILING) {
      const rows = await ctx.db.query<Record<string, unknown>>(
        `SELECT id, identifier, title, status, priority, origin_kind, updated_at, created_at, count(*) OVER () AS total FROM public.issues
          WHERE company_id = $1 AND assignee_user_id = $2 AND hidden_at IS NULL AND status IN ('todo', 'in_progress', 'in_review', 'blocked')
            AND origin_kind IS DISTINCT FROM '${ORIGIN.digest}'
          ORDER BY updated_at DESC, id LIMIT $3 OFFSET $4`,
        [companyId, userId, Math.min(OWNER_ISSUE_PAGE, OWNER_ISSUE_CEILING - offset), offset],
      );
      if (!rows.length) break;
      total = Number(rows[0]!.total) || offset + rows.length;
      offset += rows.length;
      for (const row of rows) {
        // Rows can shift between pages (updated_at moves): keep each issue once.
        if (seen.has(String(row.id))) continue;
        seen.add(String(row.id));
        items.push({
          id: String(row.id),
          identifier: row.identifier == null ? null : String(row.identifier),
          title: String(row.title ?? ""),
          status: String(row.status ?? ""),
          priority: row.priority == null ? null : String(row.priority),
          originKind: row.origin_kind == null ? null : String(row.origin_kind),
          updatedAt: iso(row.updated_at),
          createdAt: iso(row.created_at),
        });
      }
      if (offset >= total) break;
    }
    return { items, total: Math.max(total, items.length), more: total > offset };
  } catch (error) {
    ctx.logger.info("Cockpit issue read failed", { companyId, error: message(error) });
    // Keep the pages already read; the rest are not shown.
    return { items, total: Math.max(total, items.length), more: true };
  }
}

export interface UnassignedIssue {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string | null;
  createdAt: string | null;
}

/**
 * Open issues with no agent and no person assigned, created more than a day
 * ago: the count and the first 50 (most urgent, then oldest). The page and the
 * brief leave out the ones listed on their own row and show five.
 */
export async function listUnassigned(ctx: PluginContext, companyId: string, excludeIds: string[] = []): Promise<{ count: number; items: UnassignedIssue[] }> {
  const where = `company_id = $1 AND assignee_agent_id IS NULL AND assignee_user_id IS NULL AND hidden_at IS NULL
        AND status IN ('todo', 'in_progress', 'in_review', 'blocked') AND created_at < now() - interval '1 day'
        AND NOT (id = ANY(ARRAY(SELECT jsonb_array_elements_text($2::jsonb))::uuid[]))`;
  try {
    const [count, rows] = await Promise.all([
      ctx.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.issues WHERE ${where}`, [companyId, JSON.stringify(excludeIds)]),
      ctx.db.query<Record<string, unknown>>(
        `SELECT id, identifier, title, status, priority, created_at FROM public.issues WHERE ${where}
          ORDER BY CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, created_at LIMIT 50`,
        [companyId, JSON.stringify(excludeIds)],
      ),
    ]);
    return {
      count: Number(count[0]?.n ?? rows.length) || 0,
      items: rows.map((row) => ({
        id: String(row.id),
        identifier: row.identifier == null ? null : String(row.identifier),
        title: String(row.title ?? ""),
        status: String(row.status ?? ""),
        priority: row.priority == null ? null : String(row.priority),
        createdAt: iso(row.created_at),
      })),
    };
  } catch (error) {
    ctx.logger.info("Cockpit unassigned read failed", { companyId, error: message(error) });
    return { count: 0, items: [] };
  }
}

/**
 * Heartbeat runs counted per agent and status (core read of
 * public.heartbeat_runs), by the database: one `GROUP BY agent_id, status`
 * row per pair, never a row fetch. The old `LIMIT 1000` cut a busy company's
 * 1,400 runs a week short, which understated every failure view. The counts
 * cover the last 7 days, the activity window and the last 24 hours; the latest
 * start and run id per status are read over the last `days` days.
 */
export async function listRuns(ctx: PluginContext, companyId: string, input: { now: Date; days: number; windowHours: number }): Promise<RunStat[]> {
  const ago = (ms: number) => new Date(input.now.getTime() - ms).toISOString();
  try {
    const rows = await ctx.db.query<Record<string, unknown>>(
      `SELECT agent_id, status,
              count(*) FILTER (WHERE started_at >= $3::timestamptz)::text AS week,
              count(*) FILTER (WHERE started_at >= $4::timestamptz)::text AS win,
              count(*) FILTER (WHERE started_at >= $5::timestamptz)::text AS day,
              max(started_at) AS last_started_at,
              (array_agg(id ORDER BY started_at DESC))[1]::text AS last_id
         FROM public.heartbeat_runs
        WHERE company_id = $1 AND started_at >= $2::timestamptz
        GROUP BY agent_id, status`,
      [companyId, ago(input.days * 86_400_000), ago(7 * 86_400_000), ago(input.windowHours * 3_600_000), ago(86_400_000)],
    );
    return rows.map((row) => ({
      agentId: String(row.agent_id),
      status: String(row.status ?? ""),
      week: Number(row.week) || 0,
      window: Number(row.win) || 0,
      day: Number(row.day) || 0,
      lastStartedAt: iso(row.last_started_at),
      lastRunId: row.last_id == null ? null : String(row.last_id),
    }));
  } catch (error) {
    ctx.logger.info("Cockpit run read failed", { companyId, error: message(error) });
    return [];
  }
}

async function setupStatuses(env: Env, companyId: string): Promise<Record<string, SetupStatus>> {
  const out: Record<string, SetupStatus> = {};
  for (const row of await listSnapshots(env.ctx, companyId, "setup")) {
    const status = row.payload as SetupStatus | null;
    if (status && Array.isArray(status.items)) out[row.pluginKey] = status;
  }
  return out;
}

async function enabledModules(env: Env, companyId: string, keys: string[]): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const key of keys) out[key] = await isModuleEnabled(env.ctx, companyId, key);
  return out;
}

function newBudget(env: Env, options: { sectionMs?: number; totalMs?: number } = {}): BriefBudget {
  return briefBudget((text, meta) => env.ctx.logger.info(text, meta), options);
}

export interface CompanyData {
  snapshots: CockpitSnapshot[];
  receivedAt: Record<string, string>;
  agents: AgentLite[];
  /** Runs counted by the database (`listRuns`). */
  runStats: RunStat[];
  approvals: ApprovalLite[];
  ownerIssues: IssueLite[];
  /** All open owner issues counted, and whether the list was cut at the ceiling. */
  ownerIssuesTotal?: number;
  ownerIssuesMore?: boolean;
  /** Setup count; null when setup, modules or setupSummary is degraded. */
  setupMissing: number | null;
  /** The open Finish setup issue (from the Setup plugin's count), listed once as the setup item. */
  setupIssueId?: string | null;
  ownerUserId: string | null;
  listeningSince: string | null;
  /** Questions agents asked the owner that wait for a reply. */
  asks: AskView[];
  /** Open issues nobody is assigned to (older than a day). */
  unassigned: { count: number; items: UnassignedIssue[] };
  /** Open issues that never belong on the owner's list (containers, standing queue, canary); see owner-filter.ts. */
  hiddenIssueIds?: string[];
  /** The Finish setup row is tracked in the standing queue (owner-filter.ts). */
  setupRouted?: boolean;
  ownerRights?: DecisionRights;
  /** Repair rows for escalation tracking. */
  repairs: RepairRow[];
}

/** Each read gets a time limit through `budget`; one that hangs gives its empty value and is named in the budget's `degraded` list. */
export async function loadCompanyData(env: Env, companyId: string, days = 7, windowHours = days * 24, budget: BriefBudget = newBudget(env)): Promise<CompanyData> {
  const { guard } = budget;
  // Started first: the unassigned count leaves out the hidden issues, so it waits on this one query only.
  const hiddenRead = guard("ownerFilter", () => ownerFilter(env, companyId), { hiddenIssueIds: [], setupRouted: false, degraded: [] } as OwnerFilterResult);
  const [stored, own, agents, runStats, approvals, statuses, asks, unassigned, repairs, setup, roles] = await Promise.all([
    guard("snapshots", () => storedSnapshots(env, companyId), []),
    // The Cockpit's own checks (jobs, routines, watch, memory) read the most: when they hang, the other plugins' snapshots still answer.
    guard("ownChecks", () => withTriggerIfUnset("brief", () => ownSnapshot(env, companyId)), { ...emptySnapshot(PLUGIN_KEY, "Cockpit"), checkedAt: env.now().toISOString() }),
    guard("agents", () => listAgents(env, companyId), []),
    guard("runs", () => listRuns(env.ctx, companyId, { now: env.now(), days: Math.max(days, 7), windowHours }), []),
    guard("approvals", () => listApprovals(env.ctx, companyId), []),
    guard("setup", () => setupStatuses(env, companyId), {} as Record<string, SetupStatus>),
    guard("asks", () => openAskViews(env, companyId), [] as AskView[]),
    guard("unassigned", async () => listUnassigned(env.ctx, companyId, (await hiddenRead).hiddenIssueIds), { count: 0, items: [] }),
    guard("askRepairs", () => listRepairs(env.ctx, companyId, { kind: "ask_deadline", limit: 500 }), [] as RepairRow[]),
    guard("setupSummary", () => readSetupSummaryThrows(env, companyId), null),
    guard("ownerRoles", () => getRoles(env.ctx, companyId), null),
  ]);
  const hidden = await hiddenRead;
  for (const name of hidden.degraded) if (!budget.degraded.includes(name)) budget.degraded.push(name);
  // ownerIssues depends on roles, so fetch it after roles are available
  const ownerList = await guard("ownerIssues", () => listUserIssues(env.ctx, companyId, roles?.ownerUserId ?? null), { items: [], total: 0, more: false });
  const holds = await guard("holdsUp", () => readHoldsUp(env.ctx, companyId, ownerList.items.map((i) => i.id)), new Map<string, number>());
  const linked = [...new Set(stored.flatMap((s) => s.snapshot.waiting.map((w) => w.issueId ?? "")).filter(Boolean))];
  const waitingIssueStatuses = await guard("waitingIssues", () => issueStatuses(env.ctx, companyId, linked), null as Map<string, string> | null);
  const now = env.now().getTime();
  const ownerIssues = ownerList.items.map((i) => {
    const since = Date.parse(i.updatedAt ?? i.createdAt ?? "");
    return { ...i, holdsUp: holds.get(i.id) ?? 0, ageHours: Number.isFinite(since) ? Math.max(0, Math.floor((now - since) / 3_600_000)) : null };
  });
  const enabled = await guard("modules", () => enabledModules(env, companyId, Object.keys(statuses)), {} as Record<string, boolean>);
  // The Setup plugin's own count (the number the Setup page shows) when it has sent one; else the same kit count over what the Cockpit stored.
  const missing = budget.degraded.includes("setup") || budget.degraded.includes("modules") || budget.degraded.includes("setupSummary")
    ? null
    : setup ? setup.requiredLeft : setupMissingCount(Object.fromEntries(Object.entries(statuses).filter(([key]) => enabled[key])), null);
  return {
    snapshots: pruneStaleWaiting([...stored.map((s) => s.snapshot), own], waitingIssueStatuses),
    receivedAt: Object.fromEntries(stored.map((s) => [s.snapshot.plugin, s.receivedAt])),
    agents,
    runStats,
    approvals,
    ownerIssues,
    ownerIssuesTotal: ownerList.total,
    ownerIssuesMore: ownerList.more,
    setupMissing: missing,
    setupIssueId: setup?.finishIssueId ?? null,
    ownerUserId: roles?.ownerUserId ?? null,
    listeningSince: roles?.createdAt ?? null,
    asks,
    unassigned,
    repairs,
    hiddenIssueIds: hidden.hiddenIssueIds,
    setupRouted: hidden.setupRouted,
    ownerRights: hidden.rights,
  };
}

/** Everything waiting: questions for the owner first, then each plugin's items, unassigned work and the host's approvals and issues; each issue once. */
export function waitingFrom(data: WaitingData, now: Date = new Date()): WaitingEntry[] {
  return waitingSplit(data, now).owner;
}

type WaitingData = Pick<CompanyData, "snapshots" | "approvals" | "ownerIssues" | "setupMissing"> & Partial<Pick<CompanyData, "asks" | "unassigned" | "setupIssueId" | "repairs" | "agents" | "hiddenIssueIds" | "setupRouted" | "ownerRights">>;

/** The one owner-list rule: what waits on the owner, and what waits on others (a seat that can act, or the client). */
export function waitingSplit(data: WaitingData, now: Date = new Date()): { owner: WaitingEntry[]; others: WaitingEntry[] } {
  // Build a map of ask id -> escalation time for asks with escalate_ask repairs
  const escalatedAsks = new Map<string, string>();
  for (const repair of data.repairs ?? []) {
    if (repair.targetKind === "ask" && repair.action === "escalate_ask") {
      escalatedAsks.set(repair.targetId, repair.createdAt);
    }
  }

  const own = [
    { source: "asks", sourceTitle: "Asked by agents", items: (data.asks ?? []).map((ask) => askWaitingItem(ask, escalatedAsks.get(ask.id))) },
    ...data.snapshots.map((snapshot) => ({ source: snapshot.plugin, sourceTitle: snapshot.title, items: snapshot.waiting })),
  ];
  const host = { source: "host", sourceTitle: "Paperclip", items: hostWaiting({ approvals: data.approvals, myIssues: data.ownerIssues, setupMissing: data.setupMissing, setupIssueId: data.setupIssueId }) };
  const merged = mergeWaiting([...own, { source: "unassigned", sourceTitle: "Paperclip", items: unassignedWaiting(data.unassigned, shownIssueIds([...own, host])) }, host]);
  return splitOwnerWaiting(merged, { activeAgentIds: activeAgentIdsOf(data.agents ?? []), hiddenIssueIds: data.hiddenIssueIds ?? [], setupRouted: data.setupRouted ?? false, rights: data.ownerRights }, now);
}

// ---------------------------------------------------------------------------
// The Setup plugin's count (event `plugin.partnersinbiz.setup.setup.summary`)
// ---------------------------------------------------------------------------

/** What the Setup plugin sends: its one setup count and the open Finish setup issue. */
export interface SetupSummaryCopy {
  requiredLeft: number;
  requiredDone: number;
  requiredTotal: number;
  optionalLeft: number;
  finishIssueId: string | null;
  updatedAt: string;
}

const SETUP_SUMMARY_STATE = (companyId: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "cockpit", stateKey: "setup-summary" });

export function parseSetupSummary(payload: unknown): SetupSummaryCopy | null {
  const row = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
  const n = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null);
  if (!row || n(row.requiredLeft) === null) return null;
  return {
    requiredLeft: n(row.requiredLeft)!,
    requiredDone: n(row.requiredDone) ?? 0,
    requiredTotal: n(row.requiredTotal) ?? n(row.requiredLeft)!,
    optionalLeft: n(row.optionalLeft) ?? 0,
    finishIssueId: typeof row.finishIssueId === "string" && row.finishIssueId ? row.finishIssueId : null,
    updatedAt: typeof row.updatedAt === "string" && !Number.isNaN(Date.parse(row.updatedAt)) ? row.updatedAt : new Date(0).toISOString(),
  };
}

/** Keep the newest count the Setup plugin sent for a company. */
export async function onSetupSummary(env: Env, companyId: string | null | undefined, payload: unknown): Promise<boolean> {
  const summary = parseSetupSummary(payload);
  if (!companyId || !summary) return false;
  const current = await readSetupSummary(env, companyId);
  if (current && current.updatedAt > summary.updatedAt) return false;
  await env.ctx.state.set(SETUP_SUMMARY_STATE(companyId), summary);
  return true;
}

/** Throws errors for use in guarded reads (e.g., in loadCompanyData). */
async function readSetupSummaryThrows(env: Env, companyId: string): Promise<SetupSummaryCopy | null> {
  return parseSetupSummary(await env.ctx.state.get(SETUP_SUMMARY_STATE(companyId)));
}

/** Safe wrapper that returns null on error (for non-guarded callers). */
export async function readSetupSummary(env: Env, companyId: string): Promise<SetupSummaryCopy | null> {
  try {
    return await readSetupSummaryThrows(env, companyId);
  } catch {
    return null;
  }
}

function pct(ratio: number | null): number | null {
  return ratio === null ? null : Math.round(ratio * 100);
}

/** How many stuck stages the brief lists (worst first). */
export const BRIEF_STUCK_STAGES = 5;

/** One stuck stage of the company graph, for the Operator (the same numbers as Cockpit → Flows). */
export function stuckFlowItem(stage: FlowStageView, link: (href: string) => string | null) {
  return {
    flow: stage.flowTitle,
    stage: stage.label,
    stuck: stage.stuck,
    of: stage.count,
    why: stage.stuckReason,
    waitsOn: stage.waitingOn,
    ...(stage.waits.kind === "agent" ? { agent: stage.waits.label } : {}),
    ...(stage.amountMinor !== null ? { amount: formatAmount(stage.amountMinor, stage.currency ?? "ZAR") } : {}),
    ...(stage.oldestDays !== null ? { oldestDays: stage.oldestDays } : {}),
    href: link(stage.href),
  };
}

/** Repairs from the last 7 days, formatted as at most 10 lines. */
export function repairLines(rows: RepairRow[], max: number = 10): string[] {
  if (!rows || rows.length === 0) return [];
  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000);

  const filtered = rows.filter((row) => {
    const createdAt = new Date(row.createdAt);
    return createdAt >= sevenDaysAgo;
  });

  if (filtered.length === 0) return [];

  const lines: string[] = [];
  for (let i = 0; i < Math.min(filtered.length, max - (filtered.length > max ? 1 : 0)); i++) {
    const row = filtered[i];
    if (!row) break;
    const date = new Date(row.createdAt).toLocaleDateString("en-ZA", { month: "short", day: "numeric" });
    lines.push(`${date} ${row.kind} ${row.targetKind}:${row.targetId} ${row.action} -> ${row.outcome}`);
  }

  if (filtered.length > max - 1) {
    const remaining = filtered.length - lines.length;
    lines.push(`…and ${remaining} more`);
  }

  return lines.slice(0, max);
}

/** Compact JSON for the Operator: waiting, health, KPIs, activity, agents incl. spend/budget. */
export async function companyBrief(env: Env, companyId: string, options: { windowHours?: number; sectionMs?: number; totalMs?: number } = {}) {
  const windowHours = Math.min(Math.max(Math.round(options.windowHours ?? 24), 1), 720);
  const budget = newBudget(env, options);
  const { guard } = budget;
  const data = await loadCompanyData(env, companyId, Math.ceil(windowHours / 24), windowHours, budget);
  const now = env.now();

  // The slow reads run side by side, each against its own time limit. Unreadable gives none (or null), not zeros or a guess.
  const [blockedUncovered, problems, measures, roles, improvements, goals, repairs, expected, company, outwardSends] = await Promise.all([
    guard("blockedUncovered", () => countBlockedUncovered(env, companyId), null),
    guard("problems", () => collectProblems(env, companyId, { snapshots: data.snapshots, agents: data.agents, listeningSince: data.listeningSince }), { entries: [], keys: [] }),
    // What each agent's work cost and how it went over the window (notional USD, tokens, run time, retries, cost per finished issue).
    guard("agentMeasures", () => agentMeasureBriefs(env, companyId, windowHours), new Map<string, AgentMeasureBrief>()),
    guard("roles", () => currentRoles(env, companyId), null),
    // Changes recorded with a number to move (overdue first) and the company's goals against their numbers: what the weekly retro walks through.
    guard("improvements", () => improvementsBrief(env, companyId), null),
    guard("goals", () => goalViews(env, companyId, ["active", "proposed"]).then((views) => goalViewsBrief(views)), null),
    guard("repairs", () => listRepairs(env.ctx, companyId, { limit: 100 }).then((rows) => repairLines(rows)), [] as string[]),
    guard("expectedPlugins", () => expectedPlugins(env, companyId, Object.keys(data.receivedAt)), [] as Awaited<ReturnType<typeof expectedPlugins>>),
    guard("company", () => env.ctx.companies.get(companyId), null),
    guard("outwardSends", () => outwardSendsToday(env, companyId), null),
  ]);
  const prefix = company?.issuePrefix ?? null;
  const link = (href: string | null | undefined) => (href ? linkFor(href, prefix) : null);
  // When snapshots is degraded, skip stale checks (they would be false alarms).
  const stale = budget.degraded.includes("snapshots")
    ? []
    : staleChecks({ expected, lastSnapshot: Object.fromEntries(data.snapshots.map((s) => [s.plugin, s.checkedAt])), now, listeningSince: data.listeningSince });
  const groups = healthGroups(data.snapshots, stale);
  // Tier A info cards need no action: keep them out of the owner's waiting count and brief.
  const split = waitingSplit(data, now);
  const waiting = split.owner.filter((w) => !w.key.startsWith("outward-send:"));
  const others = split.others.filter((w) => !w.key.startsWith("outward-send:"));
  const agents = agentRows(data.agents, { stats: data.runStats, snapshots: data.snapshots, since: new Date(now.getTime() - 7 * 86_400_000) });
  const activity = activityGroups({ snapshots: data.snapshots, stats: data.runStats, agents: data.agents, now, windowMs: windowHours * 3_600_000, perGroup: 6 });
  const kpis = groupKpis(data.snapshots);
  const health = worstOf(groups.map((g) => g.status));
  // Mark health unavailable when snapshots or ownChecks is degraded.
  const healthAvailable = !budget.degraded.includes("snapshots") && !budget.degraded.includes("ownChecks");
  const problemCount = problems.entries.filter((e) => e.status === "bad").length;
  const names = new Map(data.agents.map((a) => [a.id, a.name]));
  const graph = buildFlows({ snapshots: data.snapshots, roles, agents: data.agents });

  return {
    company: { id: companyId, name: company?.name ?? null, prefix },
    generatedAt: now.toISOString(),
    today: todayLine({
      waiting: waiting.length,
      health,
      healthAvailable,
      degraded: budget.degraded,
      problems: problemCount,
      agentAlerts: agents.filter((a) => a.alert).length,
      activeAgents: agents.filter((a) => ["active", "running", "idle"].includes(a.status)).length,
    }),
    waiting: waiting.map((w) => ({
      title: w.title,
      why: w.why,
      kind: w.kind,
      href: link(w.href),
      issueId: w.issueId ?? null,
      ...postIdOf(w.key),
      since: w.since ?? null,
      from: w.sourceTitle,
      ...(w.rank ? { identifier: w.rank.identifier, link: link(w.rank.link), holdsUp: w.rank.holdsUp, ageHours: w.rank.ageHours, recommended: w.rank.recommended } : {}),
      ...(w.ask ? { question: { askKind: w.ask.kind, options: w.ask.options, askedBy: w.ask.askedBy, dueBy: w.ask.dueBy } } : {}),
      ...(w.examples ? { examples: w.examples.map((e) => ({ title: e.title, href: link(e.href), since: e.since ?? null })) } : {}),
    })),
    /** Items that wait on another seat or the client, not the owner (a seat that can act now; back to the owner after 7 days). */
    others: othersData(others, link),
    /** Owner issues counted, and whether some are not shown (list stops at the ceiling). */
    ownerIssues: { total: data.ownerIssuesTotal ?? data.ownerIssues.length, moreNotShown: data.ownerIssuesMore ?? false },
    /** Questions agents asked the owner, oldest first: answered on the issue, they go back to the agent. */
    asks: data.asks.map((a) => ({
      askId: a.id,
      issue: a.identifier ?? a.issueId,
      href: link(`/issues/${a.identifier ?? a.issueId}`),
      kind: a.kind,
      question: a.question,
      options: a.options,
      askedBy: a.askedBy,
      askedAt: a.askedAt,
      ageDays: Math.floor((now.getTime() - Date.parse(a.askedAt)) / 86_400_000),
      dueBy: a.dueBy,
      client: a.clientRef,
    })),
    /** Stuck in the flows: the stages of the company graph where work waits longest (top 5, worst first), with who it waits on. */
    stuckFlows: graph.stuck.slice(0, BRIEF_STUCK_STAGES).map((stage) => stuckFlowItem(stage, link)),
    /** Open issues with nobody assigned (older than a day): route each to the agent that owns the work. */
    unassigned: {
      count: data.unassigned.count,
      items: data.unassigned.items.slice(0, 5).map((i) => ({ issue: i.identifier ?? i.id, title: i.title, status: i.status, priority: i.priority, createdAt: i.createdAt, href: link(`/issues/${i.identifier ?? i.id}`) })),
    },
    /** Blocked issues with no unblock owner, open question or moving blocker. The daily brief states this number so the trend toward 0 is readable; null when it could not be read. */
    blockedUncovered,
    /** Who holds each team role (for hand-offs); an unstaffed sales role names who covers it (`coveredBy`). */
    team: Object.fromEntries(
      TEAM_ROLES.map((role) => {
        const member = role.key === "operator"
          ? { agentId: roles?.operatorAgentId ?? null, status: roles?.operatorStatus ?? null }
          : role.key === "reviewer"
            ? { agentId: roles?.reviewerAgentId ?? null, status: roles?.reviewerStatus ?? null }
            : roles?.team?.[role.key] ?? { agentId: null, status: null };
        const coveredBy = role.coveredBy ? TEAM_ROLES.find((r) => r.key === role.coveredBy)?.title ?? null : null;
        return [role.key, { title: role.title, agentId: member.agentId, agent: member.agentId ? names.get(member.agentId) ?? null : null, status: member.status ?? null, ...(coveredBy && !member.agentId ? { coveredBy } : {}) }];
      }),
    ),
    health: {
      status: healthAvailable ? health : "unavailable",
      healthAvailable,
      problems: groups.flatMap((g) => g.checks.filter((c) => c.status !== "ok").map((c) => ({ plugin: g.title, status: c.status, title: c.title, detail: c.detail ?? null, fix: c.fix ?? null, href: link(c.href), since: c.since ?? null }))),
      agentAlerts: problems.entries.filter((e) => e.plugin === "agents").map((e) => ({ title: e.title, detail: e.detail ?? null, error: e.raw ?? null, href: link(e.href) })),
    },
    kpis: Object.fromEntries(
      Object.entries(kpis)
        .filter(([, list]) => list.length > 0)
        .map(([group, list]) => [group, list.map((k) => ({ label: k.label, value: k.value, tone: k.tone ?? "neutral", delta: k.delta ?? null, href: link(k.href), from: k.pluginTitle }))]),
    ),
    activity: activity.map((g) => ({ agent: g.name, agentId: g.agentId, runs: g.runs, done: g.lines.map((l) => ({ at: l.at, text: l.text, href: link(l.href) })) })),
    agents: agents.map((a) => ({
      id: a.id,
      name: a.name,
      title: a.title ?? null,
      status: a.status,
      lastRunAt: a.lastRunAt ?? null,
      spentCents: a.spentMonthlyCents,
      budgetCents: a.budgetMonthlyCents,
      budgetUsedPct: pct(a.budgetRatio),
      alert: a.alertText,
      // The adapter's own words, for fixing it.
      error: a.alertRaw,
      lastFailedRun: a.lastFailedRunId ? link(`/agents/${a.urlKey || a.id}/runs/${a.lastFailedRunId}`) : null,
      runs7d: a.runs,
      /** Over the window: notional spend (list price, not a bill), tokens, run time, retries, why runs were cancelled or failed, finished issues and cost per finished issue. Null when the agent had no runs. */
      measures: measures.get(a.id) ?? null,
      quality: a.quality.map((q) => ({ label: q.label, value: q.value, tone: q.tone ?? "neutral" })),
    })),
    /** Improvements the team recorded: `overdue` and `due` first (record the number or drop it), then the open ones, and what the last re-checks found. */
    improvements,
    /** Goals the owner confirmed or an agent proposed, each with its number now, progress and the change since last week. Null when they could not be read. */
    goals,
    /** Tier A client sends in the last 24 hours (comments starting `OUTWARD SEND (Tier A):`): the count and one line each. Null when they could not be read. */
    outwardSends,
    /** System repairs from the last 7 days, formatted as lines. */
    repairs,
    /** Sections that gave no answer in time or failed (so their lists above are empty or null, not "nothing there"). Empty when everything answered. Say so in the brief instead of dropping it. */
    degraded: [...budget.degraded],
    setupMissing: data.setupMissing,
    links: { cockpit: link("/cockpit"), flows: link("/cockpit?tab=flows"), setup: link("/setup") },
  };
}

export type CompanyBrief = Awaited<ReturnType<typeof companyBrief>>;

// ---------------------------------------------------------------------------
// Daily brief issue
// ---------------------------------------------------------------------------

export { weekKey, mondayLabel };

/** This week's pinned Daily brief issue (created on first use, assigned to the owner). */
export async function ensureBriefIssue(env: Env, companyId: string): Promise<{ issueId: string; created: boolean }> {
  const now = env.now();
  const week = weekKey(now);
  const existing = await getBriefIssue(env.ctx, companyId, week);
  if (existing) {
    const issue = await env.ctx.issues.get(existing, companyId).catch(() => null);
    if (issue && !["cancelled"].includes(String(issue.status))) return { issueId: existing, created: false };
  }
  // Guard getRoles with a time limit; fall back to null on timeout.
  const budget = newBudget(env, { sectionMs: 1000, totalMs: 3000 });
  const roles = await budget.guard("ownerRoles", () => getRoles(env.ctx, companyId), null);
  const owner = assignableUser(roles?.ownerUserId ?? null);
  const issue = await env.ctx.issues.create({
    companyId,
    title: `Daily brief: week of ${mondayLabel(now)}`,
    description:
      "The Operator posts one short brief here each morning: what was done yesterday, what waits on you (with links), risks, and today's plan. The Weekly retro lands here on Mondays.\n\nReply in the comments to answer or redirect the Operator.",
    status: "todo",
    priority: "medium",
    ...(owner ? { assigneeUserId: owner } : {}),
    originKind: ORIGIN.brief as `plugin:${string}`,
    originId: `brief:${companyId}:${week}`,
  });
  await saveBriefIssue(env.ctx, companyId, week, issue.id, now.toISOString());
  return { issueId: issue.id, created: true };
}

/** Post the brief as a comment by the Operator on this week's issue. Closes last week's. */
export async function postDailyBrief(env: Env, companyId: string, body: string, agentId: string | null): Promise<{ issueId: string; commentId: string; created: boolean }> {
  const text = body.trim();
  if (!text) throw new Error("The brief is empty.");
  if (text.length > 8000) throw new Error("The brief is too long (max 8000 characters). Keep it short.");
  const { issueId, created } = await ensureBriefIssue(env, companyId);
  const comment = await env.ctx.issues.createComment(issueId, text, companyId, agentId ? { authorAgentId: agentId } : undefined);
  if (created) {
    const last = await getBriefIssue(env.ctx, companyId, weekKey(new Date(env.now().getTime() - 7 * 86_400_000)));
    if (last && last !== issueId) {
      await env.ctx.issues.update(last, { status: "done" }, companyId).catch((error) => env.ctx.logger.info("Closing last week's brief failed", { error: message(error) }));
    }
  }
  return { issueId, commentId: String((comment as { id?: unknown }).id ?? ""), created };
}

// ---------------------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------------------

function params(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * The read tools that echo snippets from other plugins, asks and activity.
 * Their results always carry `withheldForSafety` (PAR-20533).
 */
const SNIPPET_READ_TOOLS: ReadonlySet<string> = new Set([TOOL_NAMES.brief, TOOL_NAMES.health, TOOL_NAMES.waiting, TOOL_NAMES.scorecards]);

/**
 * Run a Cockpit tool. Snippet text that reads like an instruction to an AI is
 * withheld field by field, so the gateway's prompt-injection block cannot take
 * the whole brief or waiting list down because of one quoted post or email.
 */
export async function runTool(env: Env, name: string, raw: unknown, run: ToolRunContext): Promise<ToolResult> {
  const result = await runToolUnguarded(env, name, raw, run);
  return withholdInstructionLikeResult(result, { alwaysCount: SNIPPET_READ_TOOLS.has(name) && !result.error });
}

async function runToolUnguarded(env: Env, name: string, raw: unknown, run: ToolRunContext): Promise<ToolResult> {
  const companyId = run.companyId;
  const p = params(raw);
  try {
    if (name === TOOL_NAMES.brief) {
      const brief = await companyBrief(env, companyId, {
        windowHours: typeof p.windowHours === "number" ? p.windowHours : undefined,
        sectionMs: typeof p.sectionMs === "number" ? p.sectionMs : undefined,
        totalMs: typeof p.totalMs === "number" ? p.totalMs : undefined,
      });
      const stuck = brief.stuckFlows.length ? ` ${brief.stuckFlows.length} stuck ${brief.stuckFlows.length === 1 ? "stage" : "stages"} in the flows.` : "";
      const healthText = brief.health.healthAvailable === false ? "unavailable" : brief.health.status;
      return toolOk(`${brief.today} ${brief.waiting.length} waiting, health ${healthText}, ${brief.agents.length} agents.${stuck}`, brief);
    }
    if (name === TOOL_NAMES.health) {
      const brief = await companyBrief(env, companyId, {
        sectionMs: typeof p.sectionMs === "number" ? p.sectionMs : undefined,
        totalMs: typeof p.totalMs === "number" ? p.totalMs : undefined,
      });
      const include = p.includeWarnings !== false;
      const problems = brief.health.problems.filter((c) => include || c.status === "bad");
      const unavailableSections = brief.degraded.filter((s) => s === "snapshots" || s === "ownChecks");
      const degradedText = brief.degraded.length > 0 ? ` ${brief.degraded.join(", ")} unavailable (timed out).` : "";
      let summary: string;
      if (unavailableSections.length > 0) {
        summary = `health unavailable (${unavailableSections.join(", ")} timed out).`;
      } else if (brief.degraded.length > 0 || problems.length > 0 || brief.health.agentAlerts.length > 0) {
        summary = `${problems.length} health ${problems.length === 1 ? "item" : "items"}, ${brief.health.agentAlerts.length} agent ${brief.health.agentAlerts.length === 1 ? "alert" : "alerts"}.${degradedText}`;
      } else {
        summary = "All systems ok.";
      }
      return toolOk(summary, {
        status: brief.health.status,
        healthAvailable: brief.health.healthAvailable,
        problems,
        agentAlerts: brief.health.agentAlerts,
        degraded: brief.degraded,
      });
    }
    if (name === TOOL_NAMES.waiting) {
      const brief = await companyBrief(env, companyId, {
        sectionMs: typeof p.sectionMs === "number" ? p.sectionMs : undefined,
        totalMs: typeof p.totalMs === "number" ? p.totalMs : undefined,
      });
      const unavailableSections = brief.degraded.filter((s) => s === "snapshots" || s === "ownChecks");
      let summary: string;
      if (unavailableSections.length > 0) {
        summary = `Waiting list incomplete: ${unavailableSections.join(", ")} unavailable (timed out).`;
      } else if (brief.waiting.length === 0 && brief.degraded.length === 0) {
        summary = "Nothing waits on the owner.";
      } else {
        const degradedText = brief.degraded.length > 0 ? ` Waiting list incomplete: ${brief.degraded.join(", ")} unavailable (timed out).` : "";
        summary = `${brief.waiting.length} ${brief.waiting.length === 1 ? "item waits" : "items wait"} on the owner.${degradedText}`;
      }
      if (brief.others.count > 0) summary += ` ${brief.others.count} wait on others${brief.others.escalated > 0 ? `, ${brief.others.escalated} escalated to PiB` : ""}.`;
      return toolOk(summary, { items: brief.waiting, count: brief.waiting.length, others: brief.others, degraded: brief.degraded });
    }
    if (name === TOOL_NAMES.scorecards) {
      const brief = await companyBrief(env, companyId, { windowHours: 168 });
      return toolOk(`${brief.agents.length} agent scorecards.`, { items: brief.agents, count: brief.agents.length });
    }
    if (name === TOOL_NAMES.postBrief) {
      const body = typeof p.body === "string" ? p.body : "";
      const result = await postDailyBrief(env, companyId, body, run.agentId ?? null);
      return toolOk(result.created ? "Posted the brief on this week's new Daily brief issue." : "Posted the brief on this week's Daily brief issue.", result);
    }
    return toolFail(`Unknown tool ${name}`);
  } catch (error) {
    return toolFail(message(error));
  }
}

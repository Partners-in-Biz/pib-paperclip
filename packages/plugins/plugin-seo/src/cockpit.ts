/**
 * SEO snapshot for the Company Cockpit (`GET /cockpit` and the hourly
 * `cockpit.snapshot` event, kit cockpit.ts). Read-only and cheap: a few
 * SELECTs on our own tables plus kit job/state reads. No Google, Bing or
 * PageSpeed calls and no secret resolves. Every part is wrapped so one
 * failing query never breaks the snapshot.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  cleanFlowReports,
  configSaved,
  decisionStats,
  emptySnapshot,
  jobHealth,
  linkedAgentId,
  publishCockpitSnapshot,
  readConfig,
  type ActivityItem,
  type CockpitKpi,
  type CockpitSnapshot,
  type FlowStageReport,
  type HealthCheck,
  type QualityMetric,
  type Tone,
  type WaitingItem,
  type WaitsOn,
} from "@partnersinbiz/pib-plugin-kit";
import { teamSetupPath } from "@partnersinbiz/pib-plugin-kit/team";
import { parseSeoConfig } from "./config.js";
import { AGENT_KEY, DAILY_JOB_KEY, WEEKLY_JOB_KEY } from "./constants.js";
import * as db from "./db.js";
import { t } from "./db.js";
import { PLAYBOOK_ITEM_KEY } from "./engine/items.js";
import { agentTrouble, projectFixPath, RUNS_FIX, RUNS_TROUBLE, stuckText } from "./engine/due.js";
import { plainError } from "./engine/plain.js";
import { sprintClock } from "./engine/sprint.js";
import { localDate } from "./engine/time.js";
import type { NeedsYouItem } from "./engine/needs-you.js";
import { isRehearsalSprint } from "./engine/rehearsal.js";
import { sprintPagePath } from "./engine/scope.js";
import { PLUGIN_ID } from "./namespace.js";
import { createEnv, type Env } from "./service/common.js";
import { announcementLine, processAnnouncements } from "./service/handoff.js";
import { SEO_ROLE } from "./service/hire.js";
import { hasPageLock, MAX_GRANT_PAGES, pageApplyRefusal, signoffRefusal, taskPageSet } from "./service/page-apply.js";
import { activeTotals, isActiveSprint, sprintOverviews, type ActiveTotals, type SprintOverview } from "./service/overview.js";
import { seoOn } from "./service/setup-status.js";
import { delegateAgentIds } from "./service/signoff.js";

type Scoped = { sprint_id: string; site_name: string; client_kind: string | null; client_ref: string | null; client_name: string | null };

/** A rehearsal sprint (a `.invalid` fixture site or the canary client) never asks the owner for anything (PAR-13579). */
const notRehearsal = (row: { site_url?: string | null; client_ref: string | null }): boolean => !isRehearsalSprint({ siteUrl: row.site_url, clientRef: row.client_ref });

const RUNNING = "('pre_launch', 'active', 'compounding')";

/** The SEO agent as the snapshot needs it: its status decides whether due work is stuck. */
interface AgentView {
  id: string;
  name: string | null;
  status: string | null;
}
const STALE_NEEDS_YOU_DAYS = 7;

function count(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function clip(value: string, max: number): string {
  const chars = Array.from(value.replace(/\s+/g, " ").trim());
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`;
}

function prefix(row: Pick<Scoped, "client_name" | "client_ref">): string {
  return row.client_ref ? `[${row.client_name ?? row.client_ref}] ` : "";
}

/** The sprint's SEO page, in its scope (`&client=` for client sprints). */
export function sprintHref(row: Pick<Scoped, "sprint_id" | "client_kind" | "client_ref">, tab?: string): string {
  const scope = row.client_ref ? { kind: row.client_kind === "contact" ? ("contact" as const) : ("company" as const), id: row.client_ref } : null;
  return sprintPagePath("/seo", row.sprint_id, scope, tab ? { tab } : {});
}

export function healthTone(score: number): Tone {
  return score >= 70 ? "ok" : score >= 40 ? "warn" : "bad";
}

async function part<T>(ctx: PluginContext, label: string, run: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await run();
  } catch (error) {
    ctx.logger.info("SEO cockpit part failed", { part: label, error: error instanceof Error ? error.message : String(error) });
    return fallback;
  }
}

function json<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

/** Active sprints (running with a 90-day plan; service/overview.ts), oldest first. */
async function activeSprints(ctx: PluginContext, companyId: string): Promise<db.Sprint[]> {
  return (await db.listSprints(ctx.db, companyId)).filter(isActiveSprint).reverse();
}

// ── KPIs ────────────────────────────────────────────────────────────────────

export function sprintDayLabel(days: number[]): string | null {
  const known = days.filter((d) => Number.isFinite(d));
  if (known.length === 0) return null;
  const fmt = (d: number) => (d < 0 ? `starts in ${-d}d` : `day ${d}/90`);
  if (known.length === 1) return fmt(known[0]!).replace(/^d/, "D").replace(/^s/, "S");
  const min = Math.min(...known);
  const max = Math.max(...known);
  return min === max ? fmt(min) : `days ${Math.max(min, 0)}–${max} of 90`;
}

async function kpis(
  ctx: PluginContext,
  companyId: string,
  sprints: db.Sprint[],
  input: { today: string; overviews: Map<string, SprintOverview>; agent: AgentView | null },
): Promise<CockpitKpi[]> {
  const rows = await ctx.db.query<Record<string, string | null>>(
    `SELECT
       (SELECT count(*) FROM ${t("sprint_tasks")} WHERE company_id = $1 AND status = 'done' AND completed_at >= now() - interval '7 days')::text AS done_7d,
       (SELECT count(*) FROM ${t("keywords")} w JOIN ${t("sprints")} s ON s.id = w.sprint_id
          WHERE w.company_id = $1 AND s.status IN ${RUNNING} AND w.retired_at IS NULL AND w.current_position > 0 AND w.current_position <= 10)::text AS top10,
       (SELECT count(*) FROM ${t("keywords")} w JOIN ${t("sprints")} s ON s.id = w.sprint_id
          WHERE w.company_id = $1 AND s.status IN ${RUNNING} AND w.retired_at IS NULL)::text AS tracked,
       (SELECT sum((i.stats->'siteTotals'->>'clicks')::numeric) FROM ${t("integrations")} i JOIN ${t("sprints")} s ON s.id = i.sprint_id
          WHERE i.company_id = $1 AND s.status IN ${RUNNING} AND i.provider = 'gsc' AND i.stats->'siteTotals'->>'clicks' IS NOT NULL
            AND i.last_pull_at >= now() - interval '3 days')::text AS clicks,
       (SELECT count(*) FROM ${t("playbook_changes")} WHERE company_id = $1 AND status = 'pending')::text AS playbook_pending,
       (SELECT sum(w.organic_sessions) FROM ${t("analytics_weeks")} w JOIN ${t("sprints")} s ON s.id = w.sprint_id
          WHERE w.company_id = $1 AND s.status IN ${RUNNING} AND s.ga4_enabled AND w.week_start > current_date - 36 AND w.week_start + 6 < current_date)::text AS organic_visits,
       (SELECT min(g.score) FROM (SELECT DISTINCT ON (a.sprint_id) a.sprint_id, a.score FROM ${t("geo_audits")} a WHERE a.company_id = $1 ORDER BY a.sprint_id, a.audited_at DESC) g
          JOIN ${t("sprints")} s ON s.id = g.sprint_id WHERE s.status IN ${RUNNING} AND s.geo_enabled)::text AS ai_readiness`,
    [companyId],
  );
  const r = rows[0] ?? {};
  const done = count(r.done_7d);
  const top10 = count(r.top10);
  const tracked = count(r.tracked);
  // Due, overdue and stuck: the SEO page's definitions (engine/due.ts), so both show the same numbers.
  const totals = activeTotals(sprints, input.overviews);
  const out: CockpitKpi[] = [
    {
      key: "seo_active_sprints",
      label: "Active SEO sprints",
      value: String(sprints.length),
      raw: sprints.length,
      tone: "neutral",
      delta: sprintDayLabel(sprints.map((s) => sprintClock(s.startDate, input.today).day)),
      href: "/seo",
      group: "marketing",
    },
    { key: "seo_tasks_done_7d", label: "SEO tasks done (7 days)", value: String(done), raw: done, tone: sprints.length > 0 && done === 0 ? "warn" : "neutral", href: "/seo", group: "marketing" },
    {
      key: "seo_overdue_tasks",
      label: "Overdue SEO tasks",
      value: String(totals.overdue),
      raw: totals.overdue,
      tone: totals.overdue > 10 ? "bad" : totals.overdue > 0 ? "warn" : "ok",
      delta: totals.due ? `${totals.due} due now; overdue = open a week after its day` : "nothing due",
      href: "/seo",
      group: "marketing",
    },
  ];
  if (totals.stuck > 0) {
    // Agent trouble is fixed in Setup → Team; runs that stop at the workspace check on the site's project.
    const agentStuck = totals.stuck > totals.stuckRuns;
    out.push({
      key: "seo_stuck_tasks",
      label: "Stuck SEO tasks",
      value: String(totals.stuck),
      raw: totals.stuck,
      tone: "bad",
      delta: `${stuckText(totals, input.agent)}: ${agentStuck ? "fix in Setup → Team" : "fix the project's Codebase"}`,
      href: agentStuck ? teamSetupPath("seo-specialist") : projectFixPath(totals.runsProjectIds),
      group: "marketing",
    });
  }
  out.push({ key: "seo_keywords_top10", label: "Keywords in the top 10", value: String(top10), raw: top10, tone: "neutral", delta: tracked ? `of ${tracked} tracked` : null, href: "/seo", group: "marketing" });
  if (r.clicks != null) {
    const clicks = Math.round(count(r.clicks));
    out.push({ key: "seo_clicks", label: "Search clicks (last 8 days, Search Console)", value: clicks.toLocaleString("en-US"), raw: clicks, tone: "neutral", href: "/seo", group: "marketing" });
  }
  // Organic visits from Google Analytics (the last four completed weeks) and AI-search readiness: only for sprints a person
  // switched them on for, and only once there are numbers.
  if (r.organic_visits != null) {
    const visits = Math.round(count(r.organic_visits));
    out.push({ key: "seo_organic_visits", label: "Organic visits (last 4 weeks, Google Analytics)", value: visits.toLocaleString("en-US"), raw: visits, tone: "neutral", href: "/seo", group: "marketing" });
  }
  if (r.ai_readiness != null) {
    const readiness = Math.round(count(r.ai_readiness));
    out.push({ key: "seo_ai_readiness", label: sprints.length > 1 ? "AI-search readiness (lowest sprint)" : "AI-search readiness", value: `${readiness}/100`, raw: readiness, tone: readiness >= 65 ? "ok" : readiness >= 40 ? "warn" : "bad", delta: "what AI answer engines can read and quote", href: "/seo", group: "marketing" });
  }
  const playbookPending = count(r.playbook_pending);
  if (playbookPending > 0) {
    out.push({
      key: "seo_playbook_changes_pending",
      label: "SEO playbook changes to decide",
      value: String(playbookPending),
      raw: playbookPending,
      tone: "warn",
      delta: "learned from measured optimizations",
      href: "/seo",
      group: "marketing",
    });
  }
  const scores = sprints.map((s) => (s.health as { score?: unknown }).score).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  if (scores.length > 0) {
    const score = Math.round(Math.min(...scores));
    out.push({ key: "seo_health_score", label: scores.length > 1 ? "SEO health (lowest sprint)" : "SEO health", value: `${score}/100`, raw: score, tone: healthTone(score), href: "/seo", group: "marketing" });
  }
  return out;
}

// ── health ──────────────────────────────────────────────────────────────────

interface IntegrationRow extends Scoped {
  provider: string;
  status: string;
  last_error: string | null;
  last_pull_at: string | null;
  updated_at: string | null;
}

/**
 * Search Console, PageSpeed and Bing problems in plain words (engine/plain.ts;
 * the raw error stays on the sprint's Integrations tab under Details). One
 * that clears on its own, like the free PageSpeed daily limit, is not a check.
 */
export function integrationChecks(rows: IntegrationRow[]): HealthCheck[] {
  const checks: HealthCheck[] = [];
  for (const row of rows) {
    const where = `${prefix(row)}${row.site_name}`;
    const href = sprintHref(row, "integrations");
    if (row.provider === "gsc") {
      if (row.status === "needs_reconnect" || row.status === "error" || row.last_error) {
        const plain = plainError(row.last_error, "gsc");
        checks.push({
          key: `gsc:${row.sprint_id}`,
          title: `Search Console pull failing: ${where}`,
          status: "bad",
          detail: plain ? plain.text : row.status === "needs_reconnect" ? "Google turned down the saved Search Console sign-in." : `Connection status: ${row.status.replace("_", " ")}.`,
          href,
          fix: "Check the service account has access to the property (or reconnect Search Console) on the sprint's Integrations tab.",
          since: row.updated_at,
        });
      } else {
        checks.push({
          key: `gsc:${row.sprint_id}`,
          title: `Search Console data is old: ${where}`,
          status: "warn",
          detail: row.last_pull_at ? `Last pull ${row.last_pull_at.slice(0, 10)}.` : "No pull yet.",
          href,
          fix: "The daily run pulls it each morning; check the daily SEO job and the service account.",
          since: row.last_pull_at,
        });
      }
    } else {
      const plain = plainError(row.last_error, row.provider === "bing" ? "bing" : "pagespeed");
      if (plain && !plain.needsPerson && plain.tone === "info") continue;
      checks.push({
        key: `${row.provider}:${row.sprint_id}`,
        title: `${row.provider === "bing" ? "Bing" : "PageSpeed"} check failing: ${where}`,
        status: "warn",
        detail: plain?.text ?? "The check failed; the next daily run tries again.",
        href,
        fix: row.provider === "bing" ? "Check the Bing Webmaster API key in the SEO settings." : "Check the PageSpeed API key in the SEO settings, and that the page opens in a browser.",
        since: row.updated_at,
      });
    }
  }
  return checks;
}

/**
 * Task runs that stop at the host's workspace check
 * (`workspace_validation_failed`: the project has no checkout of the site repo
 * on the server). Nothing the SEO agent does on those tasks runs. Pure.
 */
export function runsChecks(sprints: db.Sprint[], overviews: Map<string, SprintOverview>): HealthCheck[] {
  const failing = sprints
    .map((sprint) => ({ sprint, numbers: overviews.get(sprint.id)?.numbers }))
    .filter((row) => (row.numbers?.stuckRuns ?? 0) > 0);
  if (failing.length === 0) return [{ key: "seo-runs", title: "SEO task runs", status: "ok" }];
  const total = failing.reduce((sum, row) => sum + (row.numbers?.stuckRuns ?? 0), 0);
  const where = failing
    .slice(0, 3)
    .map(({ sprint, numbers }) => `${sprint.clientRef ? `[${sprint.clientName ?? sprint.clientRef}] ` : ""}${sprint.siteName}${sprint.repoUrl ? ` (${sprint.repoUrl})` : ""}: ${plural(numbers?.stuckRuns ?? 0, "task")}`)
    .join("; ");
  return [{
    key: "seo-runs",
    title: "SEO tasks can't start: no checkout of the site repo on the server",
    status: "bad",
    detail: `${plural(total, "task")} stopped at the workspace check before the agent started (workspace_validation_failed). ${where}.`,
    href: projectFixPath(failing.flatMap((row) => row.numbers?.runsProjectIds ?? [])),
    fix: RUNS_FIX,
  }];
}

/** Open Needs you items waiting longer than a week, per sprint. Pure. */
export function staleNeedsYou(digests: Array<Scoped & { items: unknown }>, now: Date): HealthCheck[] {
  const cutoff = now.getTime() - STALE_NEEDS_YOU_DAYS * 24 * 3600_000;
  const out: HealthCheck[] = [];
  for (const d of digests) {
    const stale = json<NeedsYouItem[]>(d.items, []).filter((i) => i.status === "open" && !i.optional && Date.parse(i.addedAt) < cutoff);
    if (stale.length === 0) continue;
    const oldest = stale.map((i) => i.addedAt).sort()[0] ?? null;
    out.push({
      key: `needs-you:${d.sprint_id}`,
      title: `Needs you items waiting over a week: ${prefix(d)}${d.site_name}`,
      status: "warn",
      detail: `${plural(stale.length, "item")}: ${stale.slice(0, 3).map((i) => i.title).join("; ")}${stale.length > 3 ? "…" : ""}`,
      href: sprintHref(d, "integrations"),
      fix: "Do the steps on the sprint's SEO page → Integrations, and mark each item done when it is.",
      since: oldest,
    });
  }
  return out;
}

async function healthChecks(ctx: PluginContext, companyId: string, sprints: db.Sprint[], overviews: Map<string, SprintOverview>): Promise<HealthCheck[]> {
  const checks: HealthCheck[] = await Promise.all([
    part(ctx, "job:daily", () => jobHealth(ctx, DAILY_JOB_KEY, "Daily SEO run", 60), { key: `job:${DAILY_JOB_KEY}`, title: "Daily SEO run", status: "ok" as const }),
    part(ctx, "job:weekly", () => jobHealth(ctx, WEEKLY_JOB_KEY, "Weekly SEO review", 7 * 24 * 60), { key: `job:${WEEKLY_JOB_KEY}`, title: "Weekly SEO review", status: "ok" as const }),
  ]);
  if (sprints.length === 0) return checks;
  checks.push(...runsChecks(sprints, overviews));
  const integrations = await part(
    ctx,
    "integrations",
    () =>
      ctx.db.query<IntegrationRow>(
        `SELECT i.provider, i.status, i.last_error, i.last_pull_at::text AS last_pull_at, i.updated_at::text AS updated_at,
                s.id AS sprint_id, s.site_name, s.client_kind, s.client_ref, s.client_name
           FROM ${t("integrations")} i JOIN ${t("sprints")} s ON s.id = i.sprint_id
          WHERE i.company_id = $1 AND s.status IN ${RUNNING}
            AND ((i.provider = 'gsc' AND (i.status IN ('needs_reconnect', 'error') OR (i.status = 'connected' AND (i.last_error IS NOT NULL OR i.last_pull_at IS NULL OR i.last_pull_at < now() - interval '3 days'))))
                 OR (i.provider IN ('bing', 'pagespeed') AND i.status = 'enabled' AND i.last_error IS NOT NULL))
          ORDER BY s.created_at LIMIT 30`,
        [companyId],
      ),
    [] as IntegrationRow[],
  );
  checks.push(...integrationChecks(integrations));
  if (!integrations.some((i) => i.provider === "gsc")) checks.push({ key: "gsc", title: "Search Console pulls", status: "ok" });

  // Service account: configured in the settings (checked without resolving the secret).
  const config = await part(ctx, "config", () => readConfig(ctx, companyId), {} as Record<string, unknown>);
  const google = (config.google && typeof config.google === "object" ? config.google : {}) as Record<string, unknown>;
  const connected = await part(
    ctx,
    "gsc-connected",
    async () => {
      const rows = await ctx.db.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${t("integrations")} i JOIN ${t("sprints")} s ON s.id = i.sprint_id
          WHERE i.company_id = $1 AND s.status IN ${RUNNING} AND i.provider = 'gsc' AND i.status = 'connected' AND i.property_url IS NOT NULL`,
        [companyId],
      );
      return count(rows[0]?.n);
    },
    0,
  );
  if (!google.serviceAccountJson && connected < sprints.length) {
    checks.push({
      key: "service-account",
      title: "Google service account not set",
      status: "warn",
      detail: `${plural(sprints.length - connected, "active sprint")} without Search Console data. The agent verifies sites and pulls rankings through the service account.`,
      href: "/company/settings/instance/plugins",
      fix: "Add the service account JSON key in the SEO plugin settings (Google → Service account).",
    });
  } else {
    checks.push({ key: "service-account", title: "Google service account", status: "ok" });
  }

  const digests = await part(
    ctx,
    "needs-you",
    () =>
      ctx.db.query<Scoped & { items: unknown }>(
        `SELECT n.items, s.id AS sprint_id, s.site_name, s.client_kind, s.client_ref, s.client_name
           FROM ${t("needs_you")} n JOIN ${t("sprints")} s ON s.id = n.sprint_id
          WHERE n.company_id = $1 AND n.status = 'open' AND s.status IN ${RUNNING} ORDER BY n.week_start DESC LIMIT 30`,
        [companyId],
      ),
    [] as Array<Scoped & { items: unknown }>,
  );
  checks.push(...staleNeedsYou(digests, new Date()));
  checks.push(...(await part(ctx, "announcements", () => announcementChecks(ctx, companyId), [] as HealthCheck[])));
  return checks;
}

interface AnnouncementRow extends Scoped {
  key: string;
  url: string | null;
  status: string;
  last_error: string | null;
  queued_at: string | null;
}

/** Pages marked live that Social has not been told about for 3 days (they never answered 200). Pure. */
export function stuckAnnouncementChecks(rows: AnnouncementRow[]): HealthCheck[] {
  if (rows.length === 0) return [{ key: "social-handoff", title: "Live pages handed to Social", status: "ok" }];
  const first = rows[0]!;
  return [{
    key: "social-handoff",
    title: "Live pages not handed to Social",
    status: "warn",
    detail: `${plural(rows.length, "page")} marked live never answered 200, so Social was not told: ${rows.slice(0, 3).map((r) => `${prefix(r)}${r.url ?? r.key}`).join("; ")}.`,
    href: sprintHref(first, "content"),
    fix: announcementLine({ key: first.key, status: "stuck", lastError: first.last_error, url: first.url }),
    since: first.queued_at,
  }];
}

async function announcementChecks(ctx: PluginContext, companyId: string): Promise<HealthCheck[]> {
  const rows = await ctx.db.query<AnnouncementRow>(
    `SELECT a.key, a.url, a.status, a.last_error, a.queued_at::text AS queued_at, s.id AS sprint_id, s.site_name, s.client_kind, s.client_ref, s.client_name
       FROM ${t("announcements")} a JOIN ${t("sprints")} s ON s.id = a.sprint_id
      WHERE a.company_id = $1 AND a.status = 'stuck' ORDER BY a.queued_at LIMIT 20`,
    [companyId],
  );
  return stuckAnnouncementChecks(rows);
}

// ── waiting ─────────────────────────────────────────────────────────────────

const KIND: Record<NeedsYouItem["kind"], WaitingItem["kind"]> = {
  grant: "grant",
  review: "review",
  pr: "review",
  message: "judgement",
  task: "other",
  indexing: "other",
};

type DigestRow = Scoped & { site_url?: string | null; items: unknown; issue_id: string | null };
type ProposalRow = Scoped & { site_url?: string | null; id: string; subject: string; proposed_action: string; approval_issue_id: string | null; created_at: string | null };

/** What waits on a person: open, required Needs you items (deduped per sprint) and optimization proposals to approve. */
export interface WaitingData {
  pending: Array<{ item: NeedsYouItem; digest: DigestRow }>;
  proposals: ProposalRow[];
}

/** Needs you item kinds that are a sign-off of a site change or content (the rest are grants, messages and tasks). */
export const SIGNOFF_KINDS = new Set<NeedsYouItem["kind"]>(["review", "pr"]);

/** Task types whose sign-off is a send to somebody outside (review asks, link asks, pitches, community posts, announcements): never the delegate's. */
export const OUTREACH_TASK_TYPES = new Set(["review-requests", "link-trade-dm", "guest-post-pitch", "community-post", "geo-citation-outreach", "audit-announce"]);

/**
 * One row per task: a sign-off, its `task:` line and a re-added copy from a later week all name the same single task.
 * The first row for a (sprint, task) wins, sign-offs (review, pr) before the rest. Rows with no or several tasks stay.
 */
export function dedupeByTask<T extends { item: NeedsYouItem; digest: { sprint_id: string } }>(rows: T[]): T[] {
  const rank = (r: T) => (SIGNOFF_KINDS.has(r.item.kind) ? 0 : 1);
  const taken = new Set<string>();
  const drop = new Set<T>();
  for (const row of [...rows].sort((a, b) => rank(a) - rank(b))) {
    const ids = row.item.taskIds ?? [];
    if (ids.length !== 1) continue;
    const k = `${row.digest.sprint_id}:${ids[0]}`;
    if (taken.has(k)) drop.add(row);
    else taken.add(k);
  }
  return rows.filter((r) => !drop.has(r));
}

async function loadWaiting(ctx: PluginContext, companyId: string): Promise<WaitingData> {
  const digests = await ctx.db.query<DigestRow>(
    `SELECT n.items, n.issue_id, s.id AS sprint_id, s.site_name, s.site_url, s.client_kind, s.client_ref, s.client_name
       FROM ${t("needs_you")} n JOIN ${t("sprints")} s ON s.id = n.sprint_id
      WHERE n.company_id = $1 AND n.status = 'open' AND s.status IN ${RUNNING} ORDER BY n.week_start DESC LIMIT 30`,
    [companyId],
  );
  const seen = new Set<string>();
  const candidates: WaitingData["pending"] = [];
  for (const digest of digests.filter(notRehearsal)) {
    for (const item of json<NeedsYouItem[]>(digest.items, [])) {
      const key = `seo:needs-you:${digest.sprint_id}:${item.key}`;
      if (item.status !== "open" || item.optional || seen.has(key)) continue;
      seen.add(key);
      candidates.push({ item, digest });
    }
  }
  const pending = dedupeByTask(candidates);
  // In safe (and off) autopilot the owner approves each optimization.
  const proposals = await ctx.db.query<ProposalRow>(
    `SELECT o.id, o.subject, o.proposed_action, o.approval_issue_id, o.created_at::text AS created_at,
            s.id AS sprint_id, s.site_name, s.site_url, s.client_kind, s.client_ref, s.client_name
       FROM ${t("optimizations")} o JOIN ${t("sprints")} s ON s.id = o.sprint_id
      WHERE o.company_id = $1 AND o.status = 'proposed' AND s.autopilot_mode <> 'full' AND s.status IN ${RUNNING}
      ORDER BY o.created_at LIMIT 20`,
    [companyId],
  );
  return { pending, proposals: proposals.filter(notRehearsal) };
}

/** The Previews tab, filtered to the previews that wait for a decision. */
export function previewsHref(row: Pick<Scoped, "sprint_id" | "client_kind" | "client_ref">): string {
  return `${sprintHref(row, "previews")}&filter=awaiting`;
}

type AwaitingRow = Scoped & { n: number; since: string | null };

/** Same rule as the tab badge and the Awaiting chip: pending, any review state, not expired, newest preview of each page of a task. */
async function awaitingPreviews(ctx: PluginContext, companyId: string): Promise<{ sprints: AwaitingRow[]; tasks: Set<string> }> {
  const rows = await ctx.db.query<Scoped & { site_url?: string | null; n: string; since: string | null; task_ids: string[] | null }>(
    `SELECT s.id AS sprint_id, s.site_name, s.site_url, s.client_kind, s.client_ref, s.client_name, count(*) AS n, min(l.created_at)::text AS since,
            array_remove(array_agg(DISTINCT l.task_id), NULL) AS task_ids
       FROM (SELECT DISTINCT ON (sprint_id, task_id, page_url) sprint_id, status, review_status, expires_at, created_at, task_id
               FROM ${t("previews")} WHERE company_id = $1 AND status <> 'cancelled' ORDER BY sprint_id, task_id, page_url, created_at DESC) l
       JOIN ${t("sprints")} s ON s.id = l.sprint_id
      WHERE l.status = 'pending' AND l.expires_at > now() AND s.status IN ${RUNNING}
      GROUP BY s.id ORDER BY min(l.created_at) LIMIT 30`,
    [companyId],
  );
  const real = rows.filter(notRehearsal);
  const tasks = new Set<string>();
  for (const r of real) for (const id of r.task_ids ?? []) tasks.add(`${r.sprint_id}:${id}`);
  return { sprints: real.map((r) => ({ ...r, n: Number(r.n) })), tasks };
}

/**
 * PAR-10548 T5: who a one-task sign-off (review or pr) waits on. The first sign-off delegate when the delegate's own gate
 * would let it decide it; otherwise null, so it stays the owner's. A page change set on a page-locked site (WordPress,
 * pr_only) uses the page grant gate (`pageApplyRefusal`, the same check approve-page-apply runs: every page of the task, no
 * review comment). PAR-13579: every other sign-off of kind `review` (a repo or merge_seo_scope sprint, or a task that names
 * no page) has no page lock to open, so `signoffRefusal` decides it; a `pr` merge on those sprints stays with the owner.
 * A failed read is null, never a guess.
 */
export async function delegateWaitsOn(env: Env, companyId: string, sprintId: string, taskId: string, delegate: string | null, kind: NeedsYouItem["kind"] = "review"): Promise<WaitsOn | null> {
  if (!delegate) return null;
  try {
    const sprint = await db.getSprint(env.ctx.db, companyId, sprintId);
    const task = sprint ? await db.getTask(env.ctx.db, companyId, taskId) : null;
    if (!sprint || !task || task.sprintId !== sprint.id) return null;
    // PAR-16446: outreach is a send the owner or client makes; no delegate may sign it off, so it stays on the owner's list.
    if (OUTREACH_TASK_TYPES.has(task.taskType)) return null;
    const actor = { kind: "agent" as const, agentId: delegate, runId: null, responsibleUserId: null };
    const pageUrls = hasPageLock(sprint) ? await taskPageSet(env, companyId, task, sprint.siteUrl) : [];
    if (pageUrls.length > MAX_GRANT_PAGES) return null;
    const refusal = pageUrls.length > 0
      ? await pageApplyRefusal(env, companyId, actor, { sprintId, taskId, pageUrls, reviewCommentId: null })
      : kind === "review" ? await signoffRefusal(env, companyId, actor, { sprintId, taskId }) : "A merge stays with the owner.";
    return refusal === null ? { kind: "agent", agentId: delegate } : null;
  } catch (error) {
    env.ctx.logger.info("SEO cockpit waitsOn check failed", { sprintId, taskId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

async function waitingItems(ctx: PluginContext, companyId: string, data: WaitingData): Promise<WaitingItem[]> {
  const items: WaitingItem[] = [];
  const { pending, proposals } = data;
  // Sign-offs are approved on the task's own issue (the owner marks it done).
  const reviewTaskIds = pending.filter((p) => p.item.kind === "review" && p.item.taskIds?.length === 1).map((p) => p.item.taskIds![0]!);
  const taskIssues = new Map<string, string>();
  if (reviewTaskIds.length > 0) {
    const rows = await ctx.db.query<{ id: string; issue_id: string | null }>(
      `SELECT id, issue_id FROM ${t("sprint_tasks")} WHERE company_id = $1 AND id IN (SELECT jsonb_array_elements_text($2::jsonb))`,
      [companyId, JSON.stringify(reviewTaskIds)],
    );
    for (const row of rows) if (row.issue_id) taskIssues.set(row.id, row.issue_id);
  }
  // PAR-9131 T6: one line per sprint for the previews that await a decision; Needs you lines about a preview decision open the same list.
  const awaiting = await awaitingPreviews(ctx, companyId);
  for (const a of awaiting.sprints) {
    items.push({
      key: `seo:previews:${a.sprint_id}`,
      title: `${prefix(a)}${plural(a.n, "preview")} ${a.n === 1 ? "awaits" : "await"} your decision`,
      why: "The Reviewer passed them. Approve or decline each one in the Previews tab; nothing changes on the site until a person has decided.",
      href: previewsHref(a),
      issueId: null,
      kind: "review",
      since: a.since,
    });
  }
  // The delegate is read once, only when a one-task sign-off is open; an empty list or a failed read means none.
  const env = createEnv(ctx);
  const oneTaskSignoff = (item: NeedsYouItem) => SIGNOFF_KINDS.has(item.kind) && item.taskIds?.length === 1;
  // PAR-13992: the playbook batch and the safe-autopilot optimization proposals also wait on the delegate (it may decide them).
  const playbookItem = (item: NeedsYouItem) => item.key === PLAYBOOK_ITEM_KEY;
  const delegate = pending.some((p) => oneTaskSignoff(p.item) || playbookItem(p.item)) || proposals.length > 0 ? (await delegateAgentIds(env, companyId))[0] ?? null : null;
  const waits = await Promise.all(pending.map(async ({ item, digest }): Promise<WaitsOn | null> => (oneTaskSignoff(item)
    ? delegateWaitsOn(env, companyId, digest.sprint_id, item.taskIds![0]!, delegate, item.kind)
    : playbookItem(item) && delegate ? { kind: "agent", agentId: delegate } : null)));
  for (const [index, { item, digest }] of pending.entries()) {
    const taskIssue = item.kind === "review" && item.taskIds?.length === 1 ? taskIssues.get(item.taskIds[0]!) ?? null : null;
    const waitsOn = waits[index] ?? null;
    items.push({
      key: `seo:needs-you:${digest.sprint_id}:${item.key}`,
      title: `${prefix(digest)}${item.title}`,
      why: clip(item.why || "Only a person can do this for the SEO sprint.", 300),
      href: item.key.startsWith("approval-email:") || (item.taskIds?.length === 1 && awaiting.tasks.has(`${digest.sprint_id}:${item.taskIds[0]}`))
        ? previewsHref(digest)
        : sprintHref(digest, item.key === PLAYBOOK_ITEM_KEY ? "playbook" : "integrations"),
      issueId: taskIssue ?? digest.issue_id,
      kind: KIND[item.kind] ?? "other",
      since: item.addedAt ?? null,
      ...(waitsOn ? { waitsOn } : {}),
    });
  }
  for (const p of proposals) {
    items.push({
      key: `seo:optimization:${p.id}`,
      title: `${prefix(p)}Approve an SEO change: ${clip(p.subject, 80)}`,
      why: clip(`In safe autopilot the owner approves each optimization. Proposed: ${p.proposed_action}`, 300),
      href: sprintHref(p, "optimizations"),
      issueId: p.approval_issue_id,
      kind: "judgement",
      since: p.created_at,
      ...(delegate ? { waitsOn: { kind: "agent" as const, agentId: delegate } } : {}),
    });
  }
  return items;
}

// ── activity ────────────────────────────────────────────────────────────────

async function activityItems(ctx: PluginContext, companyId: string): Promise<ActivityItem[]> {
  const out: ActivityItem[] = [];
  const tasks = await ctx.db.query<Scoped & { title: string; completed_at: string; completed_by: string | null; by_kind: string | null; links: unknown }>(
    `SELECT k.title, k.completed_at::text AS completed_at, k.completed_by, k.evidence->>'byKind' AS by_kind, k.evidence->'links' AS links,
            s.id AS sprint_id, s.site_name, s.client_kind, s.client_ref, s.client_name
       FROM ${t("sprint_tasks")} k JOIN ${t("sprints")} s ON s.id = k.sprint_id
      WHERE k.company_id = $1 AND k.status = 'done' AND k.completed_at IS NOT NULL ORDER BY k.completed_at DESC LIMIT 10`,
    [companyId],
  );
  for (const task of tasks) {
    const merged = /^Merge the approved PR: /.test(task.title);
    const pr = json<unknown[]>(task.links, []).some((l) => typeof l === "string" && /github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(l));
    out.push({
      at: task.completed_at,
      text: merged
        ? `${prefix(task)}Merged the approved PR for "${clip(task.title.replace(/^Merge the approved PR: /, ""), 60)}" (${task.site_name})`
        : `${prefix(task)}Completed "${clip(task.title, 60)}"${pr ? " with a PR" : ""} (${task.site_name})`,
      href: sprintHref(task),
      agentId: task.by_kind === "agent" ? task.completed_by : null,
    });
  }
  const measured = await ctx.db.query<Scoped & { subject: string; result: string | null; measured_at: string }>(
    `SELECT o.subject, o.result, o.measured_at::text AS measured_at, s.id AS sprint_id, s.site_name, s.client_kind, s.client_ref, s.client_name
       FROM ${t("optimizations")} o JOIN ${t("sprints")} s ON s.id = o.sprint_id
      WHERE o.company_id = $1 AND o.measured_at IS NOT NULL ORDER BY o.measured_at DESC LIMIT 5`,
    [companyId],
  );
  for (const m of measured) {
    out.push({ at: m.measured_at, text: `${prefix(m)}Measured "${clip(m.subject, 60)}": ${(m.result ?? "inconclusive").replace("_", " ")}`, href: sprintHref(m, "optimizations") });
  }
  const live = await ctx.db.query<Scoped & { title: string; target_url: string | null; at: string }>(
    `SELECT c.title, c.target_url, COALESCE(c.published_on::text || 'T00:00:00Z', c.updated_at::text) AS at,
            s.id AS sprint_id, s.site_name, s.client_kind, s.client_ref, s.client_name
       FROM ${t("content")} c JOIN ${t("sprints")} s ON s.id = c.sprint_id
      WHERE c.company_id = $1 AND c.status = 'live' ORDER BY c.published_on DESC NULLS LAST, c.updated_at DESC LIMIT 5`,
    [companyId],
  );
  for (const c of live) out.push({ at: c.at, text: `${prefix(c)}Published "${clip(c.title, 60)}"`, href: c.target_url ?? sprintHref(c) });
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, 10);
}

// ── quality ─────────────────────────────────────────────────────────────────

async function qualityMetrics(ctx: PluginContext, companyId: string, agentId: string | null): Promise<QualityMetric[]> {
  const rows = await ctx.db.query<Record<string, string | null>>(
    `SELECT
       (SELECT count(*) FROM ${t("optimizations")} WHERE company_id = $1 AND result = 'win' AND measured_at >= now() - interval '90 days')::text AS wins,
       (SELECT count(*) FROM ${t("optimizations")} WHERE company_id = $1 AND result = 'loss' AND measured_at >= now() - interval '90 days')::text AS losses,
       (SELECT count(*) FROM ${t("optimizations")} WHERE company_id = $1 AND result IS NOT NULL AND measured_at >= now() - interval '90 days')::text AS measured,
       (SELECT count(*) FROM ${t("sprint_tasks")} WHERE company_id = $1
          AND ((status IN ('not_started', 'in_progress', 'blocked') AND evidence->>'summary' IS NOT NULL) OR evidence->'previous' IS NOT NULL)
          AND updated_at >= now() - interval '30 days')::text AS reopened,
       (SELECT count(*) FROM ${t("sprint_tasks")} k JOIN ${t("sprints")} s ON s.id = k.sprint_id
          WHERE k.company_id = $1 AND k.status = 'blocked' AND s.status IN ${RUNNING})::text AS blocked`,
    [companyId],
  );
  const r = rows[0] ?? {};
  const wins = count(r.wins);
  const losses = count(r.losses);
  const measured = count(r.measured);
  const reopened = count(r.reopened);
  const blocked = count(r.blocked);
  const out: QualityMetric[] = [
    {
      key: "seo_optimization_win_rate_90d",
      label: "Optimization results (90 days)",
      value: measured > 0 ? `${plural(wins, "win")}, ${plural(losses, "loss", "losses")} of ${measured}` : "—",
      raw: measured > 0 ? Math.round((wins / measured) * 1000) / 1000 : null,
      tone: measured === 0 ? "neutral" : losses > wins ? "warn" : "ok",
      agentId,
    },
    { key: "seo_tasks_reopened_30d", label: "SEO tasks reopened (30 days)", value: String(reopened), raw: reopened, tone: reopened >= 3 ? "warn" : "ok", agentId },
    { key: "seo_tasks_blocked", label: "SEO tasks blocked", value: String(blocked), raw: blocked, tone: blocked > 5 ? "bad" : blocked > 0 ? "warn" : "ok", agentId },
  ];
  const stats = await part(ctx, "decisions", () => decisionStats(ctx, companyId, 30), []);
  const total = stats.reduce((sum, s) => sum + count(s.total), 0);
  if (total > 0) {
    const corrected = stats.reduce((sum, s) => sum + count(s.corrected), 0);
    const rate = corrected / total;
    out.push({ key: "seo_decisions_corrected_30d", label: "Smart sorting decisions corrected by people (30 days)", value: `${corrected} of ${total}`, raw: Math.round(rate * 1000) / 1000, tone: rate > 0.25 ? "bad" : rate > 0.1 ? "warn" : "ok" });
  }
  return out;
}

// ── flows (kit FLOWS: seo.tasks, seo.signoff) ───────────────────────────────

const DAY_MS = 24 * 3600_000;

function ageMs(value: string | null | undefined, now: Date): number | null {
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? Math.max(0, now.getTime() - at) : null;
}

/**
 * `seo.tasks`: due agent work in active sprints, the same "due now" as the SEO
 * page and the overdue KPI (engine/due.ts). Stuck: stuck (the agent cannot
 * work, or the task's runs stop at the workspace check) or overdue, each task
 * once, with the reason in plain words. Pure.
 */
export function tasksFlow(totals: ActiveTotals, agent: AgentView | null): FlowStageReport {
  const reasons: string[] = [];
  const byAgent = totals.stuck - totals.stuckRuns;
  if (byAgent > 0) reasons.push(`${agentTrouble(agent)}: ${plural(byAgent, "task")} can't move`);
  if (totals.stuckRuns > 0) reasons.push(`${plural(totals.stuckRuns, "task")} can't start: ${RUNS_TROUBLE}`);
  const overdueOnly = totals.attention - totals.stuck;
  if (overdueOnly > 0) reasons.push(`${plural(overdueOnly, "task")} open a week or more past ${overdueOnly === 1 ? "its" : "their"} day`);
  return {
    stage: "seo.tasks",
    count: totals.due,
    stuck: totals.attention,
    stuckReason: reasons.length ? reasons.join("; ") : null,
    oldestDays: totals.due > 0 ? totals.mostDaysLate : null,
  };
}

/**
 * `seo.signoff`: what waits for a person's sign-off, the same items the
 * Cockpit's waiting list shows: sign-off and PR items on the Needs you issues
 * (review, pr) and optimization proposals to approve. Stuck: waiting over a
 * week (the same week as the stale Needs you check). Pure.
 */
export function signoffFlow(data: WaitingData, now: Date): FlowStageReport {
  const ages: number[] = [];
  for (const { item } of data.pending) if (SIGNOFF_KINDS.has(item.kind)) ages.push(ageMs(item.addedAt, now) ?? 0);
  for (const proposal of data.proposals) ages.push(ageMs(proposal.created_at, now) ?? 0);
  const stuck = ages.filter((ms) => ms > STALE_NEEDS_YOU_DAYS * DAY_MS).length;
  return {
    stage: "seo.signoff",
    count: ages.length,
    stuck,
    stuckReason: stuck > 0 ? `${plural(stuck, "sign-off")} waiting over a week` : null,
    oldestDays: ages.length > 0 ? Math.floor(Math.max(...ages) / DAY_MS) : null,
  };
}

// ── snapshot ────────────────────────────────────────────────────────────────

export async function cockpitSnapshot(ctx: PluginContext, companyId: string): Promise<CockpitSnapshot> {
  const snap = emptySnapshot(PLUGIN_ID, "SEO");
  // Sprint days follow the company's timezone, exactly as on the SEO page.
  const config = await part(ctx, "config", () => readConfig(ctx, companyId), {} as Record<string, unknown>);
  const today = localDate(new Date(), parseSeoConfig(config).timezone);
  const listed = await part(ctx, "sprints", () => activeSprints(ctx, companyId), null as db.Sprint[] | null);
  const sprints = listed ?? [];
  // The linked agent, or one the host created before hiring moved to tasks.
  const legacy = async (id: string) => {
    const resolved = await ctx.agents.managed.get(AGENT_KEY, id);
    return resolved.agentId && resolved.agent ? resolved.agentId : null;
  };
  const agentId = await part(ctx, "agent", () => linkedAgentId(ctx, companyId, SEO_ROLE, legacy), null);
  const agent = await part(
    ctx,
    "agent-status",
    async (): Promise<AgentView | null> => {
      if (!agentId) return null;
      const found = await ctx.agents.get(agentId, companyId);
      return found ? { id: agentId, name: found.name ?? null, status: found.status ? String(found.status) : null } : null;
    },
    null,
  );
  const loaded = await part(ctx, "overviews", () => sprintOverviews(ctx.db, companyId, sprints, today, agent), null as Map<string, SprintOverview> | null);
  const overviews = loaded ?? new Map<string, SprintOverview>();
  // Independent sections run together: one after another, every read waited its turn at a busy host.
  const waitingRead = part(ctx, "waiting-data", () => loadWaiting(ctx, companyId), null as WaitingData | null);
  const [kpiList, health, waiting, waitingList, activity, quality] = await Promise.all([
    part(ctx, "kpis", () => kpis(ctx, companyId, sprints, { today, overviews, agent }), [] as CockpitKpi[]),
    part(ctx, "health", () => healthChecks(ctx, companyId, sprints, overviews), [] as HealthCheck[]),
    waitingRead,
    waitingRead.then((data) => (data ? part(ctx, "waiting", () => waitingItems(ctx, companyId, data), [] as WaitingItem[]) : [])),
    part(ctx, "activity", () => activityItems(ctx, companyId), [] as ActivityItem[]),
    part(ctx, "quality", () => qualityMetrics(ctx, companyId, agentId), [] as QualityMetric[]),
  ]);
  snap.kpis = kpiList;
  snap.health = health;
  snap.waiting = waitingList;
  snap.activity = activity;
  snap.quality = quality;
  snap.team = [{ role: "seo-specialist", agentId, status: agent?.status ?? null }];
  // The company graph (kit FLOWS): a stage whose numbers failed to load reports nothing rather than a false zero.
  snap.flows = cleanFlowReports(PLUGIN_ID, [
    ...(listed && loaded ? [tasksFlow(activeTotals(sprints, overviews), agent)] : []),
    ...(waiting ? [signoffFlow(waiting, new Date())] : []),
  ]);
  return snap;
}

/**
 * Hourly (seo-daily, next to the setup status): push each company's snapshot,
 * send pages that are now live to Social and re-send the last 24 hours'.
 * Skips companies whose SEO module is off or whose settings were never saved.
 */
export async function publishCockpitSnapshots(env: Env, companies: string[]): Promise<{ published: number; skipped: number; content: number }> {
  const result = { published: 0, skipped: 0, content: 0 };
  for (const companyId of companies) {
    try {
      if (!(await seoOn(env, companyId)) || !(await configSaved(env.ctx, companyId))) {
        result.skipped += 1;
        continue;
      }
      await publishCockpitSnapshot(env.ctx, companyId, await cockpitSnapshot(env.ctx, companyId));
      result.published += 1;
      const handOff = await part(env.ctx, "content-handoff", () => processAnnouncements(env, companyId), { sent: 0, waiting: 0, stuck: 0, resent: 0 });
      result.content += handOff.sent + handOff.resent;
    } catch (error) {
      result.skipped += 1;
      env.ctx.logger.info("SEO cockpit snapshot skipped", { companyId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

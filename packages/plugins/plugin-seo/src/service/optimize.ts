/**
 * The optimization loop: detect → propose → approve (tasks for the CURRENT
 * week + a baseline) → measure 14 days later → scoreboard.
 */
import { randomUUID } from "node:crypto";
import { comparableUrl } from "../checks/parse.js";
import * as db from "../db.js";
import { buildMetricSet, classifyOutcome, updateScoreboard, type MetricSet, type Scoreboard } from "../engine/measure.js";
import { isRehearsalSprint } from "../engine/rehearsal.js";
import { isRunning, proposalAllowance } from "../engine/sprint.js";
import { addDays, localDateOf } from "../engine/time.js";
import { healthScore, runDetectors, type DetectorInput, type HealthSignal, type PositionPoint } from "../loop/detectors.js";
import { proposeHypotheses } from "../loop/hypotheses.js";
import { phaseForWeek } from "../templates/outrank-90.js";
import { resolveAgent } from "./agent.js";
import {
  actorId,
  actorLabel,
  bool,
  companyInfo,
  errorMessage,
  oneOf,
  reqStr,
  SeoError,
  str,
  type Actor,
  type CompanyInfo,
  type Env,
  type Params,
} from "./common.js";
import { clockFor, requireSprint } from "./context.js";
import { commentOn, getIssue, OPEN_ISSUE_STATUSES, patchIssue } from "./issues.js";
import { refreshNeedsYouIssue } from "./needs-you.js";
import { isSignoffDelegate } from "./signoff.js";
import { draftFromMeasurement, type DraftResult } from "./playbook.js";
import { ga4Line } from "./analytics.js";
import { geoSummary } from "./geo.js";
import { geoLine } from "../engine/geo.js";
import { materialiseDueTasks } from "./tasks.js";

/** The weekly proposals posted as a comment on an approval issue that is already open (each proposal carries its evidence). */

export const OPT_MEASURE_DAYS = 28;

/** Compute AI queries that were visible on an earlier sampling day and lost visibility on the latest sample. */
function aiDropsFromMentions(rows: db.AiMentionRow[]): DetectorInput["aiVisibilityDrops"] {
  const groups = new Map<string, db.AiMentionRow[]>();
  for (const row of rows) {
    const key = `${row.query.trim().toLowerCase()}|${row.engine}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const drops: NonNullable<DetectorInput["aiVisibilityDrops"]> = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.sampledOn.localeCompare(b.sampledOn));
    const latest = sorted[sorted.length - 1]!;
    if (latest.mentioned || latest.cited) continue;
    const prevVisible = [...sorted.slice(0, -1)].reverse().find((r) => r.mentioned || r.cited);
    if (!prevVisible) continue;
    drops.push({
      query: latest.query,
      engine: latest.engine,
      previouslyVisibleOn: prevVisible.sampledOn,
      lostOn: latest.sampledOn,
      competitors: latest.competitors,
      uncitedUrls: latest.citedUrls,
    });
  }
  return drops;
}

export async function detectorInput(env: Env, info: CompanyInfo, sprint: db.Sprint): Promise<DetectorInput> {
  const clock = clockFor(sprint, info.today);
  const [keywords, history, content, backlinks, health, snapshots, integrations, mentions] = await Promise.all([
    db.listKeywords(env.ctx.db, sprint.companyId, sprint.id),
    db.sprintHistory(env.ctx.db, sprint.id, addDays(info.today, -60)),
    db.listContent(env.ctx.db, sprint.companyId, sprint.id),
    db.listBacklinks(env.ctx.db, sprint.companyId, sprint.id),
    db.latestPageHealth(env.ctx.db, sprint.id),
    db.listSnapshots(env.ctx.db, sprint.companyId, sprint.id),
    db.listIntegrations(env.ctx.db, sprint.companyId, sprint.id),
    sprint.geoEnabled ? db.listMentions(env.ctx.db, sprint.companyId, sprint.id).catch(() => [] as db.AiMentionRow[]) : Promise.resolve([] as db.AiMentionRow[]),
  ]);
  const byKeyword: Record<string, Map<string, number>> = {};
  for (const row of history) {
    if (row.position == null || !row.recordedOn) continue;
    const map = (byKeyword[row.keywordId] ??= new Map());
    map.set(row.recordedOn, row.position);
  }
  const points: Record<string, PositionPoint[]> = {};
  for (const [id, map] of Object.entries(byKeyword)) {
    points[id] = [...map.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([on, position]) => ({ on, position }));
  }
  const gsc = integrations.find((i) => i.provider === "gsc");
  const gscStats = (gsc?.stats ?? null) as Record<string, unknown> | null;
  const rawUnmatched = Array.isArray(gscStats?.unmatchedQueries)
    ? (gscStats!.unmatchedQueries as unknown[])
        .filter((u): u is Record<string, unknown> => Boolean(u) && typeof u === "object")
        .map((u) => ({
          query: String(u.query ?? ""),
          impressions: Number(u.impressions ?? 0),
          clicks: Number(u.clicks ?? 0),
          position: Number(u.position ?? 0),
          topPage: typeof u.topPage === "string" ? u.topPage : null,
        }))
        .filter((u) => u.query && Number.isFinite(u.impressions) && Number.isFinite(u.position))
    : [];
  const rawCannibal = Array.isArray(gscStats?.cannibalizationPairs)
    ? (gscStats!.cannibalizationPairs as unknown[])
        .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === "object")
        .map((c) => ({
          query: String(c.query ?? ""),
          totalImpressions: Number(c.totalImpressions ?? 0),
          leadPage: String(c.leadPage ?? ""),
          leadImpressions: Number(c.leadImpressions ?? 0),
          leadPosition: Number(c.leadPosition ?? 0),
          rivalPage: String(c.rivalPage ?? ""),
          rivalImpressions: Number(c.rivalImpressions ?? 0),
          rivalPosition: Number(c.rivalPosition ?? 0),
        }))
        .filter((c) => c.query && c.leadPage && c.rivalPage && Number.isFinite(c.totalImpressions))
    : [];
  const rawDecay = Array.isArray(gscStats?.contentDecay)
    ? (gscStats!.contentDecay as unknown[])
        .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === "object")
        .map((d) => ({
          url: String(d.url ?? ""),
          recentImpressions: Number(d.recentImpressions ?? 0),
          priorImpressions: Number(d.priorImpressions ?? 0),
          recentClicks: Number(d.recentClicks ?? 0),
          priorClicks: Number(d.priorClicks ?? 0),
          dropPct: Number(d.dropPct ?? 0),
        }))
        .filter((d) => d.url && Number.isFinite(d.priorImpressions) && Number.isFinite(d.dropPct))
    : [];
  return {
    today: info.today,
    day: clock.day,
    week: clock.week,
    phase: clock.phase,
    gscConnected: Boolean(gsc?.lastPullAt),
    keywords: keywords.map((k) => ({ id: k.id, phrase: k.phrase, targetUrl: k.targetUrl, currentPosition: k.currentPosition, impressions: k.impressions, clicks: k.clicks, ctr: k.ctr })),
    history: points,
    content: content.map((c) => ({ id: c.id, title: c.title, type: c.type, status: c.status, targetUrl: c.targetUrl, publishedOn: c.publishedOn, impressions: c.impressions, linksToPillarIds: c.linksToPillarIds })),
    backlinks: backlinks.map((b) => ({ id: b.id, source: b.source, domain: b.domain, status: b.status, submittedOn: localDateOf(b.submittedAt, info.timezone) })),
    pageHealth: health.filter((h) => h.strategy === "mobile").map((h) => ({ url: h.url, lcpMs: h.lcpMs, cls: h.cls, inpMs: h.inpMs })),
    snapshots: snapshots.map((s) => ({ day: s.day, impressions: typeof s.traffic.impressions === "number" ? (s.traffic.impressions as number) : null })),
    unmatchedQueries: rawUnmatched,
    cannibalizationPairs: rawCannibal,
    contentDecay: rawDecay,
    aiVisibilityDrops: sprint.geoEnabled ? aiDropsFromMentions(mentions) : [],
  };
}

function signalView(s: HealthSignal) {
  return { type: s.type, severity: s.severity, subject: s.subject, evidence: s.evidence };
}

/** Run detectors, store health, and (optionally) record capped, de-duplicated proposals. */
export async function detectSignals(env: Env, info: CompanyInfo, sprint: db.Sprint, opts: { propose: boolean }) {
  const input = await detectorInput(env, info, sprint);
  const signals = runDetectors(input);
  const health = { score: healthScore(signals), signals: signals.slice(0, 25).map(signalView), day: input.day, updatedOn: info.today };
  await db.updateSprint(env.ctx.db, sprint.companyId, sprint.id, { health });
  const created: db.Optimization[] = [];
  let allowance = 0;
  // A rehearsal sprint is read for its health but proposes nothing: a proposal waits on a person's approval (engine/rehearsal.ts).
  if (opts.propose && isRunning(sprint.status) && !isRehearsalSprint(sprint)) {
    allowance = proposalAllowance(input.day, await db.countOptimizationsSince(env.ctx.db, sprint.id, addDays(info.today, -6)));
    for (const proposal of proposeHypotheses(signals, sprint.scoreboard as Scoreboard)) {
      if (created.length >= allowance) break;
      const id = randomUUID();
      const inserted = await db.insertOptimization(env.ctx.db, {
        id,
        companyId: sprint.companyId,
        sprintId: sprint.id,
        signalType: proposal.signal.type,
        severity: proposal.signal.severity,
        subject: proposal.signal.subject,
        evidence: proposal.signal.evidence,
        hypothesis: proposal.hypothesis,
        hypothesisType: proposal.hypothesisType,
        proposedAction: proposal.proposedAction,
        proposedTasks: proposal.tasks,
        targetKeywordIds: proposal.targetKeywordIds,
        targetUrl: proposal.targetUrl,
        detectedOn: info.today,
      });
      if (!inserted) continue;
      const row = await db.getOptimization(env.ctx.db, sprint.companyId, id);
      if (row) created.push(row);
    }
    if (created.length > 0) await announceProposals(env, info, sprint, created);
  }
  return {
    sprintId: sprint.id,
    health: health.score,
    signals: signals.map(signalView),
    proposalsCreated: created.map((o) => ({ optimizationId: o.id, hypothesis: o.hypothesis, signal: o.signalType })),
    allowanceLeft: opts.propose ? Math.max(0, allowance - created.length) : null,
    // Organic traffic and key events (GA4) and AI-search readiness, for the weekly review's digest.
    numbers: await weeklyNumbers(env, sprint),
  };
}

/** The week's numbers beyond rankings: GA4 organic traffic and key events, and AI-search readiness. Empty without either. */
export async function weeklyNumbers(env: Env, sprint: db.Sprint): Promise<string[]> {
  // Each line only where a person switched its extra on for this sprint.
  const [traffic, geo] = await Promise.all([ga4Line(env, sprint), sprint.geoEnabled ? geoSummary(env, sprint).catch(() => null) : Promise.resolve(null)]);
  return [traffic, geo && (geo.score != null || geo.mentions) ? `${geoLine(geo)}.` : null].filter((line): line is string => Boolean(line));
}

/**
 * New proposals no longer open their own issue: the week's single Needs you issue links the SEO page (Optimizations tab)
 * where each one is approved or rejected. Refresh that issue's description when it exists.
 */
async function announceProposals(env: Env, info: CompanyInfo, sprint: db.Sprint, _created: db.Optimization[]): Promise<void> {
  try {
    await refreshNeedsYouIssue(env, info, sprint);
  } catch (error) {
    env.ctx.logger.info("SEO weekly issue not refreshed", { sprintId: sprint.id, error: errorMessage(error) });
  }
}

export async function detectSignalsTool(env: Env, companyId: string, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  const info = await companyInfo(env, companyId);
  return detectSignals(env, info, sprint, { propose: bool(params, "propose") ?? false });
}

function optimizationView(o: db.Optimization) {
  return {
    optimizationId: o.id,
    status: o.status,
    signal: o.signalType,
    severity: o.severity,
    hypothesis: o.hypothesis,
    hypothesisType: o.hypothesisType,
    proposedAction: o.proposedAction,
    evidence: o.evidence,
    proposedTasks: o.proposedTasks,
    detectedOn: o.detectedOn,
    approvedAt: o.approvedAt,
    deployedAt: o.deployedAt,
    measureOn: o.measureOn,
    result: o.result,
    outcome: o.outcome,
    generatedTaskIds: o.generatedTaskIds,
    approvalIssueId: o.approvalIssueId,
    rejectedReason: o.rejectedReason,
  };
}

export async function listOptimizationsTool(env: Env, companyId: string, params: Params) {
  const sprintId = reqStr(params, "sprintId");
  const status = oneOf(params, "status", ["proposed", "approved", "rejected", "measured"] as const);
  const list = await db.listOptimizations(env.ctx.db, companyId, sprintId, { status });
  const sprint = await requireSprint(env, companyId, sprintId);
  return { sprintId, count: list.length, scoreboard: sprint.scoreboard, optimizations: list.map(optimizationView) };
}

async function metricSetFor(env: Env, info: CompanyInfo, sprint: db.Sprint, o: db.Optimization): Promise<MetricSet> {
  const [keywords, health, integrations] = await Promise.all([
    db.listKeywords(env.ctx.db, sprint.companyId, sprint.id, { includeRetired: true }),
    db.latestPageHealth(env.ctx.db, sprint.id),
    db.listIntegrations(env.ctx.db, sprint.companyId, sprint.id),
  ]);
  const target = o.targetUrl ? comparableUrl(o.targetUrl) : null;
  let chosen = keywords.filter((k) => o.targetKeywordIds.includes(k.id));
  if (chosen.length === 0 && target) {
    chosen = keywords.filter((k) => !k.retiredAt && [k.targetUrl, k.rankingUrl].some((u) => u && comparableUrl(u) === target));
  }
  const page = target ? health.find((h) => h.strategy === "mobile" && comparableUrl(h.url) === target) : null;
  const gsc = integrations.find((i) => i.provider === "gsc");
  const totals = (gsc?.stats?.siteTotals ?? null) as { impressions: number; clicks: number; position: number | null } | null;
  return buildMetricSet({
    keywords: chosen.map((k) => ({ id: k.id, phrase: k.phrase, position: k.currentPosition, impressions: k.impressions ?? 0, clicks: k.clicks ?? 0 })),
    page: page ? { url: page.url, lcpMs: page.lcpMs, cls: page.cls, performance: page.performance } : null,
    siteTotals: totals,
    capturedOn: info.today,
  });
}

async function closeApprovalIssueIfDecided(env: Env, companyId: string, sprintId: string, approvalIssueId: string | null): Promise<void> {
  if (!approvalIssueId) return;
  const pending = await db.listOptimizations(env.ctx.db, companyId, sprintId, { status: "proposed" });
  if (pending.some((o) => o.approvalIssueId === approvalIssueId)) return;
  const issue = await getIssue(env, companyId, approvalIssueId);
  if (!issue || !OPEN_ISSUE_STATUSES.has(String(issue.status))) return;
  await commentOn(env, companyId, approvalIssueId, "Every proposal on this issue has been approved or rejected.");
  await patchIssue(env, companyId, approvalIssueId, { status: "done" });
}

export async function approveOptimization(env: Env, companyId: string, actor: Actor, params: Params) {
  const id = reqStr(params, "optimizationId");
  const o = await db.getOptimization(env.ctx.db, companyId, id);
  if (!o) throw new SeoError(`Optimization ${id} was not found`);
  if (o.status !== "proposed") throw new SeoError(`This optimization is already ${o.status}`);
  const sprint = await requireSprint(env, companyId, o.sprintId);
  if (actor.kind === "agent" && sprint.autopilotMode !== "full" && !(await isSignoffDelegate(env, companyId, actor))) {
    throw new SeoError("Only a person or the sign-off delegate can approve optimizations unless the sprint's autopilot is full. Leave it for the owner (it is on the approval issue).");
  }
  const info = await companyInfo(env, companyId);
  const clock = clockFor(sprint, info.today);
  const baseline = await metricSetFor(env, info, sprint, o);
  const week = Math.max(clock.week, 0);
  const note = str(params, "note", { max: 2000 });
  const context = [
    `Optimization: ${o.hypothesis}`,
    `Action: ${o.proposedAction}`,
    `Signal \`${o.signalType}\` (${o.severity}): \`${JSON.stringify(o.evidence)}\``,
    `Measured ${OPT_MEASURE_DAYS} days after the change ships (fallback: ${addDays(info.today, OPT_MEASURE_DAYS)}; win: position +2, impressions +20%, or CTR +25%).`,
    note ? `Approver note: ${note}` : null,
  ].filter(Boolean).join("\n");
  const tasks = o.proposedTasks.map((spec) => ({
    id: randomUUID(),
    companyId,
    sprintId: sprint.id,
    templateKey: null,
    week,
    phase: phaseForWeek(week),
    dueDay: clock.day <= 0 ? null : clock.day,
    focus: "Optimization",
    title: spec.title,
    description: null,
    taskType: spec.taskType,
    owner: spec.owner,
    autopilotEligible: spec.autopilotEligible,
    playbookKey: spec.playbook,
    source: "optimization" as const,
    parentOptimizationId: o.id,
    context,
  }));
  await db.insertTasks(env.ctx.db, tasks);
  const measureOn = addDays(info.today, OPT_MEASURE_DAYS);
  await db.updateOptimization(env.ctx.db, companyId, o.id, {
    status: "approved",
    approved_at: new Date().toISOString(),
    approved_by: actorId(actor),
    generated_task_ids: tasks.map((t) => t.id),
    baseline,
    measure_on: measureOn,
  });
  let opened = 0;
  if (sprint.rootIssueId && isRunning(sprint.status)) {
    const result = await materialiseDueTasks(
      env,
      { info, sprint, day: clock.day, agent: await resolveAgent(env, companyId), projectId: sprint.projectId, actor },
      { onlyTaskIds: tasks.map((t) => t.id) },
    );
    opened = result.created;
  }
  if (o.approvalIssueId) await commentOn(env, companyId, o.approvalIssueId, `Approved by ${actorLabel(actor)}: ${o.hypothesis}. ${tasks.length === 1 ? "1 task" : `${tasks.length} tasks`} created for week ${week}; measured on ${measureOn}.`);
  await closeApprovalIssueIfDecided(env, companyId, sprint.id, o.approvalIssueId);
  return { optimizationId: o.id, status: "approved", taskIds: tasks.map((t) => t.id), issuesOpened: opened, week, measureOn, baseline };
}

export async function rejectOptimization(env: Env, companyId: string, actor: Actor, params: Params) {
  const id = reqStr(params, "optimizationId");
  const o = await db.getOptimization(env.ctx.db, companyId, id);
  if (!o) throw new SeoError(`Optimization ${id} was not found`);
  if (o.status !== "proposed") throw new SeoError(`This optimization is already ${o.status}`);
  const reason = reqStr(params, "reason", { max: 2000 });
  await db.updateOptimization(env.ctx.db, companyId, o.id, { status: "rejected", rejected_at: new Date().toISOString(), rejected_reason: reason });
  if (o.approvalIssueId) await commentOn(env, companyId, o.approvalIssueId, `Rejected by ${actorLabel(actor)}: ${o.hypothesis} — ${reason}`);
  await closeApprovalIssueIfDecided(env, companyId, o.sprintId, o.approvalIssueId);
  return { optimizationId: o.id, status: "rejected" };
}

/** What the measured comment says about the learned playbook. */
export function playbookNote(sprint: Pick<db.Sprint, "autopilotMode">, o: Pick<db.Optimization, "id">, draft: DraftResult | null): string {
  if (!draft) return "";
  if (draft.kept) return `\n\nPlaybook v${draft.version} (kept automatically, full autopilot): ${draft.diff}`;
  const who =
    sprint.autopilotMode === "full"
      ? "Keep or discard it with `decide-playbook-change`"
      : "A person keeps or discards it (Needs you and SEO → Playbook)";
  return `\n\nDrafted playbook change \`${draft.changeId}\`: ${draft.diff}\n${who}. If a more general rule fits, propose it with \`propose-playbook-change\` (optimizationId \`${o.id}\`).`;
}

/**
 * When the last task generated by an approved optimization completes, anchor `deployed_at`
 * and push `measure_on` out to `OPT_MEASURE_DAYS` (28 days) after deployment so Google has
 * time to recrawl and stabilize rankings before measurement.
 */
export async function anchorOptimizationDeployed(env: Env, companyId: string, optimizationId: string): Promise<string | null> {
  const o = await db.getOptimization(env.ctx.db, companyId, optimizationId);
  if (!o || o.status !== "approved" || o.deployedAt) return null;
  const tasks = await db.listTasks(env.ctx.db, companyId, o.sprintId);
  const linked = tasks.filter((t) => t.parentOptimizationId === o.id || o.generatedTaskIds.includes(t.id));
  if (linked.length === 0 || linked.some((t) => t.status !== "done" && t.status !== "skipped" && t.status !== "na")) return null;
  const info = await companyInfo(env, companyId);
  const measureOn = addDays(info.today, OPT_MEASURE_DAYS);
  await db.updateOptimization(env.ctx.db, companyId, o.id, {
    deployed_at: env.now().toISOString(),
    measure_on: measureOn,
  });
  return measureOn;
}

/** Measure approved optimizations whose measurement window is up; update the scoreboard and draft playbook changes. */
export async function measureDue(env: Env, info: CompanyInfo, sprint: db.Sprint): Promise<number> {
  const due = await db.dueMeasurements(env.ctx.db, sprint.id, info.today);
  let scoreboard = sprint.scoreboard as Scoreboard;
  let measured = 0;
  for (const o of due) {
    try {
      const current = await metricSetFor(env, info, sprint, o);
      const baseline = (o.baseline ?? buildMetricSet({ keywords: [], capturedOn: o.detectedOn ?? info.today })) as MetricSet;
      const outcome = classifyOutcome(baseline, current);
      await db.updateOptimization(env.ctx.db, sprint.companyId, o.id, {
        status: "measured",
        measured_at: new Date().toISOString(),
        result: outcome.result,
        outcome: { ...outcome, current },
      });
      scoreboard = updateScoreboard(scoreboard, o.hypothesisType, outcome.result);
      measured += 1;
      // A win or a loss becomes a drafted line on the scope's learned playbook.
      let draft: DraftResult | null = null;
      try {
        draft = await draftFromMeasurement(env, info, sprint, o, outcome);
      } catch (error) {
        env.ctx.logger.info("SEO playbook draft failed", { optimizationId: o.id, error: errorMessage(error) });
      }
      if (sprint.rootIssueId) {
        await commentOn(
          env,
          sprint.companyId,
          sprint.rootIssueId,
          `**Optimization measured: ${outcome.result.replace("_", " ")}** — ${o.hypothesis}\n\n${outcome.reasons.join(" ")}${playbookNote(sprint, o, draft)}`,
          { pointer: "the full measurement is on the SEO page → Optimizations tab" },
        );
      }
    } catch (error) {
      env.ctx.logger.info("SEO measurement failed", { optimizationId: o.id, error: errorMessage(error) });
    }
  }
  if (measured > 0) await db.updateSprint(env.ctx.db, sprint.companyId, sprint.id, { scoreboard });
  return measured;
}

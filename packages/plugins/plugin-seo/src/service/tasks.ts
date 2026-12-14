/**
 * Sprint tasks ↔ Paperclip issues: materialisation, two-way status sync, and
 * the task tools (start, complete, block, skip, add).
 */
import { randomUUID } from "node:crypto";
import { normalisePageUrl, reviewerAgentId, sameSite, wakeIssue } from "@partnersinbiz/pib-plugin-kit";
import { ORIGIN, taskOriginId } from "../constants.js";
import * as db from "../db.js";
import { BLOCK_COMMENT_MAX, blockComment, completionComment, taskIssueDescription, taskIssueTitle, type EvidenceArtifact, type SiteCopy, type TaskCopy } from "../engine/copy.js";
import { branchFor, isCodeTask } from "../engine/site-change.js";
import { completionBlocker } from "../engine/guards.js";
import { isRehearsalSprint, REHEARSAL_REFUSAL } from "../engine/rehearsal.js";
import { crawlHoldLine, isRankingTask } from "../engine/crawl-gate.js";
import { crawlHoldReason } from "./crawl-hold.js";
import {
  decideAssignee,
  isFrozenSprint,
  isRunning,
  issueRoom,
  needsSignoff,
  selectDueTasks,
  taskStatusFromIssue,
  TERMINAL_TASK_STATUSES,
  type AgentAvailability,
  type TaskStatus,
} from "../engine/sprint.js";
import { dueDayFor, OUTRANK_90, phaseForWeek } from "../templates/outrank-90.js";
import { isGeoTemplateKey } from "../templates/geo.js";
import { anchorOptimizationDeployed } from "./optimize.js";
import {
  actorId,
  actorLabel,
  assignableUser,
  bool,
  cockpitPath,
  errorMessage,
  num,
  oneOf,
  reqStr,
  SeoError,
  str,
  strList,
  urlParam,
  type Actor,
  type CompanyInfo,
  type Env,
  type Params,
  wakeActorOf,
} from "./common.js";
import { assertNotFrozen, assertWritable, loadSprintContext, sprintCopy } from "./context.js";
import { commentOn, getIssue, OPEN_ISSUE_STATUSES, openIssue, patchIssue, readIssueStrict } from "./issues.js";
import { isAutoSignoff } from "./client-signoff.js";
import { PLUGIN_VERSION } from "../namespace.js";
import { resolveAgent } from "./agent.js";
import { assertPreviewLinksChecked } from "./preview.js";
import { addNeedsYou, closeItemsForClosedTask, closeNeedsYouItems, STANDARD_KEYS } from "./needs-you.js";
import { publishTaskDone, releaseAnnouncements } from "./handoff.js";
import { signoffReviewBrief } from "./review.js";
import { linkSiteItem } from "../engine/items.js";
import { keyPageLinkBlocker } from "./key-page-links.js";
import { cancelGroups, groupBlockerFor, openGroups, parentSplitSection, planForNewIssue, splitOnStart } from "./chunks.js";

export function taskCopy(task: db.SprintTask): TaskCopy {
  return {
    id: task.id,
    title: task.title,
    week: task.week,
    phase: task.phase,
    focus: task.focus,
    taskType: task.taskType,
    owner: task.owner,
    autopilotEligible: task.autopilotEligible,
    playbookKey: task.playbookKey,
    source: task.source,
    description: task.description,
  };
}

export interface MaterialiseContext {
  info: CompanyInfo;
  sprint: db.Sprint;
  day: number;
  agent: AgentAvailability;
  projectId: string | null;
  /** The person or agent run whose action opens these issues (PAR-17088); a job leaves it out. */
  actor?: Actor;
}

/** Site repo facts for a code task's issue, or null when the task does not change the site. */
export function siteCopyFor(sprint: db.Sprint, task: db.SprintTask): SiteCopy | null {
  if (!isCodeTask(task)) return null;
  return {
    access: sprint.siteAccess,
    repoUrl: sprint.repoUrl,
    defaultBranch: sprint.defaultBranch,
    branch: branchFor(task),
    changePolicy: sprint.changePolicy,
    hosting: sprint.hosting,
    siteId: sprint.siteId,
  };
}

/** A person's task on a running sprint: one line in the Needs you digest instead of its own issue. */
async function humanTaskToDigest(env: Env, mc: MaterialiseContext, task: db.SprintTask): Promise<void> {
  const text = task.description?.trim();
  await addNeedsYou(env, mc.info, mc.sprint, {
    key: `task:${task.id}`,
    kind: "task",
    title: task.title,
    why: text || "A task only a person can do (added to the sprint by hand).",
    steps: [],
    links: [],
    after: "Marks the task done in the sprint and carries on with the plan.",
    check: "manual",
    taskIds: [task.id],
  });
  await db.updateTask(env.ctx.db, mc.sprint.companyId, task.id, { status: "in_progress", assignee_kind: "needs_you", started_at: task.startedAt ?? new Date().toISOString() });
}

export async function createTaskIssue(env: Env, mc: MaterialiseContext, task: db.SprintTask): Promise<string | null> {
  const { sprint, info } = mc;
  // A rehearsal sprint keeps its task rows and opens nothing for them: no issue, no Needs you line (engine/rehearsal.ts).
  if (isRehearsalSprint(sprint)) return null;
  // Backstop: a paused or archived sprint opens nothing, whichever caller forgot to check (PAR-15785).
  if (isFrozenSprint(sprint)) return null;
  if (task.owner === "human" && sprint.autopilotMode !== "off") {
    await humanTaskToDigest(env, mc, task);
    return null;
  }
  const code = isCodeTask(task) && task.owner === "agent" && sprint.autopilotMode !== "off";
  if (code && sprint.siteAccess === "unlinked") {
    // Waits for the site repo link; the digest asks for it once for all such tasks.
    await addNeedsYou(env, info, sprint, linkSiteItem(info, sprint, [task.id]));
    return null;
  }
  const projectId = taskProjectId(sprint, code, mc.projectId);
  if (!(await db.claimTaskForIssue(env.ctx.db, sprint.companyId, task.id))) return null;
  try {
    const assignment = decideAssignee({
      owner: task.owner,
      autopilotEligible: task.autopilotEligible,
      mode: sprint.autopilotMode,
      agent: mc.agent,
      ownerUserId: assignableUser(sprint.ownerUserId),
    });
    // A site-wide task on a site bigger than one run can do well is split into page groups (child issues of this one);
    // the agent is not woken on the parent, which only coordinates, but on the first group.
    const split = await planForNewIssue(env, sprint, task, assignment.kind === "agent");
    const description = taskIssueDescription(taskCopy(task), sprintCopy(sprint), {
      assignment,
      context: task.context,
      cockpitPath: cockpitPath(info, sprint),
      site: siteCopyFor(sprint, task),
      ...(split ? { extra: parentSplitSection(split) } : {}),
    });
    // Over 3,000 characters the playbook is cut and kept whole in the `full-description` document; the closing
    // instructions (which tool call ends the task) stay in the issue.
    // A split task's page-group section stays with them: it is what the coordinating agent acts on.
    const splitText = split ? parentSplitSection(split).join("\n") : "";
    const splitAt = splitText ? description.indexOf(splitText) : -1;
    const body = splitAt >= 0 ? `${description.slice(0, splitAt)}${description.slice(splitAt + splitText.length)}` : description;
    const closeAt = body.lastIndexOf("\n## Close it");
    const keep = `${splitAt >= 0 ? `\n${splitText}` : ""}${closeAt > 0 ? body.slice(closeAt) : ""}`;
    const created = await openIssue(env, {
      companyId: sprint.companyId,
      sprint,
      title: taskIssueTitle(task, sprint),
      description: closeAt > 0 ? body.slice(0, closeAt) : body,
      descriptionTail: keep,
      capLongDescription: true,
      originKind: ORIGIN.task,
      originId: taskOriginId(task.id),
      projectId,
      parentId: sprint.rootIssueId,
      assigneeAgentId: assignment.kind === "agent" ? assignment.agentId : null,
      assigneeUserId: assignment.kind === "user" ? assignment.userId : null,
      wake: assignment.kind === "agent" ? assignment.wake && !split : false,
      wakeReason: `SEO task due: ${task.title}`,
      wakeActor: wakeActorOf(mc.actor),
    });
    // Agent work that ended up unassigned (agent missing, or the create fell back) is adopted on activation.
    const assigneeKind = created.assigned !== "none" ? created.assigned : assignment.kind === "user" ? "none" : "unassigned";
    await db.updateTask(env.ctx.db, sprint.companyId, task.id, { issue_id: created.id, issue_status: "todo", assignee_kind: assigneeKind, issue_project_id: projectId ?? null });
    if (split) {
      // The group issues need the task to carry its issue id and project (set just above).
      const fresh = (await db.getTask(env.ctx.db, sprint.companyId, task.id)) ?? { ...task, issueId: created.id, issueProjectId: projectId ?? null };
      await openGroups(env, fresh, created.id, split).catch((error: unknown) => {
        env.ctx.logger.info("SEO page groups not opened; waking the agent on the task instead", { taskId: task.id, error: errorMessage(error) });
        return wakeIssue(env.ctx, created.id, sprint.companyId, `SEO task due: ${task.title}`, wakeActorOf(mc.actor));
      });
    }
    return created.id;
  } catch (error) {
    await db.releaseTaskClaim(env.ctx.db, sprint.companyId, task.id);
    throw error;
  }
}

export { isFrozenSprint };

/** Why a task issue was parked, kept in the task's `evidence.parked` until it is restored (PAR-15785). */
export interface ParkedFlag {
  reason: "pause" | "launch";
  /** The issue's status before it was parked: a blocked one goes back to blocked, anything else to todo. */
  issueStatus: string;
  /** The agent it was assigned to (null for a row flagged by hand with parkIssues). */
  agentId: string | null;
  byHand?: boolean;
  at: string;
}

const UNWAKEABLE = new Set(["paused", "pending_approval", "terminated"]);
const PARKABLE_ISSUE_STATUSES = new Set(["todo", "backlog", "in_progress", "blocked"]);

/** A row parked by pause: the current flag, or `parkedByPause` written by 0.54.3 (read only, never written again). */
export function isParkedTask(task: Pick<db.SprintTask, "evidence">): boolean {
  return Boolean(task.evidence?.parked || task.evidence?.parkedByPause);
}

function withoutParkFlags(evidence: Record<string, unknown> | null): Record<string, unknown> {
  const { parked: _parked, parkedByPause: _legacy, ...rest } = evidence ?? {};
  return rest;
}

/**
 * Pausing a sprint (or holding it for launch) takes every open task issue away from its agent: todo, backlog, in progress and
 * blocked issues with an agent assignee go to backlog with no assignee, which core never assigns or wakes (plan F4). The row is
 * written first (`assignee_kind: unassigned`, `issue_status: backlog`, `evidence.parked`), then the issue: a failed issue patch
 * leaves the flag and restore finds the issue still assigned. Person-assigned issues are untouched. Returns how many were parked.
 */
export async function parkSprintTasks(env: Env, sprint: db.Sprint, reason: ParkedFlag["reason"] = "pause"): Promise<number> {
  const tasks = await db.listTasks(env.ctx.db, sprint.companyId, sprint.id, { status: ["not_started", "in_progress", "blocked"] });
  let parked = 0;
  for (const task of tasks) {
    if (!task.issueId) continue;
    try {
      const issue = await getIssue(env, sprint.companyId, task.issueId);
      const agentId = issue?.assigneeAgentId ? String(issue.assigneeAgentId) : null;
      if (!issue || !agentId || !PARKABLE_ISSUE_STATUSES.has(String(issue.status))) continue;
      const flag: ParkedFlag = { reason, issueStatus: String(issue.status), agentId, at: env.now().toISOString() };
      await db.updateTask(env.ctx.db, sprint.companyId, task.id, { assignee_kind: "unassigned", issue_status: "backlog", evidence: { ...(task.evidence ?? {}), parked: flag } });
      if (!(await patchIssue(env, sprint.companyId, task.issueId, { assigneeAgentId: null, status: "backlog" }))) continue;
      parked += 1;
    } catch (error) {
      env.ctx.logger.info("SEO task not parked on pause", { taskId: task.id, error: errorMessage(error) });
    }
  }
  return parked;
}

/**
 * Hand parked task issues back on a running sprint: only rows flagged by parkSprintTasks (or by hand with parkIssues, or the
 * 0.54.3 `parkedByPause`), never an unflagged row. At most `issueRoom(inFlight)` rows, oldest week first; the rest keep their flag
 * and the daily run restores them before it opens due tasks. With an agent that can be woken and autopilot on, the issue goes back
 * to the agent (blocked stays blocked, anything else todo and woken); otherwise it becomes unassigned (todo, which adopt takes, or
 * blocked, which the Needs you resolve hands to the agent).
 */
export async function restoreParkedTasks(env: Env, sprint: db.Sprint, opts: { agent?: AgentAvailability; actor?: Actor } = {}): Promise<{ restored: number; remaining: number }> {
  if (!isRunning(sprint.status) || isRehearsalSprint(sprint)) return { restored: 0, remaining: 0 };
  const open = await db.listTasks(env.ctx.db, sprint.companyId, sprint.id, { status: ["not_started", "in_progress", "blocked"] });
  const candidates = open
    .filter((t) => t.issueId && isParkedTask(t))
    .sort((a, b) => a.week - b.week || String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) || a.id.localeCompare(b.id));
  if (candidates.length === 0) return { restored: 0, remaining: 0 };
  const inFlight = open.filter((t) => t.issueId && t.assigneeKind === "agent" && t.status !== "blocked" && !isParkedTask(t)).length;
  let room = issueRoom(inFlight);
  const agent = opts.agent !== undefined ? opts.agent : await resolveAgent(env, sprint.companyId);
  const toAgent = agent && agent.status !== "terminated" && !UNWAKEABLE.has(agent.status) && sprint.autopilotMode !== "off" ? agent : null;
  let restored = 0;
  let handled = 0;
  for (const task of candidates) {
    if (room <= 0) break;
    handled += 1;
    try {
      const issueId = task.issueId!;
      const issue = await getIssue(env, sprint.companyId, issueId);
      if (!issue) continue;
      const rest = withoutParkFlags(task.evidence);
      const status = String(issue.status);
      if (status !== "backlog" || issue.assigneeUserId) {
        // A person moved or took it, or the park's issue patch failed: only the flag goes, and the row follows the issue.
        const kind = issue.assigneeAgentId ? "agent" : issue.assigneeUserId ? "user" : "unassigned";
        await db.updateTask(env.ctx.db, sprint.companyId, task.id, { assignee_kind: kind, issue_status: status, evidence: rest });
        continue;
      }
      const flag = task.evidence?.parked as Partial<ParkedFlag> | undefined;
      // Blocked stays blocked either way, also unassigned: it waits on a person, and resolving that Needs you line hands it to the
      // agent (needs-you.ts continueTasks). Not a bug: a todo here would let adopt wake the agent on a task still waiting (plan F3).
      const target = flag?.issueStatus === "blocked" ? "blocked" : "todo";
      await db.updateTask(env.ctx.db, sprint.companyId, task.id, { assignee_kind: toAgent ? "agent" : "unassigned", issue_status: target, evidence: rest });
      const patched = await patchIssue(env, sprint.companyId, issueId, { assigneeAgentId: toAgent ? toAgent.id : null, status: target });
      if (!patched) {
        // Put the row back as it was, so the next run tries again.
        await db.updateTask(env.ctx.db, sprint.companyId, task.id, { assignee_kind: task.assigneeKind, issue_status: task.issueStatus, evidence: task.evidence });
        continue;
      }
      if (toAgent && target === "todo") await wakeIssue(env.ctx, issueId, sprint.companyId, `SEO sprint resumed: ${task.title}`, wakeActorOf(opts.actor));
      room -= 1;
      restored += 1;
    } catch (error) {
      env.ctx.logger.info("SEO parked task not restored", { taskId: task.id, error: errorMessage(error) });
    }
  }
  return { restored, remaining: candidates.length - handled };
}

/** At most this many issue identifiers per parkIssues call. */
export const PARK_ISSUES_MAX = 50;

/**
 * Flag task rows a person parked by hand before 0.55 (issue in backlog or todo with no assignee) so a later resume hands them back.
 * Only open agent tasks of this sprint qualify; every other identifier is reported as skipped with the reason. `dryRun` writes nothing.
 */
export async function flagHandParkedTasks(env: Env, sprint: db.Sprint, identifiers: string[], dryRun: boolean): Promise<{ dryRun: boolean; flagged: Array<{ issue: string; taskId: string }>; skipped: Array<{ issue: string; reason: string }> }> {
  const wanted = [...new Set(identifiers.map((id) => id.trim().toUpperCase()).filter(Boolean))];
  if (wanted.length > PARK_ISSUES_MAX) throw new SeoError(`parkIssues takes at most ${PARK_ISSUES_MAX} issue identifiers`);
  const tasks = await db.listTasks(env.ctx.db, sprint.companyId, sprint.id);
  const flagged: Array<{ issue: string; taskId: string }> = [];
  const skipped: Array<{ issue: string; reason: string }> = [];
  for (const identifier of wanted) {
    const task = tasks.find((t) => t.issueIdentifier?.toUpperCase() === identifier);
    if (!task || !task.issueId) { skipped.push({ issue: identifier, reason: "not a task issue of this sprint" }); continue; }
    if (task.owner !== "agent") { skipped.push({ issue: identifier, reason: "a person's task" }); continue; }
    if ((TERMINAL_TASK_STATUSES as string[]).includes(task.status)) { skipped.push({ issue: identifier, reason: `the task is ${task.status}` }); continue; }
    if (isParkedTask(task)) { skipped.push({ issue: identifier, reason: "already flagged as parked" }); continue; }
    const issue = await getIssue(env, sprint.companyId, task.issueId);
    if (!issue) { skipped.push({ issue: identifier, reason: "the issue could not be read" }); continue; }
    if (!["backlog", "todo"].includes(String(issue.status))) { skipped.push({ issue: identifier, reason: `the issue is ${String(issue.status)}` }); continue; }
    if (issue.assigneeAgentId || issue.assigneeUserId) { skipped.push({ issue: identifier, reason: "the issue has an assignee" }); continue; }
    flagged.push({ issue: identifier, taskId: task.id });
    if (dryRun) continue;
    const flag: ParkedFlag = { reason: "pause", issueStatus: "todo", agentId: null, byHand: true, at: env.now().toISOString() };
    await db.updateTask(env.ctx.db, sprint.companyId, task.id, { assignee_kind: "unassigned", evidence: { ...(task.evidence ?? {}), parked: flag } });
  }
  return { dryRun, flagged, skipped };
}

/**
 * Open sub-issues for due tasks that have none yet (idempotent). While the crawl gate holds the sprint, ranking tasks stay
 * unopened (`held` names why) unless `bypassCrawlGate` (a re-issue: the task had started before the hold).
 */
export async function materialiseDueTasks(
  env: Env,
  mc: MaterialiseContext,
  opts: { limit?: number; onlyTaskIds?: string[]; bypassCrawlGate?: boolean } = {},
): Promise<{ created: number; remaining: number; errors: string[]; held?: string }> {
  // Nothing is due as an issue on a rehearsal sprint, and that is not an error (no root issue is expected either).
  if (isRehearsalSprint(mc.sprint)) return { created: 0, remaining: 0, errors: [] };
  // A paused or archived sprint opens nothing, whoever asks (daily run, run-daily, plan upgrade, proposals, site link): PAR-14132.
  if (isFrozenSprint(mc.sprint)) return { created: 0, remaining: 0, errors: [] };
  if (!mc.sprint.rootIssueId) return { created: 0, remaining: 0, errors: ["Sprint has no root issue yet"] };
  const tasks = await db.listTasks(env.ctx.db, mc.sprint.companyId, mc.sprint.id, { status: ["not_started"] });
  // An AI-search task is never opened for a sprint with AI search off (the switch retires them; this holds even if one is left over).
  let due = selectDueTasks(tasks, mc.day).filter((task) => mc.sprint.geoEnabled || !isGeoTemplateKey(task.templateKey));
  if (opts.onlyTaskIds) {
    const only = new Set(opts.onlyTaskIds);
    due = due.filter((task) => only.has(task.id));
  }
  // The gate is read only when a ranking task is due, so most runs add no query.
  const hold = !opts.bypassCrawlGate && due.some(isRankingTask) ? await crawlHoldReason(env, mc.sprint) : null;
  if (hold) due = due.filter((task) => !isRankingTask(task));
  const limit = opts.limit ?? 60;
  const errors: string[] = [];
  let created = 0;
  for (const task of due.slice(0, limit)) {
    try {
      if (await createTaskIssue(env, mc, task)) created += 1;
    } catch (error) {
      errors.push(`${task.title}: ${errorMessage(error)}`);
    }
  }
  return { created, remaining: Math.max(0, due.length - limit), errors, ...(hold ? { held: crawlHoldLine(hold) } : {}) };
}

// ---------------------------------------------------------------------------
// Issue → task sync (events and the daily heal)
// ---------------------------------------------------------------------------

type IssueLike = { id: string; status: string; identifier?: string | null };

export async function syncTaskFromIssue(env: Env, task: db.SprintTask, issue: IssueLike): Promise<{ changed: boolean; status: TaskStatus }> {
  const patch: Record<string, unknown> = {};
  if (issue.identifier && issue.identifier !== task.issueIdentifier) patch.issue_identifier = issue.identifier;
  let status = task.status;
  const issueStatus = String(issue.status);
  if (task.evidence?.parked && issueStatus === "backlog") {
    // A parked task (pause or launch hold): the issue's backlog is ours, not a person reopening it. Keep the task's status,
    // blocker and flag (PAR-15785, plan F3); only the issue status is recorded.
    if (issueStatus !== task.issueStatus) patch.issue_status = issueStatus;
  } else if (issueStatus !== task.issueStatus) {
    // A person moved a parked issue on: it is theirs now, so the flag goes and the task follows as usual.
    if (task.evidence?.parked) patch.evidence = withoutParkFlags(task.evidence);
    patch.issue_status = issueStatus;
    const next = taskStatusFromIssue(issueStatus, task.status);
    if (next) {
      status = next;
      patch.status = next;
      if (next === "done") {
        patch.completed_at = task.completedAt ?? new Date().toISOString();
        patch.completed_by = task.completedBy ?? "issue";
        patch.blocker_reason = null;
      }
      if (next === "in_progress") {
        if (!task.startedAt) patch.started_at = new Date().toISOString();
        if (task.status === "blocked") patch.blocker_reason = null;
        if (task.status === "done") patch.completed_at = null;
      }
      if (next === "blocked" && !task.blockerReason) patch.blocker_reason = "Blocked in Paperclip";
      if (next === "skipped" && !task.blockerReason) patch.blocker_reason = "Issue cancelled";
    }
  } else if ((TERMINAL_TASK_STATUSES as string[]).includes(task.status) && OPEN_ISSUE_STATUSES.has(issueStatus)) {
    // We closed the task but closing the issue failed earlier: retry.
    const target = task.status === "done" ? "done" : "cancelled";
    const updated = await patchIssue(env, task.companyId, issue.id, { status: target });
    if (updated) patch.issue_status = target;
  }
  if (Object.keys(patch).length === 0) return { changed: false, status };
  await db.updateTask(env.ctx.db, task.companyId, task.id, patch);
  return { changed: true, status };
}

/** Event handler for `issue.updated`: idempotent, re-reads the issue. */
export async function onIssueUpdated(env: Env, companyId: string, issueId: string): Promise<void> {
  const task = await db.getTaskByIssue(env.ctx.db, companyId, issueId);
  if (!task) return;
  const issue = await getIssue(env, companyId, issueId);
  if (!issue) return;
  const result = await syncTaskFromIssue(env, task, { id: issue.id, status: String(issue.status), identifier: issue.identifier ?? null });
  if (result.changed && result.status === "done" && task.status !== "done") {
    // A sign-off approved with a PR is not live yet: Social is told once the merge task is done and the page answers 200.
    const mergeTaskId = await followUpApprovedPr(env, task);
    await publishTaskDone(env, companyId, task.id, mergeTaskId);
    await releaseAnnouncements(env, companyId, task.id);
  }
  if (result.changed && (result.status === "done" || result.status === "skipped")) {
    await closeItemsForClosedTask(env, companyId, task.sprintId, task.id, result.status === "done" ? "The task was closed." : "The task was cancelled.").catch((error) => env.ctx.logger.info("SEO Needs you rows not closed for closed task", { taskId: task.id, error: errorMessage(error) }));
  }
  if (result.changed && (result.status === "done" || result.status === "skipped" || result.status === "blocked") && task.status !== result.status) await openNextQueuedTask(env, companyId, task);
}

/** GitHub pull request links in a task's sign-off hand-off. */
export function approvedPrLinks(task: Pick<db.SprintTask, "evidence">): string[] {
  const handoff = (task.evidence?.handoff ?? null) as { review?: boolean; links?: unknown } | null;
  if (!handoff?.review || !Array.isArray(handoff.links)) return [];
  return handoff.links.filter((l): l is string => typeof l === "string" && /github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(l));
}

/**
 * A person approved a sign-off task by closing its issue. When the hand-off
 * carried a PR, the agent gets a follow-up task to merge it and re-check
 * production (the person never has to merge). Returns the merge task's id.
 */
async function followUpApprovedPr(env: Env, task: db.SprintTask): Promise<string | null> {
  const prs = approvedPrLinks(task);
  if (prs.length === 0) return null;
  try {
    const created = await addTask(env, task.companyId, { kind: "system" }, {
      sprintId: task.sprintId,
      title: `Merge the approved PR: ${task.title}`.slice(0, 240),
      description: `The owner approved "${task.title}" (issue closed). Merge ${prs.join(", ")} once its checks are green (the approval covers the content), wait for the deploy, re-check production and complete this task with the evidence, including the live page URL. Social is told about the page once this task is done and the page answers 200.`,
      taskType: "code-fix",
      owner: "agent",
      autopilotEligible: true,
    });
    return created.taskId;
  } catch (error) {
    env.ctx.logger.info("SEO approved-PR follow-up not created", { taskId: task.id, error: errorMessage(error) });
    return null;
  }
}

/**
 * An open task issue from before 0.9.0 carries the bare task id as its origin
 * id: move it to `seo:task:<id>` so the done-check covers it. Returns true
 * when the host took the change.
 */
export async function upgradeTaskOrigin(env: Env, task: Pick<db.SprintTask, "id" | "companyId">, issue: { id: string; status: unknown; originKind?: string | null; originId?: string | null }): Promise<boolean> {
  if (!OPEN_ISSUE_STATUSES.has(String(issue.status)) || issue.originKind !== ORIGIN.task || issue.originId === taskOriginId(task.id)) return false;
  return Boolean(await patchIssue(env, task.companyId, issue.id, { originId: taskOriginId(task.id) }));
}

/** Daily heal for missed events: re-read open tasks' issues. Bounded. */
export async function healTasks(env: Env, sprint: db.Sprint, limit = 80): Promise<number> {
  const tasks = await db.listTasks(env.ctx.db, sprint.companyId, sprint.id, { status: ["not_started", "in_progress", "blocked", "done", "skipped"] });
  const candidates = tasks
    .filter((task) => task.issueId && task.issueStatus !== "creating")
    .filter((task) => !(TERMINAL_TASK_STATUSES as string[]).includes(task.status) || (task.issueStatus && OPEN_ISSUE_STATUSES.has(task.issueStatus)) || !task.issueIdentifier)
    .slice(0, limit);
  let changed = 0;
  for (const task of candidates) {
    const issue = await getIssue(env, sprint.companyId, task.issueId!);
    if (!issue) continue;
    await upgradeTaskOrigin(env, task, issue as { id: string; status: unknown; originKind?: string | null; originId?: string | null });
    const result = await syncTaskFromIssue(env, task, { id: issue.id, status: String(issue.status), identifier: issue.identifier ?? null });
    if (result.changed) changed += 1;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Task tools
// ---------------------------------------------------------------------------

async function requireTask(env: Env, companyId: string, params: Params): Promise<db.SprintTask> {
  const id = reqStr(params, "taskId");
  const task = await db.getTask(env.ctx.db, companyId, id);
  if (!task) throw new SeoError(`Task ${id} was not found`);
  return task;
}

function taskView(task: db.SprintTask) {
  return {
    taskId: task.id,
    sprintId: task.sprintId,
    title: task.title,
    week: task.week,
    phase: task.phase,
    focus: task.focus,
    taskType: task.taskType,
    owner: task.owner,
    autopilotEligible: task.autopilotEligible,
    status: task.status,
    source: task.source,
    issueId: task.issueId,
    issueIdentifier: task.issueIdentifier,
    blockerReason: task.blockerReason,
    humanAsk: task.humanAsk,
    dueDay: task.dueDay,
    /** On a manual-pacing sprint: not started and waiting for a person to start its week. Do not open or work it. */
    ...(task.held ? { held: true } : {}),
    completedAt: task.completedAt,
  };
}

export async function listTasksTool(env: Env, companyId: string, params: Params) {
  const sprintId = reqStr(params, "sprintId");
  const statusParam = strList(params, "status");
  const tasks = await db.listTasks(env.ctx.db, companyId, sprintId, {
    status: statusParam.length > 0 ? statusParam : undefined,
    week: num(params, "week", { integer: true, min: 0, max: 200 }),
    owner: oneOf(params, "owner", ["agent", "human"] as const),
    source: oneOf(params, "source", ["template", "manual", "optimization"] as const),
  });
  const { clock } = await loadSprintContext(env, companyId, sprintId);
  const dueOnly = bool(params, "dueOnly") ?? false;
  const list = dueOnly ? tasks.filter((t) => !t.held && (t.dueDay == null || t.dueDay <= clock.day)) : tasks;
  return { sprintId, day: clock.day, week: clock.week, count: list.length, tasks: list.map(taskView) };
}

export async function startTask(env: Env, companyId: string, actor: Actor, params: Params) {
  const task = await requireTask(env, companyId, params);
  if (task.status === "done") throw new SeoError("This task is already done");
  const patch: Record<string, unknown> = { status: "in_progress", blocker_reason: null };
  if (!task.startedAt) patch.started_at = new Date().toISOString();
  await db.updateTask(env.ctx.db, companyId, task.id, patch);
  // A task with no issue (add-task could not open one, PAR-13216) gets its issue now, so approve-page-apply has one to tell.
  const opened = task.issueId ? { issueId: task.issueId, why: null } : await openMissingTaskIssue(env, companyId, task, actor);
  const issueId = opened.issueId;
  const note = str(params, "note", { max: 2000 });
  if (note && issueId) await commentOn(env, companyId, issueId, `Started by ${actorLabel(actor)}: ${note}`);
  // A site-wide task started on a site bigger than one run can do well is split into page groups now (existing sprints included).
  const split = actor.kind === "agent" && issueId ? await splitOnStart(env, { ...task, issueId }) : null;
  return {
    ...taskView({ ...task, issueId, status: "in_progress" }),
    ...(!issueId && opened.why ? { issueNote: opened.why } : {}),
    ...(split
      ? { split: { groups: split.groups, pages: split.pages, firstGroupIssueId: split.firstGroupIssueId, next: "This task is now split into page groups (child issues, one open at a time). End your run on this issue: the pages are the group issues' work, and you are woken here when the last one is done." } }
      : {}),
  };
}

/** Open the issue of a task that has none. Never throws: the task still starts; the reason comes back as a note. */
async function openMissingTaskIssue(env: Env, companyId: string, task: db.SprintTask, actor?: Actor): Promise<{ issueId: string | null; why: string | null }> {
  try {
    const ctx = await loadSprintContext(env, companyId, task.sprintId);
    if (isRehearsalSprint(ctx.sprint)) return { issueId: null, why: "This is a rehearsal sprint: no issue is opened." };
    if (!ctx.sprint.rootIssueId) return { issueId: null, why: "The sprint has no root issue yet, so no task issue could be opened." };
    if (ctx.sprint.status === "paused") return { issueId: null, why: "The sprint is paused, so no task issue was opened." };
    const issueId = await createTaskIssue(env, { info: ctx.info, sprint: ctx.sprint, day: ctx.clock.day, agent: await resolveAgent(env, companyId), projectId: ctx.sprint.projectId, actor }, task);
    if (issueId) return { issueId, why: null };
    const fresh = await db.getTask(env.ctx.db, companyId, task.id);
    if (fresh?.issueId) return { issueId: fresh.issueId, why: null };
    return { issueId: null, why: "No issue was opened (a person's task goes on Needs you; a code task waits for the site repo link). Use attach-task-issue to attach one." };
  } catch (error) {
    return { issueId: null, why: `The task issue could not be opened: ${errorMessage(error)}. Use attach-task-issue to attach one.` };
  }
}

/**
 * Attach an existing issue to a task that has none (PAR-13216): the way to repair a task whose issue never opened.
 * The issue must be in the company and not belong to another task. An agent cannot attach an issue assigned to itself
 * (approve-page-apply rules out self-approval through the task issue's assignee).
 */
export async function attachTaskIssue(env: Env, companyId: string, actor: Actor, params: Params) {
  const task = await requireTask(env, companyId, params);
  const issueId = reqStr(params, "issueId", { max: 80 });
  if (task.issueId === issueId) return { ...taskView(task), attached: false, note: "This issue is already the task's issue." };
  if (task.issueId) throw new SeoError(`This task already has an issue (${task.issueIdentifier ?? task.issueId}); it is not replaced.`);
  const sprint = await db.getSprint(env.ctx.db, companyId, task.sprintId);
  if (sprint) assertWritable(sprint);
  if (sprint && isRehearsalSprint(sprint)) throw new SeoError(REHEARSAL_REFUSAL);
  const read = await readIssueStrict(env, companyId, issueId);
  if (read.kind === "missing") throw new SeoError(`Issue ${issueId} was not found in this company.`);
  if (read.kind === "error") throw new SeoError("The issue could not be read. Try again later.");
  const issue = read.issue as { id: string; identifier?: string | null; status: unknown; projectId?: string | null; assigneeAgentId?: string | null };
  const other = await db.getTaskByIssue(env.ctx.db, companyId, issue.id);
  if (other && other.id !== task.id) throw new SeoError(`That issue already belongs to task ${other.id}.`);
  if (actor.kind === "agent" && issue.assigneeAgentId && issue.assigneeAgentId.toLowerCase() === actor.agentId.toLowerCase()) {
    throw new SeoError("You are the assignee of that issue: attach an issue assigned to someone else, or ask a person.");
  }
  await db.updateTask(env.ctx.db, companyId, task.id, {
    issue_id: issue.id,
    issue_identifier: issue.identifier ?? null,
    issue_status: String(issue.status),
    issue_project_id: issue.projectId ?? null,
  });
  await commentOn(env, companyId, issue.id, `Attached to the SEO sprint task "${task.title}" by ${actorLabel(actor)}.`);
  return { ...taskView({ ...task, issueId: issue.id, issueIdentifier: issue.identifier ?? null }), attached: true };
}

function parseEvidence(params: Params): { summary: string; links: string[]; artifacts: EvidenceArtifact[] } {
  const summary = reqStr(params, "summary", { max: 8000 });
  const links = strList(params, "links", { max: 30, itemMax: 1000 });
  const raw = params.artifacts;
  const artifacts: EvidenceArtifact[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw.slice(0, 30)) {
      if (!item || typeof item !== "object") continue;
      const a = item as Record<string, unknown>;
      const label = typeof a.label === "string" && a.label.trim() ? a.label.trim().slice(0, 200) : "artifact";
      artifacts.push({
        label,
        url: typeof a.url === "string" ? a.url.slice(0, 1000) : null,
        value: typeof a.value === "string" ? a.value.slice(0, 4000) : a.value != null ? JSON.stringify(a.value).slice(0, 4000) : null,
      });
    }
  }
  return { summary, links, artifacts };
}

export async function completeTask(env: Env, companyId: string, actor: Actor, params: Params) {
  const task = await requireTask(env, companyId, params);
  if (task.status === "done") return { ...taskView(task), alreadyDone: true };
  const { sprint } = await loadSprintContext(env, companyId, task.sprintId);
  assertWritable(sprint);
  const evidence = parseEvidence(params);
  if (actor.kind === "agent") {
    if (sprint.autopilotMode === "safe" && needsSignoff(task, sprint.autopilotMode)) {
      throw new SeoError(
        "This task needs the owner's sign-off in safe mode. Call block-task with review: true, a clear humanAsk and your links; the owner completes it by marking the issue done.",
      );
    }
    const blocker = completionBlocker(task.taskType, await db.completionFacts(env.ctx.db, sprint.id), task.templateKey);
    if (blocker) throw new SeoError(blocker);
    // A task split into page groups is completed after the last group is done.
    const groups = await groupBlockerFor(env.ctx.db, companyId, task);
    if (groups) throw new SeoError(groups);
    // PAR-16197 T2b: a v5 money page waits for a complete crawl that finds 2+ links to it.
    const keyLinks = await keyPageLinkBlocker(env.ctx.db, companyId, task);
    if (keyLinks) throw new SeoError(keyLinks);
  }
  const now = new Date().toISOString();
  const record = { ...evidence, by: actorId(actor), byKind: actor.kind, at: now, previous: task.evidence ?? undefined };
  await db.updateTask(env.ctx.db, companyId, task.id, {
    status: "done",
    completed_at: now,
    completed_by: actorId(actor),
    evidence: record,
    blocker_reason: null,
  });
  let issueClosed = false;
  if (task.issueId) {
    await commentOn(env, companyId, task.issueId, completionComment({ ...evidence, by: actorLabel(actor) }), { pointer: "the full summary, links and artifacts are on the task's record (SEO page, the sprint's tasks)" });
    const updated = await patchIssue(env, companyId, task.issueId, { status: "done" });
    if (updated) {
      issueClosed = true;
      await db.updateTask(env.ctx.db, companyId, task.id, { issue_status: "done" });
    }
  }
  // Social hears about a published page only once it answers 200; a merge task releases what waited for it.
  const announcement = await publishTaskDone(env, companyId, task.id);
  await releaseAnnouncements(env, companyId, task.id);
  if (task.parentOptimizationId) {
    await anchorOptimizationDeployed(env, companyId, task.parentOptimizationId).catch(() => null);
  }
  await openNextQueuedTask(env, companyId, task);
  return {
    ...taskView({ ...task, status: "done", completedAt: now }),
    issueClosed,
    ...(announcement ? { socialHandOff: { status: announcement.status, reason: announcement.reason } } : {}),
  };
}

export async function blockTask(env: Env, companyId: string, actor: Actor, params: Params) {
  const task = await requireTask(env, companyId, params);
  if ((TERMINAL_TASK_STATUSES as string[]).includes(task.status)) throw new SeoError(`This task is already ${task.status}`);
  await assertPreviewLinksChecked(env, companyId, params);
  const { sprint, info } = await loadSprintContext(env, companyId, task.sprintId);
  // Blocking hands the issue to the owner or the Reviewer: not on a paused sprint (PAR-15785, plan F6).
  assertNotFrozen(sprint);
  const reason = reqStr(params, "reason", { max: 4000 });
  const humanAsk = reqStr(params, "humanAsk", { max: 4000 });
  const review = bool(params, "review") ?? false;
  // Automatic client sign-off: a page's copy goes to the client as a preview, never as a change set for a person to apply by hand.
  if (isAutoSignoff(sprint) && task.taskType === "page-write" && !(await taskHasPreview(env, companyId, task.id))) {
    throw new SeoError(
      "This sprint's client sign-off is automatic: do not hand this page's change to a person. Make a preview of each page with partnersinbiz.seo:create-preview (taskId " + task.id + "), then end your turn: the plugin parks the task on the client, drafts the approval email and wakes you with what to apply. If you truly cannot make a preview (for example the page is not reachable), say why in a comment and ask through the Cockpit, not with block-task.",
    );
  }
  const links = strList(params, "links", { max: 20, itemMax: 1000 });
  const status: TaskStatus = review ? "in_progress" : "blocked";
  const handoff = { reason, humanAsk, review, links, by: actorId(actor), at: new Date().toISOString() };
  await db.updateTask(env.ctx.db, companyId, task.id, {
    status,
    blocker_reason: review ? null : reason,
    human_ask: humanAsk,
    evidence: { ...(task.evidence ?? {}), handoff },
  });
  // Every hand-off is one line in this week's Needs you digest.
  const digest = await addNeedsYou(env, info, sprint, {
    key: `${review ? "review" : "task"}:${task.id}`,
    kind: review ? "review" : "task",
    title: review ? `Sign off: ${task.title}` : task.title,
    why: reason,
    steps: [humanAsk],
    links: links.map((url) => ({ label: url.replace(/^https?:\/\//, "").slice(0, 60), url })),
    after: review ? "Publishes / sends it and closes the task." : "Picks the task up again (its issue goes back to the SEO Specialist).",
    check: review ? "task_done" : "manual",
    taskIds: [task.id],
  }, { reopen: true, actor }).catch((error: unknown) => {
    env.ctx.logger.info("SEO needs-you add failed", { taskId: task.id, error: errorMessage(error) });
    return null;
  });
  let reassigned = false;
  let reviewed = false;
  if (task.issueId) {
    await commentOn(env, companyId, task.issueId, blockComment({ reason, humanAsk, review, links }), { max: BLOCK_COMMENT_MAX, pointer: "the full ask is on the sprint's Needs you issue and the task's record" });
    // Sign-off goes to the owner's review queue; a blocked task stays with the agent until the digest item is done.
    // With a Cockpit Reviewer, the Reviewer checks it first and hands it to the owner.
    const owner = review ? assignableUser(sprint.ownerUserId) : null;
    const reviewer = review ? await reviewerAgentId(env.ctx, companyId) : null;
    const issueStatus = review ? "in_review" : "blocked";
    const patch = reviewer
      ? { status: issueStatus, assigneeAgentId: reviewer, assigneeUserId: null }
      : owner
        ? { status: issueStatus, assigneeAgentId: null, assigneeUserId: owner }
        : { status: issueStatus };
    const updated = await patchIssue(env, companyId, task.issueId, patch as Parameters<typeof patchIssue>[3]);
    if (updated) {
      reassigned = Boolean(owner || reviewer);
      reviewed = Boolean(reviewer);
      await db.updateTask(env.ctx.db, companyId, task.id, { issue_status: issueStatus, assignee_kind: reviewer ? "reviewer" : owner ? "user" : task.assigneeKind });
      if (reviewer) {
        await commentOn(env, companyId, task.issueId, signoffReviewBrief(task.title, owner));
        await wakeIssue(env.ctx, task.issueId, companyId, "SEO sign-off needs a review", wakeActorOf(actor));
      }
    }
  }
  await openNextQueuedTask(env, companyId, task);
  return {
    ...taskView({ ...task, status, blockerReason: review ? null : reason, humanAsk }),
    handedTo: review
      ? reviewed
        ? "the Reviewer, then the sprint owner"
        : reassigned
          ? "sprint owner"
          : "nobody (the sprint has no owner; the issue keeps its assignee)"
      : "the Needs you digest",
    needsYouIssueId: digest?.issueId ?? null,
  };
}

export async function skipTask(env: Env, companyId: string, actor: Actor, params: Params) {
  const task = await requireTask(env, companyId, params);
  if (task.status === "skipped") return { ...taskView(task), alreadySkipped: true };
  if (task.status === "done") throw new SeoError("This task is already done");
  const reason = reqStr(params, "reason", { max: 2000 });
  await db.updateTask(env.ctx.db, companyId, task.id, {
    status: "skipped",
    blocker_reason: reason,
    completed_at: new Date().toISOString(),
    completed_by: actorId(actor),
  });
  if (task.issueId) {
    await commentOn(env, companyId, task.issueId, `Skipped by ${actorLabel(actor)}: ${reason}`);
    const updated = await patchIssue(env, companyId, task.issueId, { status: "cancelled" });
    if (updated) await db.updateTask(env.ctx.db, companyId, task.id, { issue_status: "cancelled" });
    await cancelGroups(env, companyId, task.id, `The task was skipped: ${reason}`).catch(() => 0);
  }
  return { ...taskView({ ...task, status: "skipped", blockerReason: reason }) };
}

export async function addTask(env: Env, companyId: string, actor: Actor, params: Params) {
  const sprintId = reqStr(params, "sprintId");
  const ctx = await loadSprintContext(env, companyId, sprintId);
  assertWritable(ctx.sprint);
  const week = num(params, "week", { integer: true, min: 0, max: 200 }) ?? ctx.clock.week;
  const title = reqStr(params, "title", { max: 240 });
  const taskType = str(params, "taskType", { max: 60 }) ?? "custom";
  const requestedOwner = oneOf(params, "owner", ["agent", "human"] as const) ?? "agent";
  // Site changes are agent work: the agent makes them through the site repo.
  const codeWork = isCodeTask({ taskType, title, source: "manual" });
  const owner = requestedOwner === "human" && codeWork ? "agent" : requestedOwner;
  // Pages the task names (PAR-12432): same site as the sprint; approve-page-apply reads them as the task's pages.
  const pageUrls = [...new Set(strList(params, "pageUrls", { max: 50, itemMax: 1000 }).map((u) => {
    const page = normalisePageUrl(urlParam(u, ctx.sprint.siteUrl));
    if (!page) throw new SeoError(`${u} is not a page address (a full http(s) URL without ? or #).`);
    if (!sameSite(page, ctx.sprint.siteUrl)) throw new SeoError(`${u} is not on the sprint's site (${ctx.sprint.siteUrl}).`);
    return page;
  }))];
  const id = randomUUID();
  const dueNow = week <= ctx.clock.week;
  await db.insertTasks(env.ctx.db, [{
    id,
    companyId,
    sprintId,
    templateKey: null,
    week,
    phase: phaseForWeek(week),
    dueDay: dueNow ? (ctx.clock.day <= 0 ? null : ctx.clock.day) : dueDayFor(week),
    focus: str(params, "focus", { max: 80 }) ?? "Manual",
    title,
    description: str(params, "description", { max: 8000 }) ?? null,
    taskType,
    owner,
    autopilotEligible: bool(params, "autopilotEligible") ?? true,
    playbookKey: str(params, "playbook", { max: 60 }) ?? "custom",
    source: "manual",
    parentOptimizationId: null,
    context: actor.kind === "agent" ? `Added by the SEO Specialist.` : null,
  }]);
  if (pageUrls.length > 0) await db.updateTask(env.ctx.db, companyId, id, { evidence: { pageUrls } });
  let issueId: string | null = null;
  const createIssue = bool(params, "createIssue") ?? true;
  if (createIssue && dueNow && ctx.sprint.rootIssueId && ctx.sprint.status !== "paused") {
    const task = await db.getTask(env.ctx.db, companyId, id);
    if (task) {
      issueId = await createTaskIssue(env, {
        info: ctx.info,
        sprint: ctx.sprint,
        day: ctx.clock.day,
        agent: await resolveAgent(env, companyId),
        projectId: ctx.sprint.projectId,
        actor,
      }, task);
    }
  }
  return {
    taskId: id,
    sprintId,
    week,
    owner,
    issueId,
    ...(pageUrls.length > 0 ? { pageUrls } : {}),
    due: dueNow,
    ...(!issueId && owner === "agent"
      ? { issueNote: !createIssue ? "createIssue was false: no issue yet. start-task opens it." : !dueNow ? "The task is not due yet: the daily run opens its issue (or start-task does)." : !ctx.sprint.rootIssueId ? "The sprint has no root issue yet, so no task issue was opened. start-task retries; attach-task-issue attaches an existing one." : "No issue was opened. start-task retries; attach-task-issue attaches an existing one." }
      : {}),
    ...(owner !== requestedOwner ? { note: "Code and content changes are agent work: the SEO Specialist makes them through the site repo, so this task is the agent's." } : {}),
    ...(owner === "human" ? { note: "Tasks for a person go on the sprint's weekly Needs you issue instead of an issue of their own." } : {}),
  };
}

/**
 * Plan keys outside `OUTRANK_90` rank in the slot of the key they replace (v5 money pages), so they keep the order the
 * software plan's posts always had. `w4-case-studies` has no slot of its own: it follows the week 4 tasks.
 */
export const PLAN_ORDER_ALIAS: Readonly<Record<string, string>> = {
  "w5-hire-guide": "w5-post-1",
  "w6-comparison": "w6-post-2",
  "w12-city-pick": "w12-cluster-pick",
  "w12-service-city": "w12-cluster-publish",
  "w4-case-studies": "w4-internal-links",
  // PAR-16197 T5a: the week-1 Map Pack tasks open after the week-1 technical checks, as the plan lists them.
  "w1-gbp-complete": "w1-noindex",
  "w1-review-engine": "w1-noindex",
};
/** Keys that sit just after the slot they alias (in this order), not in it. */
const PLAN_ORDER_AFTER: Readonly<Record<string, number>> = { "w4-case-studies": 0.5, "w1-gbp-complete": 0.5, "w1-review-engine": 0.6 };

/** Position of a task in the plan (template order); tasks added by hand come after the template's. */
export function planOrder(task: Pick<db.SprintTask, "templateKey">): number {
  const key = task.templateKey ? (PLAN_ORDER_ALIAS[task.templateKey] ?? task.templateKey) : null;
  const at = key ? OUTRANK_90.tasks.findIndex((t) => t.templateKey === key) : -1;
  if (at === -1) return Number.MAX_SAFE_INTEGER;
  return at + ((task.templateKey && PLAN_ORDER_AFTER[task.templateKey]) || 0);
}

export function inPlanOrder<T extends Pick<db.SprintTask, "templateKey" | "createdAt" | "title">>(tasks: T[]): T[] {
  return [...tasks].sort((a, b) => planOrder(a) - planOrder(b) || String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) || a.title.localeCompare(b.title));
}

/**
 * Start now opens a week one task at a time, in plan order (later tasks build on earlier ones: "Record the
 * keywords" needs the picked ones). The rest are due but wait without an issue; when the open one finishes
 * this opens the next. It also opens when the task is parked on a person (blocked, sign-off), so waiting for a
 * client does not hold the rest of the week. Nothing happens while another task of that week is held by an agent.
 */
export async function openNextQueuedTask(env: Env, companyId: string, finished: Pick<db.SprintTask, "sprintId" | "week" | "id">): Promise<string | null> {
  try {
    const ctx = await loadSprintContext(env, companyId, finished.sprintId);
    if (ctx.sprint.status !== "active" || !ctx.sprint.rootIssueId) return null;
    const tasks = await db.listTasks(env.ctx.db, companyId, finished.sprintId, { week: finished.week });
    // Work an agent holds counts; a task waiting on a person (blocked, sign-off, Needs you) does not hold the queue.
    const inFlight = tasks.some((t) => t.id !== finished.id && t.issueId && (t.status === "not_started" || t.status === "in_progress") && (!t.assigneeKind || t.assigneeKind === "agent" || t.assigneeKind === "unassigned"));
    if (inFlight) return null;
    const queued = tasks.filter((t) => t.status === "not_started" && !t.issueId && !t.held && t.dueDay != null && t.dueDay <= ctx.clock.day);
    // While the crawl gate holds, ranking tasks are skipped so the next technical task opens (the queue does not stall on them).
    const hold = queued.some(isRankingTask) ? await crawlHoldReason(env, ctx.sprint) : null;
    const next = inPlanOrder(queued).find((t) => !(hold && isRankingTask(t)));
    if (!next) return null;
    const result = await materialiseDueTasks(
      env,
      { info: ctx.info, sprint: ctx.sprint, day: ctx.clock.day, agent: await resolveAgent(env, companyId), projectId: ctx.sprint.projectId },
      { onlyTaskIds: [next.id] },
    );
    return result.created > 0 ? next.id : null;
  } catch (error) {
    env.ctx.logger.info("SEO next queued task not opened", { sprintId: finished.sprintId, error: errorMessage(error) });
    return null;
  }
}

/** Weeks whose queued tasks have nothing agent-held in front of them (e.g. the open task was parked on a client): open the next one. Runs from the 5-minute job. */
export async function advanceQueuedWeeks(env: Env): Promise<number> {
  const rows = await env.ctx.db.query(
    `SELECT DISTINCT q.company_id, q.sprint_id, q.week
       FROM ${db.t("sprint_tasks")} q JOIN ${db.t("sprints")} s ON s.id = q.sprint_id
      WHERE s.status = 'active' AND q.status = 'not_started' AND q.issue_id IS NULL AND q.due_day IS NOT NULL
        AND EXISTS (SELECT 1 FROM ${db.t("sprint_tasks")} o WHERE o.sprint_id = q.sprint_id AND o.week = q.week AND o.issue_id IS NOT NULL)
      LIMIT 50`,
  );
  let opened = 0;
  for (const row of rows) {
    if (await openNextQueuedTask(env, String(row.company_id), { sprintId: String(row.sprint_id), week: Number(row.week), id: "" })) opened += 1;
  }
  return opened;
}

/** Most tasks one "start now" call opens; a whole week of the plan is far below this. */
const START_NOW_LIMIT = 25;

/**
 * Pull upcoming tasks forward: one task (taskId) or every upcoming task of a
 * week (week) becomes due today and gets its issue at once, instead of waiting
 * for its day. The plan itself (weeks, phases, other tasks) does not move.
 * People decide the pace; an agent may only do it when the sprint's autopilot is full.
 */
export async function startTasksNow(env: Env, companyId: string, actor: Actor, params: Params) {
  const sprintId = reqStr(params, "sprintId");
  const taskId = str(params, "taskId", { max: 80 });
  const week = num(params, "week", { integer: true, min: 0, max: 200 });
  if (!taskId && week == null) throw new SeoError("Send taskId (one task) or week (every upcoming task of that week).");
  if (taskId && week != null) throw new SeoError("Send taskId or week, not both.");
  const ctx = await loadSprintContext(env, companyId, sprintId);
  assertWritable(ctx.sprint);
  const manual = ctx.sprint.pacing === "manual";
  if (actor.kind === "agent" && manual) {
    throw new SeoError("This sprint is on manual pacing: only a person starts its weeks. Ask the owner to press Start on the week on the SEO page.");
  }
  if (actor.kind === "agent" && ctx.sprint.autopilotMode !== "full") {
    throw new SeoError("Only a person can start tasks early unless the sprint's autopilot is full. The plan follows its dates; ask the owner to press Start now on the SEO page.");
  }
  if (ctx.sprint.status === "paused") throw new SeoError("This sprint is paused. Resume it first; nothing starts while it is paused.");
  if (isRehearsalSprint(ctx.sprint)) throw new SeoError(REHEARSAL_REFUSAL);
  if (!ctx.sprint.rootIssueId) throw new SeoError("The sprint has no root issue yet, so task issues cannot be opened.");
  const today = ctx.clock.day;
  const open = await db.listTasks(env.ctx.db, companyId, sprintId, { status: ["not_started"] });
  // On a manual sprint a held task is startable whatever its day: its week has not been started, so it is waiting, not upcoming.
  const isUpcoming = (t: db.SprintTask) => t.held || (t.dueDay != null && t.dueDay > today);
  const wanted = taskId ? open.filter((t) => t.id === taskId) : open.filter((t) => t.week === week);
  if (taskId && wanted.length === 0) {
    const task = await db.getTask(env.ctx.db, companyId, taskId);
    if (!task || task.sprintId !== sprintId) throw new SeoError("No such task on this sprint.");
    throw new SeoError(`This task is already ${task.status.replace(/_/g, " ")}; only tasks that have not started can be started early.`);
  }
  const upcoming = wanted.filter(isUpcoming);
  const alreadyDue = wanted.length - upcoming.length;
  const picked = inPlanOrder(upcoming).slice(0, START_NOW_LIMIT);
  if (picked.length === 0) {
    return { sprintId, started: 0, tasks: [], alreadyDue, note: alreadyDue > 0 ? "Those tasks are already due; the daily run or the agent has them." : "Nothing upcoming to start." };
  }
  const dueDay = today <= 0 ? null : today;
  const releasedAt = new Date().toISOString();
  for (const task of picked) await db.updateTask(env.ctx.db, companyId, task.id, { due_day: dueDay, ...(manual ? { released_at: releasedAt } : {}) });
  // While the crawl gate holds, ranking tasks become due but wait; a week opens its first task the gate does not hold.
  const hold = picked.some(isRankingTask) ? await crawlHoldReason(env, ctx.sprint) : null;
  const first = hold ? picked.find((t) => !isRankingTask(t)) : picked[0];
  const materialised = first
    ? await materialiseDueTasks(
      env,
      { info: ctx.info, sprint: ctx.sprint, day: today, agent: await resolveAgent(env, companyId), projectId: ctx.sprint.projectId, actor },
      // One task at a time for a week (the next opens when it finishes); a single task starts on its own.
      { onlyTaskIds: [first.id] },
    )
    : { created: 0, remaining: 0, errors: [] as string[] };
  const fresh = await db.listTasks(env.ctx.db, companyId, sprintId, { status: ["not_started", "in_progress", "blocked"] });
  const byId = new Map(fresh.map((t) => [t.id, t]));
  return {
    sprintId,
    started: picked.length,
    tasks: picked.map((t) => ({ taskId: t.id, title: t.title, week: t.week, owner: t.owner, issueId: byId.get(t.id)?.issueId ?? null, issueIdentifier: byId.get(t.id)?.issueIdentifier ?? null })),
    issuesOpened: materialised.created,
    ...(hold ? { held: crawlHoldLine(hold) } : {}),
    ...(picked.length > 1 ? { queued: picked.length - 1, note: "The week runs one task at a time in plan order; the next opens when the one before it is done." } : {}),
    ...(alreadyDue > 0 ? { alreadyDue } : {}),
    ...(upcoming.length > picked.length ? { left: upcoming.length - picked.length, note: `Started the first ${START_NOW_LIMIT}; run it again for the rest.` } : {}),
    ...(materialised.errors.length > 0 ? { errors: materialised.errors } : {}),
  };
}

/** Where a task issue opens: the repo project for repo code tasks, else the client's own project, else the company SEO project. */
export function taskProjectId(sprint: db.Sprint, code: boolean, fallback: string | null): string | null {
  if (code && sprint.siteAccess === "repo" && sprint.siteProjectId) return sprint.siteProjectId;
  return sprint.clientProjectId ?? fallback ?? sprint.projectId;
}

/**
 * After the site repo or the client project is linked: open tasks whose issue
 * sits in the wrong project move to the right one (the old issue is cancelled
 * with a pointer and a new one replaces it). Work in progress stays put, and so
 * does anything that already ran; only code tasks also move while blocked.
 */
export async function relocateCodeTasks(env: Env, mc: MaterialiseContext): Promise<{ moved: number; opened: number }> {
  const { sprint } = mc;
  if (sprint.siteAccess === "unlinked" && !sprint.clientProjectId) return { moved: 0, opened: 0 };
  if (isFrozenSprint(sprint)) return { moved: 0, opened: 0 };
  let moved = 0;
  const tasks = await db.listTasks(env.ctx.db, sprint.companyId, sprint.id, { status: ["not_started", "in_progress", "blocked"] });
  for (const task of tasks) {
    if (task.owner !== "agent" || !task.issueId) continue;
    const code = isCodeTask(task);
    const target = taskProjectId(sprint, code, null);
    if (!target || task.issueProjectId === target) continue;
    const issue = await getIssue(env, sprint.companyId, task.issueId);
    const movable = code ? ["todo", "backlog", "blocked"] : ["todo", "backlog"];
    if (!issue || !movable.includes(String(issue.status))) continue;
    const oldIssueId = task.issueId;
    await db.updateTask(env.ctx.db, sprint.companyId, task.id, { issue_id: null, issue_status: null, issue_identifier: null, issue_project_id: null, status: "not_started", blocker_reason: null });
    await commentOn(env, sprint.companyId, oldIssueId, code && sprint.siteAccess === "repo" ? "Moved to the site's repo project so the SEO Specialist works it in the repo workspace. A new issue replaces this one." : "Moved to the client's own project. A new issue replaces this one.");
    await patchIssue(env, sprint.companyId, oldIssueId, { status: "cancelled" });
    moved += 1;
  }
  // Code tasks that waited for the link open now (in the site project, or the SEO project without a repo or on WordPress).
  const opened = await materialiseDueTasks(env, mc);
  return { moved, opened: opened.created };
}


/** A task handed to the SEO agent whose issue has sat in todo or in_progress this long with no run is woken again (a wake can be coalesced into a run that was ending, and a run can end without anything finishing the task). */
export const IDLE_TASK_MINUTES = 25;
export const IDLE_TASK_MAX_NUDGES = 4;
/** An issue already in_progress (a run started on it before) is woken this many times at most. */
export const IDLE_IN_PROGRESS_MAX_NUDGES = 1;
/** After this many wakes with no run, the task gets a fresh issue (at most IDLE_TASK_MAX_REISSUES times). */
export const IDLE_TASK_REISSUE_AFTER = 3;
export const IDLE_TASK_MAX_REISSUES = 2;

/**
 * Tasks the plugin handed back to the agent (a Reviewer or client answer, a page to revise) whose issue is still `todo` with nobody running
 * it: the host coalesces a wake into an execution of the same issue that is already ending, and then nothing starts. The task is woken
 * again, at most IDLE_TASK_MAX_NUDGES times, IDLE_TASK_MINUTES apart. Runs from the 5-minute job; returns how many it woke.
 */
export async function nudgeIdleAgentTasks(env: Env): Promise<number> {
  const rows = await env.ctx.db.query(
    `SELECT t.id, t.company_id, t.issue_id, t.evidence FROM ${db.t("sprint_tasks")} t JOIN ${db.t("sprints")} s ON s.id = t.sprint_id
      WHERE s.status = 'active' AND t.status = 'in_progress' AND t.assignee_kind = 'agent' AND t.issue_id IS NOT NULL AND t.issue_status IN ('todo', 'in_progress')
        AND t.updated_at < now() - ($1::int * interval '1 minute') LIMIT 30`,
    [IDLE_TASK_MINUTES],
  );
  let woken = 0;
  for (const row of rows) {
    const companyId = String(row.company_id);
    const issueId = String(row.issue_id);
    try {
      const evidence = typeof row.evidence === "string" ? (JSON.parse(String(row.evidence)) as Record<string, any>) : ((row.evidence ?? {}) as Record<string, any>);
      const nudges = Number(evidence.idleNudges ?? 0);
      const last = evidence.idleNudgedAt ? new Date(String(evidence.idleNudgedAt)).getTime() : 0;
      if (nudges >= IDLE_TASK_MAX_NUDGES || env.now().getTime() - last < IDLE_TASK_MINUTES * 60_000) continue;
      if ((await db.issuesWithActiveRuns(env.ctx.db, companyId, [issueId])).has(issueId)) continue;
      const issue = await getIssue(env, companyId, issueId);
      if (!issue || !["todo", "backlog", "in_progress"].includes(String(issue.status))) continue;
      // An issue left in_progress already had a run (the agent checked it out): one wake is enough. Repeating it only produced ~13 s runs
      // where the agent found nothing new (109 such wakes for one agent in a week). Only an untouched todo issue is worth more wakes.
      if (String(issue.status) === "in_progress" && nudges >= IDLE_IN_PROGRESS_MAX_NUDGES) continue;
      // Woken IDLE_TASK_REISSUE_AFTER times with no run ever starting: the host is holding this issue (a recovery action from an interrupted
      // run: "execution reconciliation required", which waits for a board operator). The plugin opens a fresh issue for the task instead.
      if (nudges >= IDLE_TASK_REISSUE_AFTER && Number(evidence.reissues ?? 0) < IDLE_TASK_MAX_REISSUES) {
        if (await reissueTask(env, companyId, String(row.id), issueId, `The host would not start a run on this issue (${String(evidence.idleNudgeAnswer ?? "no run after repeated wakes")}).`)) woken += 1;
        continue;
      }
      // An agent that met a tool failure keeps believing in it (found on Agri Auctions SA: create-preview failed with a NUL-byte fault, was fixed, and the agent
      // went on answering "still failing" without trying again, which the host flagged as "plan only"). Said once per plugin version and issue.
      await commentOn(env, companyId, issueId, `The SEO plugin was updated (version ${PLUGIN_VERSION}). If a tool failed earlier in this task (for example create-preview), call it again now before concluding it is broken: those faults are fixed. Then carry on with the task.`, { dedupeKey: `plugin-update:${PLUGIN_VERSION}:${issueId}` }).catch(() => false);
      // The host's own answer is kept: it refuses a wake for reasons the kit's wakeIssue swallows (blockers, budget, workspace, no assignee).
      let answer = "";
      try {
        const res = await env.ctx.issues.requestWakeup(issueId, companyId, { reason: "This task is waiting for the SEO agent", idempotencyKey: `idle:${issueId}:${Date.now()}` });
        answer = res && (res as { queued?: boolean }).queued === false ? "not queued: the host started no run" : "";
      } catch (error) {
        answer = errorMessage(error);
      }
      await db.updateTask(env.ctx.db, companyId, String(row.id), { evidence: { ...evidence, idleNudges: nudges + 1, idleNudgedAt: env.now().toISOString(), idleNudgeAnswer: answer || "woken" } });
      if (answer) env.ctx.logger.info("SEO idle task wake refused", { issueId, answer });
      else woken += 1;
    } catch (error) {
      env.ctx.logger.info("SEO idle task not woken", { issueId, error: errorMessage(error) });
    }
  }
  return woken;
}


/**
 * A task parked on the Reviewer or the client has nothing for the agent to do. When its issue is flipped back to in_progress (a wake
 * made the agent check it out) the host sees an in-progress issue with no live work and wakes the agent again every 30 seconds
 * ("issue_continuation_needed"): found on Agri Studies (2026-10-05), 20+ runs and an 81 KB thread in 15 minutes. The issue is put back to
 * blocked, which the host leaves alone. Runs from the 5-minute job; returns how many tasks it re-blocked.
 */
export async function reblockParkedTasks(env: Env): Promise<number> {
  const rows = await env.ctx.db.query(
    `SELECT t.id, t.company_id, t.issue_id FROM ${db.t("sprint_tasks")} t JOIN ${db.t("sprints")} s ON s.id = t.sprint_id
      WHERE s.status = 'active' AND t.assignee_kind IN ('reviewer', 'client') AND t.status = 'in_progress' AND t.issue_id IS NOT NULL LIMIT 30`,
  );
  let blocked = 0;
  for (const row of rows) {
    const companyId = String(row.company_id);
    const issueId = String(row.issue_id);
    try {
      const issue = await getIssue(env, companyId, issueId);
      // in_review is a sign-off waiting for the Reviewer or the owner (block-task review): not this function's to change.
      if (!issue || ["done", "cancelled", "blocked", "in_review"].includes(String(issue.status))) continue;
      if (!(await patchIssue(env, companyId, issueId, { status: "blocked" }))) continue;
      await db.updateTask(env.ctx.db, companyId, String(row.id), { status: "blocked", issue_status: "blocked" });
      blocked += 1;
    } catch (error) {
      env.ctx.logger.info("SEO parked task not re-blocked", { issueId, error: errorMessage(error) });
    }
  }
  return blocked;
}


/**
 * The task's issue is stuck where the plugin cannot reach (the host holds it behind a recovery action): the old issue is cancelled with a
 * pointer, the task loses its issue and a new one is opened for it, with the same description and owner. The agent's work is read from the
 * live site by the task itself, so nothing is lost. Returns true when a new issue was opened.
 */
export async function reissueTask(env: Env, companyId: string, taskId: string, oldIssueId: string, why: string): Promise<boolean> {
  const task = await db.getTask(env.ctx.db, companyId, taskId);
  if (!task || task.issueId !== oldIssueId) return false;
  const ctx = await loadSprintContext(env, companyId, task.sprintId);
  // Only sprints a person put on automatic client sign-off: elsewhere a stuck task is for the owner to see.
  if (ctx.sprint.status !== "active" || isRehearsalSprint(ctx.sprint) || !ctx.sprint.rootIssueId || ctx.sprint.clientSignoff !== "auto") return false;
  const reissues = Number(((task.evidence ?? {}) as { reissues?: number }).reissues ?? 0);
  await commentOn(env, companyId, oldIssueId, `Stuck: ${why} A new issue is opened for this task and this one is closed. Nothing is lost: the task reads the live state again.`);
  await patchIssue(env, companyId, oldIssueId, { status: "cancelled" });
  await db.updateTask(env.ctx.db, companyId, task.id, {
    issue_id: null,
    issue_identifier: null,
    issue_status: null,
    issue_project_id: null,
    status: "not_started",
    blocker_reason: null,
    assignee_kind: null,
    evidence: { ...(task.evidence ?? {}), reissues: reissues + 1, idleNudges: 0, idleNudgedAt: null, idleNudgeAnswer: null, previousIssueId: oldIssueId },
  });
  // The task had started before any crawl hold: its fresh issue opens regardless (PAR-16197 T2a).
  const opened = await materialiseDueTasks(env, { info: ctx.info, sprint: ctx.sprint, day: ctx.clock.day, agent: await resolveAgent(env, companyId), projectId: ctx.sprint.projectId }, { onlyTaskIds: [task.id], bypassCrawlGate: true });
  return opened.created > 0;
}


/** Whether any client preview has been made for the task (a cancelled one is not a preview the client can answer). */
export async function taskHasPreview(env: Env, companyId: string, taskId: string): Promise<boolean> {
  const rows = await env.ctx.db.query(`SELECT 1 FROM ${db.t("previews")} WHERE company_id = $1 AND task_id = $2 AND status <> 'cancelled' LIMIT 1`, [companyId, taskId]);
  return rows.length > 0;
}

/**
 * A page-writing task of a sprint on automatic client sign-off that an agent handed to a person ("apply this change set in wp-admin")
 * before this was refused: the Needs you line is closed and the task goes back to the agent, told to make previews. Found on Agri Auctions SA
 * (2026-10-05). Once per task. Runs from the 5-minute job; returns how many tasks it took back.
 */
export async function reclaimPersonHandOffs(env: Env): Promise<number> {
  const rows = await env.ctx.db.query(
    `SELECT t.id, t.company_id, t.sprint_id, t.issue_id, t.evidence, t.human_ask FROM ${db.t("sprint_tasks")} t JOIN ${db.t("sprints")} s ON s.id = t.sprint_id
      WHERE s.status = 'active' AND s.client_signoff = 'auto' AND t.task_type = 'page-write' AND t.status = 'blocked' AND t.issue_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM ${db.t("previews")} p WHERE p.task_id = t.id AND p.status <> 'cancelled') LIMIT 20`,
  );
  let taken = 0;
  for (const row of rows) {
    const companyId = String(row.company_id);
    try {
      const evidence = typeof row.evidence === "string" ? (JSON.parse(String(row.evidence)) as Record<string, any>) : ((row.evidence ?? {}) as Record<string, any>);
      if (evidence.reclaimedHandOff) continue;
      const task = await db.getTask(env.ctx.db, companyId, String(row.id));
      if (!task || !task.issueId) continue;
      const { sprint, info } = await loadSprintContext(env, companyId, task.sprintId);
      if (!isAutoSignoff(sprint)) continue;
      // The hand-off lines about this task: a change set for a person to apply (any key), never a setup item (a login, a repo link).
      const digests = await db.openNeedsYouDigests(env.ctx.db, companyId);
      const lines = digests
        .filter((d) => d.sprintId === sprint.id)
        .flatMap((d) => d.items)
        .filter((i) => i.status === "open" && (i.taskIds ?? []).includes(task.id) && ["task", "review", "pr"].includes(i.kind) && !(STANDARD_KEYS as readonly string[]).includes(i.key));
      if (lines.length === 0 && !row.human_ask) continue;
      if (lines.length > 0) await closeNeedsYouItems(env, info, sprint, lines.map((i) => i.key), "plugin", "Taken back: on this sprint a page's change goes to the client as a preview, not to a person.").catch(() => 0);
      if (!(await patchIssue(env, companyId, task.issueId, { status: "todo" }))) continue;
      await db.updateTask(env.ctx.db, companyId, task.id, { status: "in_progress", issue_status: "todo", assignee_kind: "agent", blocker_reason: null, human_ask: null, evidence: { ...(task.evidence ?? {}), reclaimedHandOff: true } });
      await commentOn(env, companyId, task.issueId, `Client sign-off is automatic on this sprint, so this page's change is not handed to a person. The Needs you line was closed. Make a preview of each page with partnersinbiz.seo:create-preview (taskId ${task.id}) and end your turn: the plugin parks the task on the client, drafts the approval email and wakes you when they answer. (If create-preview failed before, that was a plugin fault that is fixed.)`);
      await wakeIssue(env.ctx, task.issueId, companyId, "Make previews instead of a hand-off");
      taken += 1;
    } catch (error) {
      env.ctx.logger.info("SEO person hand-off not taken back", { taskId: String(row.id), error: errorMessage(error) });
    }
  }
  return taken;
}

async function requireSprintOrNull(env: Env, companyId: string, sprintId: string): Promise<db.Sprint> {
  return (await db.getSprint(env.ctx.db, companyId, sprintId)) as db.Sprint;
}

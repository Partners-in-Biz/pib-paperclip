/**
 * The site-live gate (PAR-15787, plan T3). A sprint whose site is not live does no SEO work: under `enforce` it is held as a pause
 * ("Waiting for launch", `launch.pausedByGate`), its agent task issues are parked, it is re-checked once a day and it starts the day
 * the site is live (that day is Day 0). `observe` only records the verdict; `off` fetches nothing. Switching to off or observe
 * releases every gate hold at the next daily run; a person's own pause is never undone by the gate.
 *
 * State lives in the sprint's `verification.launch` (no schema change). The check's write is compare-and-set on `liveAt`, so a
 * person who marks the site live while a check runs always wins: the check then writes nothing and parks nothing.
 */
import * as db from "../db.js";
import { classifyLaunch, type LaunchGate, type LaunchKind, type LaunchResponse, type LaunchVerdict } from "../engine/launch.js";
import { isRehearsalSprint } from "../engine/rehearsal.js";
import { isRunning, issueRoom, nextSprintStatus, sprintClock, type SprintStatus } from "../engine/sprint.js";
import { daysBetween, localDateOf } from "../engine/time.js";
import { resolveAgent } from "./agent.js";
import { actorLabel, companyInfo, errorMessage, reqStr, SeoError, str, type Actor, type CompanyInfo, type Env, type Params } from "./common.js";
import { requireSprint } from "./context.js";
import { commentOn } from "./issues.js";
import { materialiseDueTasks, parkSprintTasks, restoreParkedTasks } from "./tasks.js";

/** env.site has no timeout of its own (plan E5). */
export const LAUNCH_FETCH_TIMEOUT_MS = 20_000;
/** Only the `<title>` is read; the rest of a big page is not needed. */
export const LAUNCH_MAX_CHARS = 200_000;
/** After this many days waiting, the owner gets one reminder on the sprint issue. */
export const LAUNCH_NOTICE_DAYS = 14;
export const WAITING_FOR_LAUNCH = "Waiting for launch";

export interface LaunchState {
  verdict: LaunchVerdict;
  kind: LaunchKind | "override";
  reason: string;
  checkedAt: string;
  /** The company-local date of the last check: the daily re-check runs once per day. */
  checkedOn: string;
  /** Fixed at the first check: the sprint had a daily run before it (only a title marker or parking redirect holds it). */
  grandfathered: boolean;
  waitingSince?: string | null;
  liveAt?: string | null;
  pausedByGate?: boolean;
  override?: { by: string; at: string; note: string | null };
  notifiedAt?: string | null;
}

export function launchOf(sprint: Pick<db.Sprint, "verification">): Partial<LaunchState> | null {
  const value = sprint.verification?.launch;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Partial<LaunchState>) : null;
}

/** Paused by the gate (not by a person): the only pause the gate re-checks and lifts by itself. */
export function isGateHeld(sprint: Pick<db.Sprint, "status" | "verification">): boolean {
  return sprint.status === "paused" && launchOf(sprint)?.pausedByGate === true;
}

export function waitingReason(reason: string | null | undefined): string {
  return `${WAITING_FOR_LAUNCH}: ${reason || "the site is not live yet"}`;
}

export interface LaunchOutcome {
  sprintId: string;
  gate: LaunchGate;
  /** The site was fetched by this call. */
  checked: boolean;
  skipped?: "rehearsal" | "off" | "live";
  verdict?: LaunchVerdict;
  kind?: string;
  reason?: string;
  /** The sprint is held for launch after this call. */
  held: boolean;
  /** This call put the hold on. */
  heldNow?: boolean;
  /** This call lifted a gate hold: the site is live, or the gate was switched to off/observe. */
  released?: "live" | "gate";
  status?: SprintStatus;
  tasksRestored?: number;
  issuesOpened?: number;
  /** A person marked the site live while this check ran: nothing was written. */
  raced?: boolean;
  /** An established sprint the check could not confirm (a status code or fetch error): it keeps running. */
  warning?: string;
  launch: Partial<LaunchState> | null;
}

/** GET the site's root URL through the SSRF-guarded fetcher, under a hard deadline. Never throws: an error is a verdict too. */
async function fetchRoot(env: Env, siteUrl: string, timeoutMs: number): Promise<LaunchResponse | { error: unknown }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
  });
  try {
    const res = await Promise.race([env.site(siteUrl, { maxChars: LAUNCH_MAX_CHARS }), deadline]);
    return { status: res.status, url: res.url || siteUrl, text: res.text ?? "" };
  } catch (error) {
    return { error };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Check one sprint's site and act on the verdict under the instance's `launchGate`:
 * - off: nothing is fetched; a gate hold is released.
 * - observe: the verdict is recorded; a gate hold is released.
 * - enforce: a running sprint (or one a person is resuming) whose site waits is held; a held sprint whose site is live starts.
 * Skipped for a rehearsal sprint and, unless `force`, once `liveAt` is set (forced on a live sprint it only reports).
 */
export async function checkLaunch(
  env: Env,
  info: CompanyInfo,
  sprint: db.Sprint,
  opts: { force?: boolean; resuming?: boolean; timeoutMs?: number; actor?: Actor } = {},
): Promise<LaunchOutcome> {
  const gate = info.loaded.config.launchGate;
  const prev = launchOf(sprint);
  const base = { sprintId: sprint.id, gate };
  if (isRehearsalSprint(sprint)) return { ...base, checked: false, skipped: "rehearsal", held: false, launch: prev };
  if (gate === "off") {
    if (isGateHeld(sprint)) return { ...base, checked: false, skipped: "off", ...(await releaseHold(env, info, sprint, { live: false, gate, actor: opts.actor })) };
    return { ...base, checked: false, skipped: "off", held: false, launch: prev };
  }
  if (prev?.liveAt) {
    // A release that stopped half way (liveAt written, status not): finish it.
    if (isGateHeld(sprint)) return { ...base, checked: false, skipped: "live", ...(await releaseHold(env, info, sprint, { live: true, gate, actor: opts.actor })) };
    if (!opts.force) return { ...base, checked: false, skipped: "live", held: false, launch: prev };
  }

  const grandfathered = typeof prev?.grandfathered === "boolean" ? prev.grandfathered : sprint.lastDailyOn != null;
  const result = classifyLaunch(await fetchRoot(env, sprint.siteUrl, opts.timeoutMs ?? LAUNCH_FETCH_TIMEOUT_MS), { grandfathered });
  const verdict = { verdict: result.verdict, kind: result.kind, reason: result.reason };
  // Seen live once, the checks are over (Q6): a forced check on a live sprint only reports.
  if (prev?.liveAt) return { ...base, checked: true, ...verdict, held: false, launch: prev };

  const now = env.now().toISOString();
  const held = isGateHeld(sprint);
  const state: LaunchState = {
    ...(prev ?? {}),
    ...verdict,
    checkedAt: now,
    checkedOn: info.today,
    grandfathered,
    waitingSince: result.verdict === "waiting" ? (prev?.waitingSince ?? now) : result.verdict === "live" ? null : (prev?.waitingSince ?? null),
    pausedByGate: held,
    ...(result.verdict === "live" ? { liveAt: now } : {}),
  };

  const canHold = isRunning(sprint.status) || (opts.resuming === true && (sprint.status === "paused" || sprint.status === "archived"));
  if (gate === "enforce" && result.verdict === "waiting" && canHold && !held) {
    const hold: LaunchState = { ...state, pausedByGate: true };
    const rows = await db.holdSprintForLaunch(env.ctx.db, sprint.companyId, sprint.id, sprint.status, waitingReason(result.reason), hold as unknown as Record<string, unknown>);
    if (rows === 0) return raced(env, sprint, base, verdict);
    const paused = { ...sprint, status: "paused" as const, pausedReason: waitingReason(result.reason) };
    const parked = await parkSprintTasks(env, paused, "launch").catch((error: unknown) => {
      env.ctx.logger.info("SEO launch hold: tasks not parked", { sprintId: sprint.id, error: errorMessage(error) });
      return 0;
    });
    if (sprint.rootIssueId) {
      await commentOn(
        env,
        sprint.companyId,
        sprint.rootIssueId,
        `${waitingReason(result.reason)}. No SEO work runs until the site is live; it is checked daily.${parked ? ` ${parked} task issue${parked === 1 ? "" : "s"} parked (unassigned, backlog).` : ""} If the site is live, use The site is live on the SEO page.`,
        { dedupeKey: `launch-hold:${sprint.id}:${hold.waitingSince}` },
      ).catch(() => false);
    }
    return { ...base, checked: true, ...verdict, held: true, heldNow: true, status: "paused", launch: hold };
  }

  const rows = await db.setVerificationKey(env.ctx.db, sprint.companyId, sprint.id, "launch", state, { onlyIfUnset: "liveAt" });
  if (rows === 0) return raced(env, sprint, base, verdict);

  if (held && (result.verdict === "live" || gate !== "enforce")) {
    return { ...base, checked: true, ...verdict, ...(await releaseHold(env, info, { ...sprint, verification: { ...sprint.verification, launch: state } }, { live: result.verdict === "live", gate, actor: opts.actor })) };
  }
  if (held) {
    const notified = await noticeLongWait(env, info, sprint, state);
    return { ...base, checked: true, ...verdict, held: true, launch: notified ?? state };
  }
  const warning =
    gate === "enforce" && result.verdict === "unknown" && isRunning(sprint.status)
      ? `Site-live check: ${result.reason}. Not held (the sprint already ran); if the site is down, pause the sprint.`
      : undefined;
  return { ...base, checked: true, ...verdict, held: false, ...(warning ? { warning } : {}), launch: state };
}

/** A person marked the site live while the check ran: re-read and stop (nothing written, nothing parked). */
async function raced(env: Env, sprint: db.Sprint, base: { sprintId: string; gate: LaunchGate }, verdict: { verdict: LaunchVerdict; kind: string; reason: string }): Promise<LaunchOutcome> {
  const fresh = (await db.getSprint(env.ctx.db, sprint.companyId, sprint.id)) ?? sprint;
  return { ...base, checked: true, ...verdict, held: isGateHeld(fresh), raced: true, status: fresh.status, launch: launchOf(fresh) };
}

/** One reminder on the sprint issue once a held sprint has waited LAUNCH_NOTICE_DAYS days. */
async function noticeLongWait(env: Env, info: CompanyInfo, sprint: db.Sprint, state: LaunchState): Promise<LaunchState | null> {
  if (state.notifiedAt || !state.waitingSince || !sprint.rootIssueId) return null;
  const since = localDateOf(state.waitingSince, info.timezone);
  if (!since || daysBetween(since, info.today) < LAUNCH_NOTICE_DAYS) return null;
  const notifiedAt = env.now().toISOString();
  // The flag first: a failed comment is not retried every day, a lost flag would repeat the comment.
  await db.mergeLaunchFields(env.ctx.db, sprint.companyId, sprint.id, { notifiedAt });
  await commentOn(
    env,
    sprint.companyId,
    sprint.rootIssueId,
    `Still not live after ${LAUNCH_NOTICE_DAYS} days: ${state.reason}. Check the site URL (${sprint.siteUrl}), or mark it live with The site is live on the SEO page.`,
    { dedupeKey: `launch-notice:${sprint.id}` },
  ).catch(() => false);
  return { ...state, notifiedAt };
}

/**
 * Lift a gate hold: the site is live (`live`), or the gate was switched to off/observe. The plan starts today (Day 0) unless a
 * person set a later start date; the status follows the clock; parked task issues come back (capped by the sprint's room) and
 * the due ones open.
 */
export async function releaseHold(
  env: Env,
  info: CompanyInfo,
  sprint: db.Sprint,
  opts: { live: boolean; gate: LaunchGate; actor?: Actor },
): Promise<Pick<LaunchOutcome, "held" | "released" | "status" | "tasksRestored" | "issuesOpened" | "launch">> {
  const today = info.today;
  const startDate = sprint.startDate < today ? today : sprint.startDate;
  const clock = sprintClock(startDate, today);
  const status = nextSprintStatus("active", clock);
  await db.mergeLaunchFields(env.ctx.db, sprint.companyId, sprint.id, { pausedByGate: false });
  await db.updateSprint(env.ctx.db, sprint.companyId, sprint.id, {
    status,
    paused_reason: null,
    start_date: startDate,
    current_day: clock.day,
    current_week: clock.week,
    current_phase: clock.phase,
  });
  const fresh: db.Sprint = { ...sprint, status, pausedReason: null, startDate, verification: { ...sprint.verification, launch: { ...(launchOf(sprint) ?? {}), pausedByGate: false } } };
  const agent = await resolveAgent(env, sprint.companyId);
  let restored = 0;
  let opened = 0;
  try {
    restored = (await restoreParkedTasks(env, fresh, { agent, actor: opts.actor })).restored;
  } catch (error) {
    env.ctx.logger.info("SEO launch release: parked tasks not restored", { sprintId: sprint.id, error: errorMessage(error) });
  }
  if (fresh.rootIssueId) {
    try {
      const inFlight = (await db.listTasks(env.ctx.db, sprint.companyId, sprint.id, { status: ["not_started", "in_progress"] })).filter((t) => t.issueId && t.assigneeKind === "agent").length;
      const room = issueRoom(inFlight);
      if (room > 0) opened = (await materialiseDueTasks(env, { info, sprint: fresh, day: clock.day, agent, projectId: fresh.projectId }, { limit: room })).created;
    } catch (error) {
      env.ctx.logger.info("SEO launch release: due tasks not opened", { sprintId: sprint.id, error: errorMessage(error) });
    }
    const start = startDate === today ? "the plan starts today (Day 0)" : `the plan starts on ${startDate}, the start date a person set`;
    const why = opts.live ? "Site is live" : `The site-live gate is set to ${opts.gate}: the ${WAITING_FOR_LAUNCH} hold is lifted`;
    const counts = [restored ? `${restored} parked task issue${restored === 1 ? "" : "s"} handed back` : "", opened ? `${opened} due task issue${opened === 1 ? "" : "s"} opened` : ""].filter(Boolean).join(", ");
    await commentOn(env, sprint.companyId, fresh.rootIssueId, `${why}: ${start}.${counts ? ` ${counts}.` : ""}`).catch(() => false);
  }
  return { held: false, released: opts.live ? "live" : "gate", status, tasksRestored: restored, issuesOpened: opened, launch: launchOf(fresh) };
}

/**
 * The daily re-check of gate-held sprints (they are paused, so the daily run does not select them): once a day per sprint under
 * enforce; under off or observe every hold is released at once (the kill switch).
 */
export async function checkWaitingLaunches(
  env: Env,
  ready: (companyId: string) => Promise<CompanyInfo | null>,
): Promise<{ checked: number; released: number; errors: string[] }> {
  const sprints = await db.listGateHeldSprints(env.ctx.db);
  const infos = new Map<string, CompanyInfo | null>();
  let checked = 0;
  let released = 0;
  const errors: string[] = [];
  for (const sprint of sprints) {
    if (!infos.has(sprint.companyId)) infos.set(sprint.companyId, await ready(sprint.companyId));
    const info = infos.get(sprint.companyId);
    if (!info) continue;
    if (info.loaded.config.launchGate === "enforce" && launchOf(sprint)?.checkedOn === info.today) continue;
    try {
      const outcome = await checkLaunch(env, info, sprint);
      checked += 1;
      if (outcome.released) released += 1;
    } catch (error) {
      errors.push(`${sprint.id}: ${errorMessage(error)}`);
      env.ctx.logger.error("SEO site-live re-check failed", { sprintId: sprint.id, error: errorMessage(error) });
    }
  }
  return { checked, released, errors };
}

/** Tool `check-site-live` (person or agent): check the site now and act on the verdict. */
export async function checkSiteLiveTool(env: Env, companyId: string, actor: Actor, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  if (sprint.status === "archived") throw new SeoError("This sprint is archived: nothing is checked for it.");
  const info = await companyInfo(env, companyId);
  const outcome = await checkLaunch(env, info, sprint, { force: true, actor });
  const fresh = (await db.getSprint(env.ctx.db, companyId, sprint.id)) ?? sprint;
  return {
    ...outcome,
    status: fresh.status,
    launch: launchOf(fresh),
    next:
      outcome.skipped === "off"
        ? "The site-live gate is off: nothing is checked."
        : outcome.skipped === "rehearsal"
          ? "A rehearsal sprint is never checked."
          : outcome.held
            ? "Still waiting for launch: nothing runs until the site is live. It is checked daily; a person can mark it live (mark-site-live)."
            : outcome.released
              ? "The sprint is running again."
              : "Nothing is held.",
  };
}

/** Tool `mark-site-live` (a person only: it starts paid work). Records who and when, then starts a held sprint. */
export async function markSiteLive(env: Env, companyId: string, actor: Actor, params: Params) {
  if (actor.kind !== "user") throw new SeoError("Only a person can mark a site live: it starts the paid SEO work. Use check-site-live to check it.");
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  if (sprint.status === "archived") throw new SeoError("This sprint is archived: resume it first.");
  const note = str(params, "note", { max: 500 }) ?? null;
  const info = await companyInfo(env, companyId);
  const now = env.now().toISOString();
  await db.mergeLaunchFields(env.ctx.db, companyId, sprint.id, {
    verdict: "live",
    kind: "override",
    reason: `marked live by ${actorLabel(actor)}`,
    liveAt: now,
    checkedAt: now,
    checkedOn: info.today,
    override: { by: actor.userId ?? "user", at: now, note },
  });
  const fresh = (await db.getSprint(env.ctx.db, companyId, sprint.id)) ?? sprint;
  const release = isGateHeld(fresh) ? await releaseHold(env, info, fresh, { live: true, gate: info.loaded.config.launchGate, actor }) : null;
  if (!release && fresh.rootIssueId) {
    await commentOn(env, companyId, fresh.rootIssueId, `Site marked live by ${actorLabel(actor)}${note ? `: ${note}` : ""}. The site-live check stops for this sprint.`).catch(() => false);
  }
  const after = (await db.getSprint(env.ctx.db, companyId, sprint.id)) ?? fresh;
  return { sprintId: sprint.id, liveAt: now, status: after.status, released: Boolean(release), ...(release ? { tasksRestored: release.tasksRestored, issuesOpened: release.issuesOpened } : {}), launch: launchOf(after) };
}

/**
 * Sprint lifecycle: create (seed template + backlinks + integrations + root
 * issue), read, today's plan, autopilot and status changes, digests.
 */
import { randomUUID } from "node:crypto";
import { clientServiceRefusal, hasCrmClientService } from "@partnersinbiz/pib-plugin-kit";
import { sameClient } from "@partnersinbiz/pib-plugin-kit/client-ref";
import { ORIGIN } from "../constants.js";
import { NAMESPACE } from "../namespace.js";
import * as db from "../db.js";
import { announcementLine } from "./handoff.js";
import { digestComment, rootIssueDescription, rootIssueTitle } from "../engine/copy.js";
import {
  AUTOPILOT_MODES,
  PACINGS,
  isRunning,
  nextSprintStatus,
  OPEN_TASK_STATUSES,
  sprintClock,
  type AutopilotMode,
  type SprintStatus,
} from "../engine/sprint.js";
import { scopeParamValue, sprintScope } from "../engine/scope.js";
import { isRehearsalSprint, REHEARSAL_NOTE } from "../engine/rehearsal.js";
import { addDays } from "../engine/time.js";
import { dueDayFor, PHASE_NAMES, TEMPLATE_VERSION, type SprintPhase } from "../templates/outrank-90.js";
import { BUSINESS_TYPES, businessTypeOf, defaultBusinessType, planFor, planOf, type BusinessType, type PlanVariant } from "../templates/plans.js";
import { ensureProject, resolveAgent } from "./agent.js";
import { sprintOverviews, withRunFailures, type SprintOverview } from "./overview.js";
import { RUNS_TROUBLE } from "../engine/due.js";
import { plural } from "../engine/plain.js";
import {
  actorLabel,
  assignableUser,
  bool,
  canonicalSiteUrl,
  cockpitPath,
  companyInfo,
  errorMessage,
  isoDateParam,
  num,
  oneOf,
  reqStr,
  SeoError,
  str,
  strList,
  type Actor,
  type CompanyInfo,
  type Env,
  type Params,
} from "./common.js";
import { assertWritable, clockFor, loadSprintContext, requireSprint, sprintCopy } from "./context.js";
import { commentOn, getIssue, openIssue, patchIssue } from "./issues.js";
import { requireClient, scopeParam } from "./scope.js";
import { cancelRehearsalIssues } from "./rehearsal.js";
import { CRAWL_GATE_SELF_CLEARS, crawlHoldLine } from "../engine/crawl-gate.js";
import { crawlHoldReason } from "./crawl-hold.js";
import { flagHandParkedTasks, materialiseDueTasks, PARK_ISSUES_MAX, parkSprintTasks, restoreParkedTasks, startTasksNow } from "./tasks.js";
import { nextWeekToRelease } from "../engine/pacing.js";
import { groupViews } from "./chunks.js";
import { geoSummary } from "./geo.js";
import { ga4Line } from "./analytics.js";
import { addGeoTasks, logStartingSwitches, requireGoogleKeyFor, startingSwitches } from "./switches.js";
import { switchesOf } from "../engine/switches.js";
import { loadServiceAccount } from "./google-access.js";
import { needsYouView } from "./needs-you.js";
import { playbookSummary } from "./playbook.js";
import { autoLinkClientProject, siteLinkView } from "./site.js";
import { autoLinkWordPressSite, sprintWordPressSite, wordPressSiteView } from "./wordpress.js";
import { isCodeTask } from "../engine/site-change.js";
import { geoLine } from "../engine/geo.js";
import { checkLaunch, isGateHeld, launchOf, WAITING_FOR_LAUNCH } from "./launch.js";

/** The plan to seed: `businessType` when given, else local for a client and software for our own sites. */
export function businessTypeParam(params: Params, forClient: boolean): BusinessType {
  return oneOf(params, "businessType", BUSINESS_TYPES) ?? defaultBusinessType(forClient);
}

export async function seedTemplate(env: Env, sprint: db.Sprint, plan: PlanVariant = planOf(sprint.templateId)): Promise<{ tasks: number; backlinks: number }> {
  const tasks = await db.insertTasks(
    env.ctx.db,
    plan.tasks.map((task) => ({
      id: randomUUID(),
      companyId: sprint.companyId,
      sprintId: sprint.id,
      templateKey: task.templateKey,
      week: task.week,
      phase: task.phase,
      dueDay: dueDayFor(task.week, task.dueDay),
      focus: task.focus,
      title: task.title,
      description: null,
      taskType: task.taskType,
      owner: task.owner,
      autopilotEligible: task.autopilotEligible,
      playbookKey: task.playbook,
      source: "template" as const,
      parentOptimizationId: null,
      context: null,
    })),
  );
  const backlinks = await db.insertBacklinks(
    env.ctx.db,
    plan.sources.map((dir) => ({
      id: randomUUID(),
      companyId: sprint.companyId,
      sprintId: sprint.id,
      source: dir.source,
      domain: dir.domain,
      url: null,
      submitUrl: null,
      type: dir.type ?? "directory",
      dr: dir.dr,
      status: "not_started",
      notes: null,
      discoveredVia: "template",
    })),
  );
  // Google Analytics gets its row only when a person switched it on for this sprint.
  const integrations: Array<{ provider: "gsc" | "pagespeed" | "bing" | "ga4"; status: string }> = [
    { provider: "gsc", status: "disconnected" },
    { provider: "pagespeed", status: "enabled" },
    { provider: "bing", status: "disabled" },
    ...(sprint.ga4Enabled ? [{ provider: "ga4" as const, status: "disconnected" }] : []),
  ];
  for (const { provider, status } of integrations) {
    await db.ensureIntegration(env.ctx.db, { id: randomUUID(), companyId: sprint.companyId, sprintId: sprint.id, provider, status });
  }
  await db.updateSprint(env.ctx.db, sprint.companyId, sprint.id, {
    seeded_at: new Date().toISOString(),
    template_id: plan.id,
    template_version: TEMPLATE_VERSION,
  });
  // The AI-search tasks are an add-on: only a sprint a person switched AI search on for gets them.
  const geo = sprint.geoEnabled ? await addGeoTasks(env, sprint) : { added: 0, revived: 0 };
  return { tasks: tasks + geo.added, backlinks };
}

/** Create the sprint's root issue in the SEO project if it is missing. A rehearsal sprint never has one. */
export async function ensureRootIssue(env: Env, info: CompanyInfo, sprint: db.Sprint, projectId: string | null): Promise<db.Sprint> {
  if (isRehearsalSprint(sprint)) return sprint;
  if (sprint.rootIssueId) {
    const existing = await getIssue(env, sprint.companyId, sprint.rootIssueId);
    // A closed root issue is retired (e.g. its thread grew too long to hand an agent): open a fresh one.
    if (existing && (existing.status === "done" || existing.status === "cancelled")) {
      // fall through to create a new root issue
    } else if (existing) {
      if (existing.identifier && existing.identifier !== sprint.rootIssueIdentifier) {
        await db.updateSprint(env.ctx.db, sprint.companyId, sprint.id, { root_issue_identifier: existing.identifier });
        return { ...sprint, rootIssueIdentifier: existing.identifier };
      }
      return sprint;
    }
  }
  const created = await openIssue(env, {
    companyId: sprint.companyId,
    sprint,
    title: rootIssueTitle(sprint),
    description: rootIssueDescription(sprintCopy(sprint), { startDate: sprint.startDate, cockpitPath: cockpitPath(info, sprint) }),
    originKind: ORIGIN.sprint,
    originId: sprint.id,
    projectId: projectId ?? sprint.projectId,
    assigneeUserId: assignableUser(sprint.ownerUserId),
    wake: false,
  });
  const issue = await getIssue(env, sprint.companyId, created.id);
  await db.updateSprint(env.ctx.db, sprint.companyId, sprint.id, {
    root_issue_id: created.id,
    root_issue_identifier: issue?.identifier ?? null,
    project_id: projectId ?? sprint.projectId,
  });
  return { ...sprint, rootIssueId: created.id, rootIssueIdentifier: issue?.identifier ?? null, projectId: projectId ?? sprint.projectId };
}

async function responsibleUser(env: Env, companyId: string, actor: Actor): Promise<string | null> {
  if (actor.kind === "user") return actor.userId;
  if (actor.kind === "agent") return actor.responsibleUserId;
  return null;
}

export async function createSprint(env: Env, companyId: string, actor: Actor, params: Params) {
  const info = await companyInfo(env, companyId);
  const siteUrl = canonicalSiteUrl(reqStr(params, "siteUrl", { max: 500 }));
  // No client = Partners in Biz's own site. A client must be a real CRM company or contact.
  const scope = scopeParam(params) ?? null;
  if (!scope && str(params, "clientName", { max: 200 })) {
    throw new SeoError('clientName is not accepted. For client work pass client "company:<CRM company id>" or "contact:<CRM contact id>"; for a Partners in Biz site omit client and use siteName.');
  }
  const client = scope ? await requireClient(env, companyId, scope) : null;
  const clientKind = client?.kind ?? null;
  const clientRef = client?.id ?? null;
  const clientName = client?.name ?? null;
  // A fixture site or the canary client: the sprint is made and can be read, but nothing is opened or linked for it (engine/rehearsal.ts).
  const rehearsal = isRehearsalSprint({ siteUrl, clientRef });
  // Paid client service gate: own-org sprints and canary rehearsals are allowed; real clients need "seo" enabled in CRM.
  if (client && !rehearsal) {
    const enabled = await hasCrmClientService(env.ctx, NAMESPACE, companyId, { kind: client.kind, id: client.id }, "seo");
    if (!enabled) throw new SeoError(clientServiceRefusal(client.name, { kind: client.kind, id: client.id }, "seo", "SEO"));
  }
  const host = new URL(siteUrl).hostname.replace(/^www\./, "");
  const siteName = str(params, "siteName", { max: 200 }) ?? clientName ?? host;
  const startDate = isoDateParam(params, "startDate") ?? info.today;
  const autopilotMode = oneOf(params, "autopilotMode", AUTOPILOT_MODES) ?? info.loaded.config.defaultAutopilotMode;
  if (actor.kind === "agent" && autopilotMode === "full") throw new SeoError("An agent cannot create a sprint in full autopilot; use safe and ask a person to raise it.");
  const ownerParam = str(params, "ownerUserId", { max: 200 });
  const ownerUserId = ownerParam === "none" ? null : ownerParam ?? (await responsibleUser(env, companyId, actor));
  const clock = sprintClock(startDate, info.today);
  const plan = planFor(businessTypeParam(params, Boolean(client)));
  // The extras (AI search, Google Analytics, page groups) start off, or as the company's default for new sprints, or as the
  // person creating the sprint chose: an agent cannot choose them.
  const start = await startingSwitches(env, companyId, actor, params);
  if (start.explicit.ga4 === true) await requireGoogleKeyFor(info);
  const id = randomUUID();
  await db.insertSprint(env.ctx.db, {
    id,
    companyId,
    name: siteName,
    siteUrl,
    siteName,
    clientKind,
    clientRef,
    clientName,
    status: clock.runningStatus,
    startDate,
    templateId: plan.id,
    templateVersion: TEMPLATE_VERSION,
    autopilotMode,
    ownerUserId,
    notes: str(params, "notes", { max: 4000 }) ?? null,
    switches: start.switches,
  });
  // Manual pacing is set before the plan is seeded, so none of its tasks opens on the calendar: a person starts each week.
  if (oneOf(params, "pacing", PACINGS) === "manual") await db.updateSprint(env.ctx.db, companyId, id, { pacing: "manual" });
  await logStartingSwitches(env, companyId, id, start, actor).catch((error: unknown) => env.ctx.logger.info("SEO switch trail not written for a new sprint", { sprintId: id, error: errorMessage(error) }));
  let sprint = await requireSprint(env, companyId, id);
  // The client's one WordPress site at this URL with a connected Connector: link it now (best effort, never fails creation).
  let wordpressLinked: string | null = null;
  if (client && !rehearsal) {
    try {
      const wp = await autoLinkWordPressSite(env, sprint);
      if (wp) {
        await db.updateSprint(env.ctx.db, companyId, id, { site_access: "wordpress", site_id: wp.id, hosting: "other" });
        sprint = await requireSprint(env, companyId, id);
        wordpressLinked = wp.url;
      }
    } catch (error) {
      env.ctx.logger.info("SEO WordPress auto-link skipped", { sprintId: id, error: errorMessage(error) });
    }
  }
  const seeded = await seedTemplate(env, sprint, plan);
  // create-sprint runs as a tool: do not wait on the skill sync (PAR-11023).
  void env.skills.soon(companyId);
  // A client sprint works in the client's own project when one exists; the company SEO project is the fallback.
  // A rehearsal sprint has no issues, so it needs neither: no project is linked or created for it.
  if (!rehearsal) sprint = await autoLinkClientProject(env, sprint);
  const requestedClientProjectId = str(params, "clientProjectId", { max: 200 });
  if (client && !rehearsal && !sprint.clientProjectId && requestedClientProjectId) {
    try {
      const proj = (await env.ctx.projects.get(requestedClientProjectId, companyId)) as { archivedAt?: unknown } | null;
      if (proj && !proj.archivedAt) {
        await db.updateSprint(env.ctx.db, companyId, sprint.id, { client_project_id: requestedClientProjectId, project_id: requestedClientProjectId });
        sprint = { ...sprint, clientProjectId: requestedClientProjectId, projectId: requestedClientProjectId };
      }
    } catch (error) {
      env.ctx.logger.info("SEO requested clientProjectId skipped", { sprintId: sprint.id, projectId: requestedClientProjectId, error: errorMessage(error) });
    }
  }
  const projectId = rehearsal ? null : sprint.clientProjectId ?? (await ensureProject(env, companyId));
  const warnings: string[] = [];
  if (start.warning) warnings.push(start.warning);
  try {
    // Opens nothing for a rehearsal sprint: the sprint stays without a root issue, so no task issue is opened below either.
    sprint = await ensureRootIssue(env, info, { ...sprint, projectId }, projectId);
  } catch (error) {
    warnings.push(`Root issue not created yet (${errorMessage(error)}); the daily run retries.`);
  }
  await db.updateSprint(env.ctx.db, companyId, id, { current_day: clock.day, current_week: clock.week, current_phase: clock.phase });
  // The site-live gate before any task issue opens (PAR-15787): under enforce a site that is not live holds the new sprint.
  let waitingForLaunch: { reason: string } | null = null;
  if (!rehearsal) {
    try {
      const gate = await checkLaunch(env, info, sprint);
      if (gate.held) waitingForLaunch = { reason: gate.reason ?? "the site is not live yet" };
      if (gate.warning) warnings.push(gate.warning);
    } catch (error) {
      warnings.push(`Site-live check: ${errorMessage(error)}`);
    }
  }
  let materialised = { created: 0, remaining: 0, errors: [] as string[] };
  if (sprint.rootIssueId && !waitingForLaunch) {
    materialised = await materialiseDueTasks(
      env,
      { info, sprint, day: clock.day, agent: await resolveAgent(env, companyId), projectId, actor },
      { limit: 12 },
    );
    warnings.push(...materialised.errors);
  }
  return {
    sprintId: id,
    siteUrl,
    siteName,
    client: scopeParamValue(sprintScope({ clientKind, clientRef })),
    clientKind,
    clientRef,
    clientName,
    startDate,
    status: waitingForLaunch ? "paused" : clock.runningStatus,
    day: clock.day,
    week: clock.week,
    autopilotMode,
    ownerUserId,
    businessType: plan.businessType,
    plan: plan.label,
    rootIssueId: sprint.rootIssueId,
    seededTasks: seeded.tasks,
    seededBacklinks: seeded.backlinks,
    issuesOpened: materialised.created,
    issuesPending: materialised.remaining,
    warnings,
    switches: switchesOf(sprint),
    siteAccess: sprint.siteAccess,
    ...(rehearsal ? { rehearsal: true, note: REHEARSAL_NOTE } : {}),
    ...(wordpressLinked ? { wordpressSite: wordpressLinked } : {}),
    ...(waitingForLaunch ? { waitingForLaunch } : {}),
    next: rehearsal
      ? "Read the plan with list-tasks or get-sprint; end the rehearsal with archive-sprint."
      : waitingForLaunch
        ? `${WAITING_FOR_LAUNCH}: ${waitingForLaunch.reason}. No SEO work runs until the site is live; it is checked daily and the plan starts (Day 0) the day it is live. If it is live already, a person uses The site is live on the SEO page (mark-site-live).`
        : wordpressLinked
        ? `Linked to the client's WordPress site ${wordpressLinked} through the PiB Connector: the agent makes SEO changes there itself. The agent verifies Search Console itself with the service account; anything only a person can do goes on the weekly Needs you issue. Wrong plan for this business? change-plan.`
        : "Link the site's repo project (link-site, or the sprint's Integrations tab) so code tasks open there. The agent verifies Search Console itself with the service account; anything only a person can do goes on the weekly Needs you issue. Wrong plan for this business? change-plan.",
  };
}

/** Give a sprint from the first plugin version the 90-day plan. */
export async function upgradeLegacySprint(env: Env, companyId: string, actor: Actor, params: Params) {
  if (actor.kind !== "user") throw new SeoError("Only a board user can start the 90-day plan on an old sprint");
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  if (sprint.seededAt) throw new SeoError("This sprint already has the 90-day plan");
  const info = await companyInfo(env, companyId);
  const startDate = isoDateParam(params, "startDate") ?? info.today;
  const clock = sprintClock(startDate, info.today);
  const plan = planFor(businessTypeParam(params, Boolean(sprint.clientRef)));
  await db.updateSprint(env.ctx.db, companyId, sprint.id, {
    start_date: startDate,
    status: clock.runningStatus,
    owner_user_id: sprint.ownerUserId ?? actor.userId,
    autopilot_mode: info.loaded.config.defaultAutopilotMode,
  });
  const fresh = await requireSprint(env, companyId, sprint.id);
  const seeded = await seedTemplate(env, fresh, plan);
  return { sprintId: sprint.id, startDate, businessType: plan.businessType, plan: plan.label, seededTasks: seeded.tasks, seededBacklinks: seeded.backlinks, next: "The next daily run opens the due tasks as issues." };
}

/**
 * A sprint as tools and the page see it. With its overview: `tasks` holds the
 * counts (due, overdue, stuck and waiting follow engine/due.ts) and `next` the
 * next thing due.
 */
export function sprintView(sprint: db.Sprint, today: string, overview?: SprintOverview) {
  const clock = sprintClock(sprint.startDate, today);
  const running = isRunning(sprint.status);
  const plan = planOf(sprint.templateId);
  return {
    sprintId: sprint.id,
    siteName: sprint.siteName,
    siteUrl: sprint.siteUrl,
    /** Pass this as `client` to tools; null = Partners in Biz's own site. */
    client: scopeParamValue(sprintScope(sprint)),
    clientKind: sprint.clientKind,
    clientRef: sprint.clientRef,
    clientName: sprint.clientName,
    ...(sprint.legacyClientName ? { legacyClientName: sprint.legacyClientName } : {}),
    status: sprint.status,
    /** Why the sprint is paused (the person's reason, or the gate's); null for a resumed sprint or an old paused row with none. */
    pausedReason: sprint.pausedReason,
    legacy: !sprint.seededAt,
    startDate: sprint.startDate,
    day: clock.day,
    week: clock.week,
    phase: clock.phase,
    phaseName: PHASE_NAMES[clock.phase as SprintPhase],
    calendarStatus: running ? clock.runningStatus : sprint.status,
    /** The 90-day plan the sprint follows (local, professional, ecommerce or saas). */
    businessType: businessTypeOf(sprint.templateId),
    plan: plan.label,
    autopilotMode: sprint.autopilotMode,
    /** auto: tasks open by the calendar. manual: a person starts each week (set-pacing). */
    pacing: sprint.pacing,
    /** auto: the plugin waits for the client, drafts the approval email and applies what they approve (set-signoff-mode). */
    clientSignoff: sprint.clientSignoff,
    /** Manual pacing: the plan runs by itself through this week (set-release-through); null = a person starts each week. */
    releaseThrough: sprint.releaseThrough,
    ownerUserId: sprint.ownerUserId,
    rootIssueId: sprint.rootIssueId,
    rootIssueIdentifier: sprint.rootIssueIdentifier,
    /** Only on a rehearsal sprint (a fixture site or the canary client): it has no issues and asks nobody for anything. */
    ...(isRehearsalSprint(sprint) ? { rehearsal: true } : {}),
    health: sprint.health,
    lastDailyOn: sprint.lastDailyOn,
    notes: sprint.notes,
    /** The extras a person switched on for this sprint (AI search, Google Analytics, page groups); all off until then. */
    switches: switchesOf(sprint),
    site: siteLinkView(sprint),
    /** The site-live gate's record (verdict, reason, checkedAt, liveAt, pausedByGate = held as Waiting for launch); null before the first check. */
    launch: launchOf(sprint),
    ...(overview ? { tasks: overview.numbers, next: overview.next, ...(overview.crawlHold ? { crawlHold: overview.crawlHold } : {}) } : {}),
  };
}

export async function listSprintsTool(env: Env, companyId: string, params: Params) {
  const info = await companyInfo(env, companyId);
  const status = str(params, "status");
  const sprints = await db.listSprints(env.ctx.db, companyId, { status, scope: scopeParam(params) });
  const overviews = await sprintOverviews(env.ctx.db, companyId, sprints, info.today, await resolveAgent(env, companyId));
  return { today: info.today, sprints: sprints.map((s) => sprintView(s, info.today, overviews.get(s.id))) };
}

export async function getSprintTool(env: Env, companyId: string, params: Params) {
  const ctx = await loadSprintContext(env, companyId, reqStr(params, "sprintId"));
  const overview = (await sprintOverviews(env.ctx.db, companyId, [ctx.sprint], ctx.info.today, await resolveAgent(env, companyId))).get(ctx.sprint.id);
  const on = switchesOf(ctx.sprint);
  const [integrations, keywords, health, snapshots] = await Promise.all([
    db.listIntegrations(env.ctx.db, companyId, ctx.sprint.id),
    db.listKeywords(env.ctx.db, companyId, ctx.sprint.id),
    db.latestPageHealth(env.ctx.db, ctx.sprint.id),
    db.listSnapshots(env.ctx.db, companyId, ctx.sprint.id),
  ]);
  return {
    ...sprintView(ctx.sprint, ctx.info.today, overview),
    cockpit: cockpitPath(ctx.info, ctx.sprint),
    integrations: integrations.filter((i) => i.provider !== "ga4" || on.ga4).map(integrationView),
    keywords: { tracked: keywords.length, top10: keywords.filter((k) => (k.currentPosition ?? 999) <= 10).length, priority: keywords.filter((k) => k.isPriority).map((k) => k.phrase) },
    pageHealth: health.map((h) => ({ url: h.url, strategy: h.strategy, performance: h.performance, seo: h.seo, lcpMs: h.lcpMs, cls: h.cls, inpMs: h.inpMs, source: h.source, pulledOn: h.pulledOn })),
    snapshots: snapshots.map((s) => ({ day: s.day, kind: s.kind, capturedOn: s.capturedOn, traffic: s.traffic, rankings: s.rankings, ...(on.geo ? { geo: s.geo } : {}), ...(on.ga4 ? { analytics: s.analytics } : {}) })),
    // AI-search readiness and how often sampled AI answers named the business (geo-audit, record-ai-mentions): only where a person switched AI search on.
    ...(on.geo ? { geo: await geoSummary(env, ctx.sprint).catch(() => null) } : {}),
    ...(on.growthScout ? { competitors: ctx.sprint.competitorUrls } : {}),
    outreachMaxAutoUsd: ctx.sprint.outreachMaxAutoUsd,
    scoreboard: ctx.sprint.scoreboard,
  };
}

export function integrationView(i: db.Integration) {
  return {
    provider: i.provider,
    status: i.status,
    propertyUrl: i.propertyUrl,
    lastPullAt: i.lastPullAt,
    lastError: i.lastError,
    connected:
      i.provider === "gsc"
        ? (Boolean(i.tokenSealed) || i.settings?.auth === "service_account") && i.status === "connected"
        : i.provider === "ga4"
          ? i.status === "connected" && Boolean(i.propertyUrl)
          : i.status === "enabled",
    auth: i.provider === "gsc" ? (i.settings?.auth === "service_account" ? "service_account" : i.tokenSealed ? "oauth" : null) : i.provider === "ga4" && i.status === "connected" ? "service_account" : null,
    stats: i.stats,
  };
}

export async function todayTool(env: Env, companyId: string, params: Params) {
  const info = await companyInfo(env, companyId);
  const sprintId = str(params, "sprintId");
  const scope = scopeParam(params);
  const sprints = sprintId
    ? [await requireSprint(env, companyId, sprintId)]
    // A rehearsal sprint is never in the every-sprint plan the agent's daily routine works from; asked for by id, it shows its note.
    : (await db.listSprints(env.ctx.db, companyId, { scope })).filter((s) => s.status !== "archived" && s.seededAt && !isRehearsalSprint(s));
  const out = [];
  for (const sprint of sprints) out.push(await sprintToday(env, info, sprint));
  return { today: info.today, timezone: info.timezone, sprints: out };
}

export async function sprintToday(env: Env, info: CompanyInfo, sprint: db.Sprint) {
  const clock = clockFor(sprint, info.today);
  // Tasks whose runs stop at the workspace check are stuck, not blocked on a person (engine/due.ts).
  const tasks = await withRunFailures(env.ctx.db, sprint.companyId, await db.listTasks(env.ctx.db, sprint.companyId, sprint.id, { status: OPEN_TASK_STATUSES }));
  const due = tasks.filter((t) => !t.held && (t.dueDay == null || t.dueDay <= clock.day));
  // A site-wide task split into page groups: the agent works the group issues, not the parent (service/chunks.ts).
  const groups = await groupViews(env, sprint.companyId, sprint.id).catch(() => new Map());
  const brief = (t: db.SprintTask) => ({
    taskId: t.id,
    title: t.title,
    week: t.week,
    owner: t.owner,
    status: t.status,
    issueId: t.issueId,
    issueIdentifier: t.issueIdentifier,
    autopilotEligible: t.autopilotEligible,
    ...(t.humanAsk ? { humanAsk: t.humanAsk } : {}),
    ...(t.blockerReason ? { blockerReason: t.blockerReason } : {}),
    ...(groups.has(t.id) ? { pageGroups: groups.get(t.id) } : {}),
  });
  const [integrations, proposals, doneRecently] = await Promise.all([
    db.listIntegrations(env.ctx.db, sprint.companyId, sprint.id),
    db.listOptimizations(env.ctx.db, sprint.companyId, sprint.id, { status: "proposed" }),
    db.listTasks(env.ctx.db, sprint.companyId, sprint.id, { status: ["done"] }),
  ]);
  const since = `${addDays(info.today, -1)}T00:00:00Z`;
  const notStarted = due.filter((t) => t.status === "not_started");
  const agentWork = notStarted.filter((t) => t.owner === "agent");
  // Person tasks listed on Needs you are not the agent's work in progress.
  const inProgress = due.filter((t) => t.status === "in_progress" && t.assigneeKind !== "needs_you" && !t.runsFailing);
  const blocked = due.filter((t) => t.status === "blocked" && !t.runsFailing);
  const runsFailing = isRunning(sprint.status) ? due.filter((t) => t.runsFailing) : [];
  const gsc = integrations.find((i) => i.provider === "gsc");
  const sa = await loadServiceAccount(info);
  const needsYou = await needsYouView(env, info, sprint).catch(() => null);
  const playbook = await playbookSummary(env, sprint).catch(() => ({ playbookId: null, version: null, pending: 0 }));
  // Pages marked live that Social has not been told about yet (they must answer 200 first).
  const announcements = await env.announcements.open(sprint.companyId, sprint.id).catch(() => [] as db.Announcement[]);
  const next: string[] = [];
  const rehearsal = isRehearsalSprint(sprint);
  if (rehearsal) next.push(REHEARSAL_NOTE);
  if (isGateHeld(sprint)) next.push(`${WAITING_FOR_LAUNCH}: ${launchOf(sprint)?.reason ?? "the site is not live yet"}. Nothing runs until the site is live; it is checked daily.`);
  else if (!isRunning(sprint.status)) next.push(`Sprint is ${sprint.status}; nothing runs until it is resumed.`);
  const crawlHold = await crawlHoldReason(env, sprint).catch(() => null);
  if (crawlHold) next.push(`${crawlHoldLine(crawlHold)}. Posts, pages and pitches wait; technical tasks keep opening, so fix the crawl block first. ${CRAWL_GATE_SELF_CLEARS}`);
  if (sprint.clientSignoff === "auto") {
    next.push("Client sign-off is automatic: for any page a client must approve, make previews with create-preview (one per page) and end your turn. The plugin parks the task, drafts the approval email and wakes you when the client has answered; never use Needs you or block-task for it. Carry on with the next due task meanwhile.");
  }
  if (sprint.pacing === "manual") {
    const waiting = tasks.filter((t) => t.held).length;
    next.push(`Manual pacing: a person starts each plan week, nothing opens by the calendar${waiting > 0 ? ` (${plural(waiting, "task")} wait for their week to be started)` : ""}. Never pull a week forward yourself; work what is open and keep the data and proposals moving.`);
  }
  if (!gsc || gsc.status !== "connected" || !gsc.propertyUrl) {
    if (sa.key) {
      next.push(
        sprint.clientRef
          ? "Search Console: run gsc-check-access. Without access the client email is on Needs you; the plugin re-checks every morning."
          : "Search Console: verify it yourself with the service account (gsc-verification-token → tag through the repo → gsc-verify-site).",
      );
    } else {
      next.push("Search Console: waiting for the service account key (on the Needs you issue). Work the other tasks meanwhile; rankings start once it is set.");
    }
  }
  const wpSite = await sprintWordPressSite(env, sprint);
  if (sprint.siteAccess === "wordpress") {
    next.push(
      !wpSite
        ? "The linked WordPress site is no longer in the CRM: ask a person to pick it again (needs-you-add key site_project); work the other tasks."
        : wpSite.connector_status === "connected"
          ? `WordPress (${wordPressSiteView(wpSite).summary}): make SEO changes with the partnersinbiz.crm:wp-* tools and siteId "${wpSite.id}" (get-site-link, references/wordpress.md).`
          : `WordPress: the PiB Connector on ${wpSite.url} is not connected. Site changes wait for it (needs-you-add key wp_connector, then block-task); work the other tasks.`,
    );
  }
  if (sprint.siteAccess === "unlinked") {
    const waiting = notStarted.filter((t) => t.owner === "agent" && !t.issueId && isCodeTask(t)).length;
    if (waiting > 0) next.push(`${plural(waiting, "code task")} ${waiting === 1 ? "waits" : "wait"} for the site repo link (on Needs you). If you know the repo's project, link it with link-site.`);
  }
  if (runsFailing.length > 0) {
    next.push(
      `${plural(runsFailing.length, "task issue")} (${runsFailing.slice(0, 3).map((t) => t.issueIdentifier ?? t.title).join(", ")}) can't start: ${RUNS_TROUBLE}. Nothing you do there runs until a person fixes the project's Codebase; the Cockpit's System health shows it to them. Do not retry them; work the other tasks.`,
    );
  }
  if (inProgress.length > 0) next.push(`Finish the ${plural(inProgress.length, "task")} in progress first.`);
  if (agentWork.length > 0) next.push(`Work the ${plural(agentWork.length, "due agent task")}, oldest week first; complete each with complete-task and evidence.`);
  for (const view of groups.values()) {
    const task = tasks.find((t) => t.id === view.taskId);
    if (task && view.openIssue) next.push(`"${task.title}" is split into ${view.total} page groups (${view.done} done): work the open group issue ${view.openIssue.identifier ?? view.openIssue.issueId}, not the task's own issue; the task is completed after the last group.`);
  }
  if (blocked.length > 0) next.push(`${plural(blocked.length, "task")} ${blocked.length === 1 ? "is" : "are"} blocked; what they need is on Needs you — do not redo them.`);
  if (needsYou && needsYou.open.length > 0) next.push(`${plural(needsYou.open.length, "item")} ${needsYou.open.length === 1 ? "waits" : "wait"} on a person in Needs you${needsYou.issueIdentifier ? ` (${needsYou.issueIdentifier})` : ""}: ${needsYou.open.map((i) => i.title).slice(0, 4).join("; ")}.`);
  if (proposals.length > 0) next.push(`${plural(proposals.length, "optimization proposal")} ${proposals.length === 1 ? "waits" : "wait"} for approval.`);
  // AI search and Google Analytics are lines in the next steps only where a person switched them on for this sprint.
  const on = switchesOf(sprint);
  const geo = on.geo ? await geoSummary(env, sprint).catch(() => null) : null;
  if (geo && (geo.score != null || geo.mentions)) next.push(`${geoLine(geo)}. geo-audit refreshes it; record-ai-mentions adds sampled AI answers.`);
  const ga4 = on.ga4 ? integrations.find((i) => i.provider === "ga4") : undefined;
  if (on.ga4 && ga4?.status === "connected") {
    const line = await ga4Line(env, sprint);
    if (line) next.push(line);
  } else if (on.ga4 && sa.key && gsc?.status === "connected") {
    next.push("Google Analytics is not connected: connect-ga4 finds the property by the site's address; the one-time grant it may need is on Needs you (optional).");
  }
  for (const a of announcements.filter((row) => row.status === "stuck").slice(0, 3)) next.push(announcementLine(a));
  if (playbook.pending > 0) {
    next.push(
      sprint.autopilotMode === "full"
        ? `${plural(playbook.pending, "playbook change")} pending: keep or discard each with decide-playbook-change (full autopilot).`
        : `${plural(playbook.pending, "playbook change")} ${playbook.pending === 1 ? "waits" : "wait"} for a person (Needs you / SEO → Playbook); follow the current version meanwhile.`,
    );
  }
  if (next.length === 0) {
    next.push(
      sprint.autopilotMode === "full"
        ? "Nothing is due. Check keyword positions (list-keywords) and post a short digest. The plan is ahead of its dates: you may pull the next week forward with start-tasks-now (week)."
        : "Nothing is due. Check keyword positions (list-keywords) and post a short digest. Pulling the plan forward is the owner's call (Start now on the SEO plan).",
    );
  }
  return {
    sprintId: sprint.id,
    site: sprint.siteName,
    siteUrl: sprint.siteUrl,
    client: scopeParamValue(sprintScope(sprint)),
    clientName: sprint.clientName,
    status: sprint.status,
    day: clock.day,
    week: clock.week,
    phase: clock.phase,
    phaseName: PHASE_NAMES[clock.phase as SprintPhase],
    businessType: businessTypeOf(sprint.templateId),
    plan: planOf(sprint.templateId).label,
    autopilotMode: sprint.autopilotMode,
    rootIssueId: sprint.rootIssueId,
    rootIssueIdentifier: sprint.rootIssueIdentifier,
    ...(rehearsal ? { rehearsal: true } : {}),
    due: notStarted.map(brief),
    inProgress: inProgress.map(brief),
    blocked: blocked.map(brief),
    doneToday: doneRecently.filter((t) => (t.completedAt ?? "") >= since).map((t) => t.title),
    upcoming: tasks.filter((t) => t.dueDay != null && t.dueDay > clock.day).slice(0, 5).map(brief),
    proposals: proposals.map((p) => ({ optimizationId: p.id, hypothesis: p.hypothesis, signal: p.signalType, severity: p.severity })),
    integrations: integrations.filter((i) => i.provider !== "ga4" || on.ga4).map(integrationView),
    // What a person switched on for this sprint; work only the extras that are on.
    switches: on,
    siteRepo: siteLinkView(sprint, wpSite),
    serviceAccountEmail: sa.key?.clientEmail ?? null,
    playbook: { version: playbook.version, pending: playbook.pending, read: "Call get-playbook with this sprintId before working its tasks and follow it." },
    needsYou: needsYou ? { issueId: needsYou.issueId, issueIdentifier: needsYou.issueIdentifier, open: needsYou.open.map((i) => ({ key: i.key, title: i.title, kind: i.kind })) } : null,
    health: sprint.health,
    next,
  };
}

/**
 * Pacing: a person chooses whether the plan's tasks open by the calendar (auto) or only when they press Start on a week
 * (manual). Manual keeps everything else running: data pulls, snapshots, measurements, the weekly proposals, tasks from
 * approved proposals and work already open. Switching to manual lets the weeks that already have an open issue finish.
 */
export async function setPacing(env: Env, companyId: string, actor: Actor, params: Params) {
  if (actor.kind !== "user" || !actor.userId?.trim()) throw new SeoError("Only a signed-in person can change how a sprint is paced.");
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  const pacing = oneOf(params, "pacing", PACINGS);
  if (!pacing) throw new SeoError('Send pacing: "auto" (tasks open by the calendar) or "manual" (a person starts each week).');
  if (pacing === sprint.pacing) return { sprintId: sprint.id, pacing, unchanged: true };
  let released = 0;
  if (pacing === "manual") {
    // A week that already has an issue open keeps going; every other week waits for its Start.
    released = await db.releaseOpenWeeks(env.ctx.db, companyId, sprint.id);
  }
  await db.updateSprint(env.ctx.db, companyId, sprint.id, { pacing });
  if (sprint.rootIssueId) {
    await commentOn(
      env,
      companyId,
      sprint.rootIssueId,
      pacing === "manual"
        ? `Pacing set to manual by ${actorLabel(actor)}: no plan task opens until a person starts its week.${released > 0 ? ` The ${plural(released, "task")} in weeks already under way carry on.` : ""}`
        : `Pacing set to automatic by ${actorLabel(actor)}: plan tasks open by the calendar again.`,
    );
  }
  return { sprintId: sprint.id, pacing, previous: sprint.pacing, released };
}


/** The actor the plugin uses when it starts a week for "run through week N" (it is the person's standing instruction, not an agent). */
const RELEASE_ACTOR: Actor = { kind: "system" };

/**
 * Starts the next week of every manual sprint that has a "run through week N" ceiling, when nothing of an earlier week is in the
 * agent's hands (engine/pacing.ts). One week per sprint per run. Runs from the 5-minute job. Returns how many weeks it started.
 */
export async function advanceReleasedWeeks(env: Env, only?: { companyId: string; sprintId: string }): Promise<number> {
  const rows = only
    ? [{ id: only.sprintId, company_id: only.companyId }]
    : await env.ctx.db.query(`SELECT id, company_id FROM ${db.t("sprints")} WHERE status = 'active' AND pacing = 'manual' AND release_through IS NOT NULL`);
  let started = 0;
  for (const row of rows) {
    const companyId = String(row.company_id);
    try {
      const sprint = await db.getSprint(env.ctx.db, companyId, String(row.id));
      if (!sprint || sprint.status !== "active" || sprint.pacing !== "manual" || sprint.releaseThrough == null || isRehearsalSprint(sprint) || !sprint.rootIssueId) continue;
      const tasks = await db.listTasks(env.ctx.db, companyId, sprint.id, { status: OPEN_TASK_STATUSES });
      const week = nextWeekToRelease(tasks, sprint.releaseThrough);
      if (week == null) continue;
      await startTasksNow(env, companyId, RELEASE_ACTOR, { sprintId: sprint.id, week });
      if (sprint.rootIssueId) await commentOn(env, companyId, sprint.rootIssueId, `Week ${week} started (run through week ${sprint.releaseThrough}): nothing of an earlier week is waiting for the SEO agent.`, { dedupeKey: `release:${sprint.id}:${week}` });
      started += 1;
    } catch (error) {
      env.ctx.logger.info("SEO run-through week not started", { sprintId: String(row.id), error: errorMessage(error) });
    }
  }
  return started;
}

/** A person says: run the plan through week N by itself (or stop: a person starts each week). Switches the sprint to manual pacing first. */
export async function setReleaseThrough(env: Env, companyId: string, actor: Actor, params: Params) {
  if (actor.kind !== "user" || !actor.userId?.trim()) throw new SeoError("Only a signed-in person can choose how far the plan runs by itself.");
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  const week = num(params, "week", { integer: true, min: 0, max: 200 }) ?? null;
  if (week !== null && sprint.pacing !== "manual") await setPacing(env, companyId, actor, { sprintId: sprint.id, pacing: "manual" });
  await db.updateSprint(env.ctx.db, companyId, sprint.id, { release_through: week });
  if (sprint.rootIssueId) {
    await commentOn(env, companyId, sprint.rootIssueId, week === null ? `Run-through stopped by ${actorLabel(actor)}: a person starts each week.` : `The plan runs by itself through week ${week} (set by ${actorLabel(actor)}): each week starts when nothing of an earlier week is waiting for the SEO agent. Work waiting on a person or the client does not hold it back.`);
  }
  const started = week !== null && sprint.status === "active" ? await advanceReleasedWeeks(env, { companyId, sprintId: sprint.id }) : 0;
  return { sprintId: sprint.id, releaseThrough: week, weekStarted: started > 0 };
}

export async function setAutopilot(env: Env, companyId: string, actor: Actor, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  const mode = oneOf(params, "mode", AUTOPILOT_MODES);
  if (!mode) throw new SeoError("mode is required (off, safe or full)");
  const rank: Record<AutopilotMode, number> = { off: 0, safe: 1, full: 2 };
  if (actor.kind === "agent" && rank[mode] > rank[sprint.autopilotMode]) {
    throw new SeoError("An agent can lower autopilot but not raise it. Ask a person to change it on the SEO page.");
  }
  await db.updateSprint(env.ctx.db, companyId, sprint.id, { autopilot_mode: mode });
  if (sprint.rootIssueId && mode !== sprint.autopilotMode) {
    await commentOn(env, companyId, sprint.rootIssueId, `Autopilot changed from ${sprint.autopilotMode} to ${mode} by ${actorLabel(actor)}. New task issues follow the new mode; open issues keep their assignee.`);
  }
  return { sprintId: sprint.id, autopilotMode: mode, previous: sprint.autopilotMode };
}

export async function setSprintStatus(env: Env, companyId: string, actor: Actor, params: Params, target: "paused" | "resume" | "archived") {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  // A paused sprint's rows a person parked by hand are flagged by issue identifier, so a later resume hands them back. Nothing else
  // changes: the sprint stays paused, nothing is parked or restored, no comment is posted.
  const parkIssues = target === "paused" ? strList(params, "parkIssues", { itemMax: 40 }) : [];
  // dryRun only previews parkIssues: alone it must never fall through to a real pause (Vera, PAR-15785).
  if (bool(params, "dryRun") === true && parkIssues.length === 0) throw new SeoError("dryRun works only with parkIssues: nothing was changed.");
  if (parkIssues.length > 0) {
    if (sprint.status !== "paused") throw new SeoError("parkIssues is for a sprint that is already paused: pause it first.");
    if (parkIssues.length > PARK_ISSUES_MAX) throw new SeoError(`parkIssues takes at most ${PARK_ISSUES_MAX} issue identifiers`);
    const result = await flagHandParkedTasks(env, sprint, parkIssues, bool(params, "dryRun") === true);
    return { sprintId: sprint.id, status: sprint.status, ...result };
  }
  const reason = str(params, "reason", { max: 1000 }) ?? null;
  const info = await companyInfo(env, companyId);
  let status: SprintStatus;
  if (target === "resume") {
    if (isRunning(sprint.status)) return { sprintId: sprint.id, status: sprint.status, unchanged: true };
    if (sprint.clientRef && !isRehearsalSprint(sprint)) {
      const ref = { kind: sprint.clientKind === "contact" ? ("contact" as const) : ("company" as const), id: sprint.clientRef };
      const enabled = await hasCrmClientService(env.ctx, NAMESPACE, companyId, ref, "seo");
      if (!enabled) throw new SeoError(clientServiceRefusal(sprint.clientName, ref, "seo", "SEO"));
    }
    // The site-live gate first (PAR-15787): a site that is still not live keeps the sprint paused, now as Waiting for launch (it
    // starts by itself the day the site is live); a held sprint whose site is live starts with this check.
    if (!isRehearsalSprint(sprint)) {
      const gate = await checkLaunch(env, info, sprint, { resuming: true }).catch((error: unknown) => {
        env.ctx.logger.info("SEO site-live check on resume failed; resuming", { sprintId: sprint.id, error: errorMessage(error) });
        return null;
      });
      if (gate?.held) {
        return {
          sprintId: sprint.id,
          status: "paused" as const,
          previous: sprint.status,
          waitingForLaunch: { reason: gate.reason ?? "the site is not live yet" },
          next: `Not resumed: ${WAITING_FOR_LAUNCH.toLowerCase()} (${gate.reason ?? "the site is not live yet"}). The sprint is checked daily and starts by itself the day the site is live. If it is live, a person uses The site is live on the SEO page (mark-site-live).`,
        };
      }
      if (gate?.released) {
        return { sprintId: sprint.id, status: gate.status ?? "active", previous: sprint.status, siteLive: true, ...(gate.tasksRestored ? { tasksRestored: gate.tasksRestored } : {}), ...(gate.issuesOpened ? { issuesOpened: gate.issuesOpened } : {}) };
      }
    }
    status = nextSprintStatus("active", clockFor(sprint, info.today));
  } else {
    status = target;
  }
  await db.updateSprint(env.ctx.db, companyId, sprint.id, { status, paused_reason: target === "resume" ? null : reason });
  // A person's pause, archive or resume takes the pause over from the gate: it is no longer lifted by the site going live.
  if (launchOf(sprint)?.pausedByGate) await db.mergeLaunchFields(env.ctx.db, companyId, sprint.id, { pausedByGate: false });
  // Archiving a rehearsal sprint also closes any issue it still has (from before issues were refused for it): nobody has to clean up after a rehearsal.
  const rehearsal = isRehearsalSprint(sprint);
  if (rehearsal && target === "archived") {
    const closed = await cancelRehearsalIssues(env, sprint);
    return { sprintId: sprint.id, status, previous: sprint.status, rehearsal: true, issuesCancelled: closed.cancelled };
  }
  // Pause takes every agent task issue away from the agent (unassigned, backlog); resume hands the flagged ones back, as many as
  // the sprint has room for, and the daily run restores the rest (PAR-14132, PAR-15785). Archive parks nothing new.
  let parked = 0;
  let restored: { restored: number; remaining: number } | null = null;
  if (!rehearsal && target === "paused") parked = await parkSprintTasks(env, sprint, "pause");
  if (!rehearsal && target === "resume") restored = await restoreParkedTasks(env, { ...sprint, status }, { actor });
  if (sprint.rootIssueId) {
    const parkedNote = parked ? ` ${parked} task issue${parked === 1 ? "" : "s"} parked (unassigned, backlog).` : "";
    const restoredNote = restored?.restored ? ` ${restored.restored} parked task issue${restored.restored === 1 ? "" : "s"} handed back${restored.remaining ? `; ${restored.remaining} more follow with the daily run` : ""}.` : "";
    await commentOn(env, companyId, sprint.rootIssueId, `Sprint ${target === "resume" ? `resumed (${status})` : status} by ${actorLabel(actor)}${reason ? `: ${reason}` : ""}.${parkedNote}${restoredNote}`);
  }
  return {
    sprintId: sprint.id,
    status,
    previous: sprint.status,
    ...(parked ? { tasksParked: parked } : {}),
    ...(restored?.restored ? { tasksRestored: restored.restored } : {}),
    ...(restored?.remaining ? { tasksStillParked: restored.remaining } : {}),
    ...(rehearsal ? { rehearsal: true } : {}),
  };
}

export async function updateSprintTool(env: Env, companyId: string, actor: Actor, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  assertWritable(sprint);
  const patch: Record<string, unknown> = {};
  const siteName = str(params, "siteName", { max: 200 });
  if (siteName) patch.site_name = siteName;
  if (params.notes !== undefined) patch.notes = str(params, "notes", { max: 4000 }) ?? null;
  const startDate = isoDateParam(params, "startDate");
  if (startDate) {
    if (actor.kind !== "user") throw new SeoError("Only a person can move the start date");
    patch.start_date = startDate;
  }
  const owner = str(params, "ownerUserId", { max: 200 });
  if (owner) {
    if (actor.kind !== "user") throw new SeoError("Only a person can change the sprint owner");
    patch.owner_user_id = owner === "me" ? actor.userId : owner === "none" ? null : owner;
  }
  // Moving a sprint between Partners in Biz's own sites and a client (or between clients).
  const scope = scopeParam(params);
  const from = sprintScope(sprint);
  let moved: { client: string | null; clientName: string | null } | null = null;
  if (scope !== undefined && !sameClient(scope, from)) {
    if (actor.kind !== "user") throw new SeoError("Only a person can move a sprint to another client or back to Partners in Biz's own sites.");
    const client = scope ? await requireClient(env, companyId, scope) : null;
    patch.client_kind = client?.kind ?? null;
    patch.client_ref = client?.id ?? null;
    patch.client_name = client?.name ?? null;
    moved = { client: scopeParamValue(scope), clientName: client?.name ?? null };
  }
  if (Object.keys(patch).length === 0) throw new SeoError("Nothing to update");
  await db.updateSprint(env.ctx.db, companyId, sprint.id, patch);
  if (moved && sprint.rootIssueId) {
    const fresh = await requireSprint(env, companyId, sprint.id);
    await patchIssue(env, companyId, sprint.rootIssueId, { title: rootIssueTitle(fresh) });
    const before = sprint.clientName ?? (from ? scopeParamValue(from) : "Partners in Biz's own sites");
    await commentOn(env, companyId, sprint.rootIssueId, `Sprint moved from ${before} to ${moved.clientName ?? "Partners in Biz's own sites"} by ${actorLabel(actor)}. Open sub-issues keep their titles.`);
  }
  return { sprintId: sprint.id, updated: Object.keys(patch), ...(moved ? { client: moved.client, clientName: moved.clientName } : {}) };
}

/** A digest is a short daily note on the sprint issue; long ones made its thread too big to hand an agent. */
export const DIGEST_MAX = 1000;
/** The digest comment: its summary, the day header and the waiting list. */
const DIGEST_COMMENT_MAX = 3_000;

export async function postDigest(env: Env, companyId: string, actor: Actor, params: Params) {
  const sprint = await requireSprint(env, companyId, reqStr(params, "sprintId"));
  if (!sprint.rootIssueId) throw new SeoError("This sprint has no root issue yet");
  const summary = reqStr(params, "summary", { max: 6000 });
  if (summary.length > DIGEST_MAX) {
    throw new SeoError(`Keep the digest under ${DIGEST_MAX} characters: what moved (real numbers) and what waits on whom. The full report belongs on the task's own issue.`);
  }
  const info = await companyInfo(env, companyId);
  const today = await sprintToday(env, info, sprint);
  const mark = { scopeKind: "company" as const, scopeId: companyId, namespace: "seo-digest", stateKey: `${sprint.id}:${info.today}` };
  if (await env.ctx.state.get(mark).catch(() => null)) {
    return { sprintId: sprint.id, rootIssueId: sprint.rootIssueId, posted: false, reason: "Today's digest is already posted. Put task details on the task's own issue." };
  }
  const body = digestComment({
    summary,
    day: today.day,
    week: today.week,
    phase: today.phase,
    doneToday: today.doneToday,
    blocked: today.blocked.map((b) => ({ title: b.title, humanAsk: b.humanAsk ?? null })),
    dueOpen: today.due.length + today.inProgress.length,
  });
  const ok = await commentOn(env, companyId, sprint.rootIssueId, body, { max: DIGEST_COMMENT_MAX, pointer: "task details are on each task's own issue, and the Needs you issue lists what waits on a person" });
  if (!ok) throw new SeoError("The digest comment could not be posted");
  await env.ctx.state.set(mark, new Date().toISOString()).catch(() => undefined);
  return { sprintId: sprint.id, rootIssueId: sprint.rootIssueId, posted: true, by: actorLabel(actor) };
}

/**
 * Scheduled work. Jobs have no invocation scope: every host call names the
 * company explicitly, company ids come from our own sprint rows, and a company
 * whose SEO settings are not saved is skipped (the host would refuse anyway).
 *
 * seo-daily (hourly at :05): links a pending SEO agent hire (backstop for
 * missed agent events), then once per sprint per local day after the
 * configured hour — clock/status, root issue, GSC/PageSpeed/Bing pulls,
 * scheduled audit snapshots, due-task sub-issues, measurements, issue heal,
 * today's plan; also repairs the routines' stored issue template and moves task threads that grew too long.
 * seo-weekly (Mondays 05:00 UTC = 07:00 SAST): detectors + proposals + one
 * approval issue per sprint.
 *
 * A rehearsal sprint (engine/rehearsal.ts: a fixture site on .invalid, or the canary client) only has its clock and status kept
 * by the daily run; the weekly run skips it. Neither opens an issue, asks a person for anything or calls out to Google or the site.
 */
import { comparableUrl } from "../checks/parse.js";
import * as db from "../db.js";
import { isRehearsalSprint, REHEARSAL_NOTE } from "../engine/rehearsal.js";
import { gateApplies } from "../engine/crawl-gate.js";
import { dailyStaggerHours, isRunning, issueRoom, nextSprintStatus, type AgentAvailability } from "../engine/sprint.js";
import { daysBetween } from "../engine/time.js";
import { fetchBingLinkCounts, fetchBingPageStats, fetchBingQueryStats } from "../integrations/bing.js";
import { runPagespeed } from "../integrations/pagespeed.js";
import { actionableCompanyIds, configSaved } from "@partnersinbiz/pib-plugin-kit";
import { ensureProject, linkPendingHire, resolveAgent } from "./agent.js";
import { ga4Daily } from "./analytics.js";
import { healChunks } from "./chunks.js";
import { ensureMonthlyGeoTask, ensureWeeklyGeoTask, scheduledGeo } from "./geo.js";
import { addGeoTasks, withCurrentSwitches } from "./switches.js";
import { runCitationsCheck, runCrawlGateProbe, savePageHealth } from "./checks.js";
import { runMonthlyGbp } from "./gbp.js";
import { companyInfo, errorMessage, type CompanyInfo, type Env } from "./common.js";
import { clockFor } from "./context.js";
import { gscCheckAccess, gscPull, GscUnavailable, settingsPath } from "./gsc.js";
import { loadServiceAccount } from "./google-access.js";
import { indexingFollowUp } from "./indexing.js";
import { addNeedsYou, recheckNeedsYou } from "./needs-you.js";
import { activateShippedRoutines, healRoutineTemplates } from "./routines.js";
import { upgradeSprintPlan } from "./upgrade.js";
import { bingKeyItem, serviceAccountItem } from "../engine/items.js";
import { isCodeTask } from "../engine/site-change.js";
import { autoLinkClientProject, healWorkBranch } from "./site.js";
import { detectSignals, measureDue } from "./optimize.js";
import { ensureRootIssue, sprintToday } from "./sprints.js";
import { publishSetupStatuses, seoCompanies, seoOn } from "./setup-status.js";
import { publishCockpitSnapshots } from "../cockpit.js";
import { scheduledSnapshots } from "./snapshots.js";
import { healTasks, materialiseDueTasks, relocateCodeTasks, restoreParkedTasks } from "./tasks.js";
import { checkLaunch, checkWaitingLaunches, launchOf, WAITING_FOR_LAUNCH } from "./launch.js";
import { guardTaskThreads } from "./thread.js";
import { sprintWordPressSite, wpConnectorItemFor } from "./wordpress.js";

const JOB_BUDGET_MS = 200_000;

function groupByCompany(sprints: db.Sprint[]): Map<string, db.Sprint[]> {
  const out = new Map<string, db.Sprint[]>();
  for (const sprint of sprints) {
    const list = out.get(sprint.companyId) ?? [];
    list.push(sprint);
    out.set(sprint.companyId, list);
  }
  return out;
}

async function companyReady(env: Env, companyId: string): Promise<CompanyInfo | null> {
  if (!(await seoOn(env, companyId))) {
    env.ctx.logger.info("SEO is switched off for company; skipping scheduled work", { companyId });
    return null;
  }
  try {
    const info = await companyInfo(env, companyId);
    if (!info.loaded.config.saved) {
      env.ctx.logger.info("SEO settings not saved for company; skipping scheduled work", { companyId });
      return null;
    }
    return info;
  } catch (error) {
    env.ctx.logger.info("SEO company skipped (config unavailable)", { companyId, error: errorMessage(error) });
    return null;
  }
}

/** Home page plus up to 3 target pages, rotated by day so every page gets checked. */
export function pagespeedUrls(siteUrl: string, candidates: string[], day: number, max = 3): string[] {
  const home = comparableUrl(siteUrl) ?? siteUrl;
  const unique = [...new Set(candidates.map((u) => comparableUrl(u)).filter((u): u is string => !!u && u !== home))].sort();
  const picks: string[] = [];
  if (unique.length > 0) {
    const start = ((day % unique.length) + unique.length) % unique.length;
    for (let i = 0; i < Math.min(max, unique.length); i += 1) picks.push(unique[(start + i) % unique.length]!);
  }
  return [home, ...picks];
}

async function dailyPagespeed(env: Env, info: CompanyInfo, sprint: db.Sprint, day: number): Promise<string | null> {
  const integration = await db.getIntegration(env.ctx.db, sprint.companyId, sprint.id, "pagespeed");
  if (!integration || integration.status !== "enabled") return null;
  const [keywords, content, pages] = await Promise.all([
    db.listKeywords(env.ctx.db, sprint.companyId, sprint.id),
    db.listContent(env.ctx.db, sprint.companyId, sprint.id, { status: "live" }),
    db.listPages(env.ctx.db, sprint.companyId, sprint.id),
  ]);
  const urls = pagespeedUrls(
    sprint.siteUrl,
    [...keywords.map((k) => k.targetUrl), ...content.map((c) => c.targetUrl), ...pages.map((p) => p.url)].filter((u): u is string => !!u),
    day,
  );
  let apiKey: string | undefined;
  try {
    apiKey = await info.loaded.secrets.get("pagespeedApiKey");
  } catch {
    apiKey = undefined;
  }
  const results = await Promise.allSettled(urls.map((url) => runPagespeed(env.fetch, { url, strategy: "mobile", apiKey })));
  const errors: string[] = [];
  for (const result of results) {
    if (result.status === "fulfilled") await savePageHealth(env, sprint, result.value, info.today);
    else errors.push(errorMessage(result.reason));
  }
  await db.updateIntegration(env.ctx.db, sprint.companyId, integration.id, {
    last_pull_at: new Date().toISOString(),
    last_error: errors.length > 0 ? errors.join("; ").slice(0, 500) : null,
    stats: { urls, ok: results.filter((r) => r.status === "fulfilled").length, pulledOn: info.today },
  });
  return errors.length > 0 ? `PageSpeed: ${errors[0]}` : null;
}

async function dailyBing(env: Env, info: CompanyInfo, sprint: db.Sprint): Promise<string | null> {
  const integration = await db.getIntegration(env.ctx.db, sprint.companyId, sprint.id, "bing");
  if (!integration || integration.status !== "enabled") return null;
  const apiKey = await info.loaded.secrets.get("bingApiKey").catch(() => undefined);
  if (!apiKey) {
    await db.updateIntegration(env.ctx.db, sprint.companyId, integration.id, { last_error: "Bing API key is not set in the SEO settings" });
    return "Bing: API key missing";
  }
  try {
    const siteUrl = integration.propertyUrl ?? sprint.siteUrl;
    const [linksRes, queriesRes, pagesRes] = await Promise.allSettled([
      fetchBingLinkCounts(env.fetch, { apiKey, siteUrl }),
      fetchBingQueryStats(env.fetch, { apiKey, siteUrl }),
      fetchBingPageStats(env.fetch, { apiKey, siteUrl }),
    ]);
    if (linksRes.status === "rejected" && queriesRes.status === "rejected" && pagesRes.status === "rejected") {
      throw linksRes.reason;
    }
    const counts = linksRes.status === "fulfilled" ? linksRes.value : null;
    const queries = queriesRes.status === "fulfilled" ? queriesRes.value : [];
    const pages = pagesRes.status === "fulfilled" ? pagesRes.value : [];
    const bingImpressions = queries.reduce((s, q) => s + q.impressions, 0);
    const bingClicks = queries.reduce((s, q) => s + q.clicks, 0);
    await db.updateIntegration(env.ctx.db, sprint.companyId, integration.id, {
      last_pull_at: new Date().toISOString(),
      last_error: null,
      stats: {
        ...(counts ? { totalInboundLinks: counts.totalInboundLinks, topPages: counts.pages.slice(0, 10), totalPages: counts.totalPages } : {}),
        bingImpressions,
        bingClicks,
        topQueries: queries.slice(0, 30),
        topOrganicPages: pages.slice(0, 20),
        pulledOn: info.today,
      },
    });
    return null;
  } catch (error) {
    await db.updateIntegration(env.ctx.db, sprint.companyId, integration.id, { last_error: errorMessage(error).slice(0, 500) });
    return `Bing: ${errorMessage(error)}`;
  }
}

/**
 * One-time grants the sprint needs now, raised before anyone has to notice:
 * the service account key (Search Console not set up) and the Bing key (Bing
 * task open). Client sprints with a service account get the access email.
 */
async function raiseGrants(env: Env, info: CompanyInfo, sprint: db.Sprint): Promise<void> {
  const gsc = await db.getIntegration(env.ctx.db, sprint.companyId, sprint.id, "gsc");
  const gscReady = Boolean(gsc?.propertyUrl) && gsc?.status === "connected";
  const sa = await loadServiceAccount(info);
  const open = await db.listTasks(env.ctx.db, sprint.companyId, sprint.id, { status: ["not_started", "in_progress", "blocked"] });
  const idsOf = (type: string) => open.filter((t) => t.taskType === type).map((t) => t.id);
  const settings = await settingsPath(env, info);
  if (!gscReady && !sa.key) {
    await addNeedsYou(env, info, sprint, serviceAccountItem({ prefix: info.prefix, settingsPath: settings }, idsOf("gsc-verify")));
  } else if (!gscReady && sa.key && (sprint.clientRef || sprint.siteAccess === "none")) {
    await gscCheckAccess(env, sprint.companyId, { sprintId: sprint.id }).catch(() => undefined);
  }
  if (sprint.siteAccess === "wordpress") {
    // WordPress mode needs the PiB Connector paired once; the daily re-check closes the item when the CRM sees it.
    const site = await sprintWordPressSite(env, sprint);
    if (site && site.connector_status !== "connected") {
      const waiting = open.filter((t) => t.owner === "agent" && t.status === "blocked" && isCodeTask(t)).map((t) => t.id);
      await addNeedsYou(env, info, sprint, wpConnectorItemFor(info, sprint, site, waiting));
    }
  }
  const bingTasks = idsOf("bing-verify");
  if (bingTasks.length > 0 && !(await info.loaded.secrets.get("bingApiKey").catch(() => undefined))) {
    await addNeedsYou(env, info, sprint, bingKeyItem({ prefix: info.prefix, settingsPath: settings }, bingTasks));
  }
}

export interface DailySprintResult {
  sprintId: string;
  status: string;
  day: number;
  issuesOpened: number;
  /** An AI-search audit was recorded today (the baseline, the 4-weekly refresh, or the firewall re-check). */
  geoAudited?: boolean;
  planUpgraded: boolean;
  needsYouResolved: number;
  snapshotDay: number | null;
  measured: number;
  healed: number;
  warnings: string[];
}

export async function runDailyForSprint(
  env: Env,
  info: CompanyInfo,
  input: db.Sprint,
  deps: { agent: AgentAvailability; projectId: string | null },
): Promise<DailySprintResult> {
  const rehearsal = isRehearsalSprint(input);
  // A rehearsal sprint is not linked to a client project or a work branch: it has no issues to put there.
  let sprint = rehearsal ? input : await healWorkBranch(env, await autoLinkClientProject(env, input));
  const warnings: string[] = [];
  const clock = clockFor(sprint, info.today);
  const status = nextSprintStatus(sprint.status, clock);
  await db.updateSprint(env.ctx.db, sprint.companyId, sprint.id, {
    status,
    current_day: clock.day,
    current_week: clock.week,
    current_phase: clock.phase,
    ...(deps.projectId && !sprint.projectId ? { project_id: deps.projectId } : {}),
  });
  sprint = { ...sprint, status, projectId: sprint.projectId ?? deps.projectId };

  if (rehearsal) {
    // Nothing else runs for it: no root issue, task issues, Needs you line, Google or site call, proposal or wake. Its clock moved above.
    await db.updateSprint(env.ctx.db, sprint.companyId, sprint.id, {
      today: { asOf: new Date().toISOString(), day: clock.day, week: clock.week, phase: clock.phase, due: 0, inProgress: 0, blocked: 0, proposals: 0, next: [REHEARSAL_NOTE], warnings: [] },
      last_daily_on: info.today,
    });
    return { sprintId: sprint.id, status, day: clock.day, issuesOpened: 0, planUpgraded: false, needsYouResolved: 0, snapshotDay: null, measured: 0, healed: 0, warnings };
  }

  try {
    sprint = await ensureRootIssue(env, info, sprint, sprint.projectId);
  } catch (error) {
    warnings.push(`Root issue: ${errorMessage(error)}`);
  }

  // The site-live gate, until the site is first seen live (PAR-15787): under enforce a site that is not live holds the sprint as
  // Waiting for launch before anything else runs (no Google, PageSpeed or Bing call, no task issue).
  if (!launchOf(sprint)?.liveAt) {
    try {
      const gate = await checkLaunch(env, info, sprint);
      if (gate.warning) warnings.push(gate.warning);
      if (gate.held) {
        await db.updateSprint(env.ctx.db, sprint.companyId, sprint.id, {
          today: { asOf: new Date().toISOString(), day: clock.day, week: clock.week, phase: clock.phase, due: 0, inProgress: 0, blocked: 0, proposals: 0, next: [`${WAITING_FOR_LAUNCH}: ${gate.reason}. Nothing runs until the site is live; it is checked daily.`], warnings: warnings.slice(0, 10) },
          last_daily_on: info.today,
        });
        return { sprintId: sprint.id, status: "paused", day: clock.day, issuesOpened: 0, planUpgraded: false, needsYouResolved: 0, snapshotDay: null, measured: 0, healed: 0, warnings };
      }
      if (gate.checked || gate.raced) sprint = { ...sprint, verification: { ...sprint.verification, launch: gate.launch ?? undefined } };
    } catch (error) {
      warnings.push(`Site-live check: ${errorMessage(error)}`);
    }
  }

  // Just linked to the client's project: open tasks that were created in the shared SEO project move over.
  if (!input.clientProjectId && sprint.clientProjectId && sprint.rootIssueId && sprint.seededAt) {
    try {
      const moved = await relocateCodeTasks(env, { info, sprint, day: clock.day, agent: deps.agent, projectId: sprint.clientProjectId });
      if (moved.moved) warnings.push(`Moved ${moved.moved} open task issue(s) to the client's project.`);
    } catch (error) {
      warnings.push(`Client project move: ${errorMessage(error)}`);
    }
  }

  let planUpgraded = false;
  try {
    planUpgraded = (await upgradeSprintPlan(env, info, sprint, deps.agent)).upgraded;
    if (planUpgraded) sprint = (await db.getSprint(env.ctx.db, sprint.companyId, sprint.id)) ?? sprint;
  } catch (error) {
    warnings.push(`Plan upgrade: ${errorMessage(error)}`);
  }

  const gsc = await db.getIntegration(env.ctx.db, sprint.companyId, sprint.id, "gsc");
  const saReady = Boolean((await loadServiceAccount(info)).key);
  // The service account finds the property on its own; the OAuth connection needs one selected.
  if (gsc && (saReady || (gsc.tokenSealed && gsc.status === "connected" && gsc.propertyUrl))) {
    try {
      await gscPull(env, info, sprint);
    } catch (error) {
      warnings.push(error instanceof GscUnavailable ? error.message : `GSC: ${errorMessage(error)}`);
      if (!(error instanceof GscUnavailable)) {
        await db.updateIntegration(env.ctx.db, sprint.companyId, gsc.id, { last_error: errorMessage(error).slice(0, 500) });
      }
    }
  }
  const [psWarning, bingWarning] = await Promise.all([
    dailyPagespeed(env, info, sprint, clock.day).catch((error) => `PageSpeed: ${errorMessage(error)}`),
    dailyBing(env, info, sprint).catch((error) => `Bing: ${errorMessage(error)}`),
  ]);
  if (psWarning) warnings.push(psWarning);
  if (bingWarning) warnings.push(bingWarning);

  // The daily job works its sprints one after the other: a person may have switched an extra while this one waited. From here on
  // (the snapshot, the extras, the due tasks) the run follows the switches as they are now.
  sprint = await withCurrentSwitches(env, sprint);

  let snapshotDay: number | null = null;
  if (clock.day >= 0) {
    try {
      snapshotDay = await scheduledSnapshots(env, info, sprint, clock.day);
    } catch (error) {
      warnings.push(`Snapshot: ${errorMessage(error)}`);
    }
  }

  // AI-search readiness (the baseline audit, a refresh every 4 weeks, a daily re-check while the firewall item is open),
  // Google Analytics (the weekly numbers, or the property search) and the monthly AI re-check after day 90.
  // Each is off unless a person switched it on for this sprint (service/switches.ts): off, none of it runs, creates or fetches anything.
  let geoAudited = false;
  if (sprint.geoEnabled) {
    try {
      // The switch adds the tasks itself; this puts back any it could not (idempotent on the task key).
      if (sprint.seededAt) await addGeoTasks(env, sprint);
      geoAudited = (await scheduledGeo(env, info, sprint, clock.day)).audited;
      await ensureWeeklyGeoTask(env, info, sprint);
      await ensureMonthlyGeoTask(env, info, sprint);
    } catch (error) {
      warnings.push(`AI search: ${errorMessage(error)}`);
    }
  }
  if (sprint.ga4Enabled && clock.day >= 1) {
    const ga4Warning = await ga4Daily(env, info, sprint);
    if (ga4Warning) warnings.push(ga4Warning);
  }

  // PAR-16197 T2a: a live probe of the site (robots.txt, home page) before anything new opens; while it fails, ranking tasks wait.
  if (gateApplies(sprint) && isRunning(sprint.status)) {
    try {
      const gate = await runCrawlGateProbe(env, sprint);
      if (gate.failing) env.ctx.logger.info("SEO daily run: crawl gate holds ranking work", { sprintId: sprint.id, reasons: gate.reasons });
    } catch (error) {
      warnings.push(`Crawl gate: ${errorMessage(error)}`);
    }
  }

  // Task issues a pause parked come back before anything new opens; what does not fit waits for the next run (PAR-15785, PAR-9922).
  try {
    const back = await restoreParkedTasks(env, sprint, { agent: deps.agent });
    if (back.remaining > 0) env.ctx.logger.info("SEO daily run: parked tasks wait for room", { sprintId: sprint.id, restored: back.restored, remaining: back.remaining });
  } catch (error) {
    warnings.push(`Parked tasks: ${errorMessage(error)}`);
  }

  let issuesOpened = 0;
  if (sprint.rootIssueId) {
    // Top the sprint up to its in-flight cap: the agent gets a steady stream, not one wake per due task at once.
    const inFlight = (await db.listTasks(env.ctx.db, sprint.companyId, sprint.id, { status: ["not_started", "in_progress"] })).filter((t) => t.issueId && t.assigneeKind === "agent").length;
    const room = issueRoom(inFlight);
    const result = room > 0
      ? await materialiseDueTasks(env, { info, sprint, day: clock.day, agent: deps.agent, projectId: sprint.projectId }, { limit: room })
      : { created: 0, remaining: 0, errors: [] as string[] };
    issuesOpened = result.created;
    warnings.push(...result.errors.slice(0, 5));
    if (room === 0 || result.remaining > 0) {
      env.ctx.logger.info("SEO daily run: due tasks wait for room", { sprintId: sprint.id, inFlight, room, remaining: result.remaining });
    }
  }

  let needsYouResolved = 0;
  try {
    await raiseGrants(env, info, sprint);
    needsYouResolved = await recheckNeedsYou(env, info, sprint);
  } catch (error) {
    warnings.push(`Needs you: ${errorMessage(error)}`);
  }
  // PAR-16197 T5b (v5 sprints only): the citation count against the target from week 9, and the monthly Google Business lines.
  if (isRunning(sprint.status)) {
    try {
      await runCitationsCheck(env, sprint, clock.week);
    } catch (error) {
      warnings.push(`Citations: ${errorMessage(error)}`);
    }
    try {
      await runMonthlyGbp(env, info, sprint);
    } catch (error) {
      warnings.push(`Google Business monthly: ${errorMessage(error)}`);
    }
  }

  try {
    await indexingFollowUp(env, info, sprint);
  } catch (error) {
    warnings.push(`Indexing follow-up: ${errorMessage(error)}`);
  }

  let measured = 0;
  try {
    measured = await measureDue(env, info, sprint);
  } catch (error) {
    warnings.push(`Measure: ${errorMessage(error)}`);
  }

  let healed = 0;
  try {
    healed = await healTasks(env, sprint);
  } catch (error) {
    warnings.push(`Heal: ${errorMessage(error)}`);
  }

  const today = await sprintToday(env, info, sprint);
  await db.updateSprint(env.ctx.db, sprint.companyId, sprint.id, {
    today: {
      asOf: new Date().toISOString(),
      day: today.day,
      week: today.week,
      phase: today.phase,
      due: today.due.length,
      inProgress: today.inProgress.length,
      blocked: today.blocked.length,
      proposals: today.proposals.length,
      next: today.next,
      warnings: warnings.slice(0, 10),
    },
    last_daily_on: info.today,
  });
  return { sprintId: sprint.id, status, day: clock.day, issuesOpened, geoAudited, planUpgraded, needsYouResolved, snapshotDay, measured, healed, warnings };
}

/**
 * Agent events are delivered at most once, so the hourly job also links a
 * pending hire, for every company with sprints or saved SEO settings.
 */
export async function linkPendingHires(env: Env): Promise<number> {
  const companies = new Set<string>();
  try {
    for (const id of await db.listSprintCompanies(env.ctx.db)) companies.add(id);
  } catch (error) {
    env.ctx.logger.info("SEO hire check: sprint companies unavailable", { error: errorMessage(error) });
  }
  const actionable = await actionableCompanyIds(env.ctx);
  if (actionable) {
    for (const id of actionable) companies.add(id);
  } else {
    try {
      for (const company of await env.ctx.companies.list({ limit: 100 })) {
        if (!companies.has(company.id) && (await configSaved(env.ctx, company.id))) companies.add(company.id);
      }
    } catch (error) {
      env.ctx.logger.info("SEO hire check: company list unavailable", { error: errorMessage(error) });
    }
  }
  let linked = 0;
  for (const companyId of companies) {
    if (!(await seoOn(env, companyId))) continue;
    if (await linkPendingHire(env, companyId)) linked += 1;
    // Routines an older version created paused go active once an agent works the sprints.
    if (await resolveAgent(env, companyId)) await activateShippedRoutines(env, companyId);
    // A routine created by 0.21.0 or older still carries the origin id the host cannot dispatch: repair it (no-op once fixed).
    await healRoutineTemplates(env, companyId);
  }
  return linked;
}

export async function runDailyJob(env: Env, opts: { force?: boolean } = {}): Promise<{
  processed: number;
  skipped: number;
  errors: string[];
  hiresLinked: number;
  setupStatus: { published: number; skipped: number };
  cockpit: { published: number; skipped: number; content: number };
  threads: { checked: number; rolled: number };
}> {
  const started = Date.now();
  const hiresLinked = await linkPendingHires(env).catch((error: unknown) => {
    env.ctx.logger.info("SEO hire check failed", { error: errorMessage(error) });
    return 0;
  });
  const errors: string[] = [];
  // Sprints held as Waiting for launch are paused, so the loop below does not select them: re-check them first (once a day each,
  // after the company's daily hour), so one that went live runs its first daily run in this same tick.
  const launches = await checkWaitingLaunches(env, async (companyId) => {
    const info = await companyReady(env, companyId);
    return info && (opts.force || info.hour >= info.loaded.config.dailyHourLocal) ? info : null;
  }).catch((error: unknown) => {
    env.ctx.logger.info("SEO site-live re-check failed", { error: errorMessage(error) });
    return { checked: 0, released: 0, errors: [] as string[] };
  });
  errors.push(...launches.errors);
  const sprints = await db.listRunnableSprints(env.ctx.db);
  let processed = 0;
  let skipped = 0;
  for (const [companyId, list] of groupByCompany(sprints)) {
    const info = await companyReady(env, companyId);
    if (!info) {
      skipped += list.length;
      continue;
    }
    if (!opts.force && info.hour < info.loaded.config.dailyHourLocal) {
      skipped += list.length;
      continue;
    }
    // Sprints of a company start on different hours after the daily hour (a stable offset per sprint), not all in one tick.
    const pending = list.filter((s) => opts.force || (s.lastDailyOn !== info.today && info.hour >= Math.min(23, info.loaded.config.dailyHourLocal + dailyStaggerHours(s.id))));
    if (pending.length === 0) continue;
    await env.skills.ensure(companyId).catch(() => []);
    const projectId = await ensureProject(env, companyId);
    const agent = await resolveAgent(env, companyId);
    for (const sprint of pending) {
      if (Date.now() - started > JOB_BUDGET_MS) {
        skipped += 1;
        continue;
      }
      try {
        const result = await runDailyForSprint(env, info, sprint, { agent, projectId });
        processed += 1;
        env.ctx.logger.info("SEO daily run", { ...result });
      } catch (error) {
        errors.push(`${sprint.id}: ${errorMessage(error)}`);
        env.ctx.logger.error("SEO daily run failed", { sprintId: sprint.id, companyId, error: errorMessage(error) });
      }
    }
  }
  await db.deleteExpiredOAuthSessions(env.ctx.db).catch(() => undefined);
  // Hourly: the Setup plugin's copy of each company's checklist, the Cockpit snapshot and the content hand-off re-emit.
  const companies = await seoCompanies(env).catch(() => [] as string[]);
  const setupStatus = await publishSetupStatuses(env, companies).catch((error: unknown) => {
    env.ctx.logger.info("SEO setup status publish failed", { error: errorMessage(error) });
    return { published: 0, skipped: 0 };
  });
  const cockpit = await publishCockpitSnapshots(env, companies).catch((error: unknown) => {
    env.ctx.logger.info("SEO cockpit publish failed", { error: errorMessage(error) });
    return { published: 0, skipped: 0, content: 0 };
  });
  // Page groups of site-wide tasks: re-read open groups (a missed event), open the next one, close the groups of a finished task.
  for (const companyId of companies) {
    await healChunks(env, companyId).catch((error: unknown) => env.ctx.logger.info("SEO page group heal failed", { companyId, error: errorMessage(error) }));
  }
  // Task threads that passed 40_000 comment bytes move to a fresh issue before a wake on them fails (also run every 5 minutes with the previews).
  const threads = await guardTaskThreads(env, companies).catch((error: unknown) => {
    env.ctx.logger.info("SEO thread guard failed", { error: errorMessage(error) });
    return { checked: 0, rolled: 0 };
  });
  return { processed, skipped, errors, hiresLinked, setupStatus, cockpit, threads };
}

export async function runWeeklyForSprint(env: Env, info: CompanyInfo, sprint: db.Sprint) {
  const result = await detectSignals(env, info, sprint, { propose: true });
  await db.updateSprint(env.ctx.db, sprint.companyId, sprint.id, { last_weekly_on: info.today });
  return result;
}

export async function runWeeklyJob(env: Env, opts: { force?: boolean } = {}): Promise<{ processed: number; proposals: number; errors: string[] }> {
  const started = Date.now();
  const sprints = (await db.listRunnableSprints(env.ctx.db)).filter((s) => (s.status === "active" || s.status === "compounding") && !isRehearsalSprint(s));
  let processed = 0;
  let proposals = 0;
  const errors: string[] = [];
  for (const [companyId, list] of groupByCompany(sprints)) {
    const info = await companyReady(env, companyId);
    if (!info) continue;
    await env.skills.ensure(companyId).catch(() => []);
    for (const sprint of list) {
      if (!opts.force && sprint.lastWeeklyOn && daysBetween(sprint.lastWeeklyOn, info.today) < 6) continue;
      if (!isRunning(sprint.status) || Date.now() - started > JOB_BUDGET_MS) continue;
      try {
        const result = await runWeeklyForSprint(env, info, sprint);
        processed += 1;
        proposals += result.proposalsCreated.length;
      } catch (error) {
        errors.push(`${sprint.id}: ${errorMessage(error)}`);
        env.ctx.logger.error("SEO weekly run failed", { sprintId: sprint.id, companyId, error: errorMessage(error) });
      }
    }
  }
  return { processed, proposals, errors };
}

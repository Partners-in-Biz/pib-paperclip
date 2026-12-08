/**
 * The hourly health alert: one open "System health" issue per company while
 * something is broken (a `bad` check, a plugin not reporting, an agent in
 * error or at 80%+ of its budget). Assigned to the Operator when linked,
 * else the owner. Updated as problems change; closed when all is ok.
 */
import { personWakeActor } from "./wake-actor.js";
import { createHash } from "node:crypto";
import { configSaved, createWorkIssue, isModuleEnabled, readConfig, repairUnroutedApprovals, syncAllCompanies, wakeIssue, type SkillSyncer as KitSkillSyncer } from "@partnersinbiz/pib-plugin-kit";
import { reannounceEffects, reconcileAsks } from "./asks.js";
import { reconcileMergedPrAsks } from "./pr-merge.js";
import { ensureAuthCard } from "./auth-card.js";
import { forgetChecks, OWN_CHECKS_INCOMPLETE_KEY, parseIncompleteParts } from "./checks.js";
import { ensureCockpitAsks } from "./effects.js";
import { ORIGIN, ORIGIN_ID, PLUGIN_KEY } from "./constants.js";
import { clearHealthIssue, getHealthIssue, getRoles, listRoles, listSnapshots, saveHealthIssue } from "./db.js";
import { message, readInstalled, type Env } from "./env.js";
import { NAMESPACE } from "./namespace.js";
import { settingsSavedIn } from "./flows.js";
import { agentHealth, parseSnapshot, staleChecks, type AgentLite, type CockpitSnapshot, type HealthEntry } from "./merge.js";
import { ownSnapshot } from "./own.js";
import { plainDetail } from "./plain.js";
import { operatorAgentId } from "./roles.js";
import { ladderTick } from "./ladder.js";
import { routineFailureTick } from "./routine-failures.js";
import { authStreakAgents, type StreakRun } from "./watch-model.js";
import { readStreakRuns } from "./watch.js";
import { checkCriticalTriggers } from "./push/triggers-critical.js";

const CLOSED = new Set(["done", "cancelled"]);

export function fingerprint(title: string, description: string): string {
  return createHash("sha256").update(`${title}\n${description}`).digest("hex").slice(0, 32);
}

/** Paperclip path → link with the company prefix (https URLs unchanged). */
export function linkFor(href: string, prefix: string | null): string {
  if (/^https?:\/\//i.test(href)) return href;
  const path = href.startsWith("/") ? href : `/${href}`;
  return prefix ? `/${prefix}${path}` : path;
}

export function toAgentLite(agent: Record<string, unknown>): AgentLite {
  const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : typeof value === "string" ? value : null);
  return {
    id: String(agent.id),
    name: String(agent.name ?? "Agent"),
    title: typeof agent.title === "string" ? agent.title : null,
    role: typeof agent.role === "string" ? agent.role : null,
    urlKey: typeof agent.urlKey === "string" ? agent.urlKey : null,
    status: String(agent.status ?? ""),
    budgetMonthlyCents: Number(agent.budgetMonthlyCents ?? 0) || 0,
    spentMonthlyCents: Number(agent.spentMonthlyCents ?? 0) || 0,
    lastRunAt: iso(agent.lastHeartbeatAt),
    errorReason: typeof agent.errorReason === "string" ? agent.errorReason : null,
    pauseReason: typeof agent.pauseReason === "string" ? agent.pauseReason : null,
  };
}

export async function listAgents(env: Env, companyId: string): Promise<AgentLite[]> {
  try {
    const agents = await env.ctx.agents.list({ companyId, limit: 200 });
    return (agents as unknown as Array<Record<string, unknown>>).map(toAgentLite);
  } catch (error) {
    env.ctx.logger.info("Cockpit agent list failed", { companyId, error: message(error) });
    return [];
  }
}

/** Stored snapshots of plugins whose module is on (newest per plugin). */
export async function storedSnapshots(env: Env, companyId: string): Promise<Array<{ snapshot: CockpitSnapshot; receivedAt: string }>> {
  const rows = await listSnapshots(env.ctx, companyId, "cockpit");
  const out: Array<{ snapshot: CockpitSnapshot; receivedAt: string }> = [];
  for (const row of rows) {
    if (!(await isModuleEnabled(env.ctx, companyId, row.pluginKey))) continue;
    const snapshot = parseSnapshot(row.payload, row.pluginKey);
    if (snapshot) out.push({ snapshot, receivedAt: row.receivedAt });
  }
  return out;
}

/** Plugins that should be reporting: known from a snapshot, or installed and ready; module on. */
/**
 * Plugins that should be reporting: module on, and either already reporting or
 * installed, ready and with settings saved. Unsaved settings are a Setup step
 * (the Flows tab shows them), not a plugin that went quiet.
 */
export async function expectedPlugins(env: Env, companyId: string, known: string[]): Promise<string[]> {
  const installed = await readInstalled(env.ctx);
  const setup = new Map((await listSnapshots(env.ctx, companyId, "setup").catch(() => [])).map((row) => [row.pluginKey, row.payload]));
  const keys = new Set(known);
  for (const [key, entry] of Object.entries(installed ?? {})) {
    if (entry.status === "ready" && key !== PLUGIN_KEY && key !== "partnersinbiz.setup" && settingsSavedIn(setup.get(key))) keys.add(key);
  }
  const out: string[] = [];
  for (const key of keys) if (await isModuleEnabled(env.ctx, companyId, key)) out.push(key);
  return out.sort();
}

export interface Problems {
  entries: HealthEntry[];
  /** Stable keys, to notice new problems. */
  keys: string[];
  /**
   * Set when the Cockpit's own checks did not all finish this run: the unfinished
   * parts by name (`["unknown"]` when the row is there but names none). Then an
   * empty list is not "all ok": nothing closes, quietens or resets.
   */
  ownIncomplete?: string[];
}

/** The unfinished own parts named by the Cockpit snapshot's incomplete row, else null. Fails closed: a row with no readable names is `["unknown"]`. */
export function ownIncompleteParts(snapshots: CockpitSnapshot[]): string[] | null {
  for (const snapshot of snapshots) {
    if (snapshot.plugin !== PLUGIN_KEY) continue;
    const row = snapshot.health.find((check) => check.key === OWN_CHECKS_INCOMPLETE_KEY);
    if (!row) continue;
    const names = parseIncompleteParts(row.detail);
    return names.length ? names : ["unknown"];
  }
  return null;
}

/** A warning that lasts longer than this reaches the System health issue (a "bad" check goes there at once). */
export const WARN_ESCALATE_MS = 24 * 3_600_000;
const WARNINGS = `${NAMESPACE}.health_warnings`;

function isoOf(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  const t = Date.parse(String(value ?? ""));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** When the Cockpit first saw each current warning (`<plugin>:<check key>`). */
export async function warningSince(env: Env, companyId: string): Promise<Record<string, string>> {
  try {
    const rows = await env.ctx.db.query<Record<string, unknown>>(`SELECT key, first_seen_at FROM ${WARNINGS} WHERE company_id = $1`, [companyId]);
    return Object.fromEntries(rows.map((row) => [String(row.key), isoOf(row.first_seen_at)]).filter((pair): pair is [string, string] => !!pair[1]));
  } catch {
    return {};
  }
}

/**
 * Remembers when each current warning was first seen and forgets the ones that cleared (hourly job).
 * `incomplete`: some checks did not finish, so a missing warning may only be unchecked; nothing is forgotten.
 */
export async function trackWarnings(env: Env, companyId: string, keys: string[], now: string, options: { incomplete?: boolean } = {}): Promise<Record<string, string>> {
  const known = await warningSince(env, companyId);
  const current = new Set(keys);
  for (const key of current) {
    if (known[key]) continue;
    await env.ctx.db.execute(
      `INSERT INTO ${WARNINGS} (company_id, key, first_seen_at, last_seen_at) VALUES ($1, $2, $3, $4) ON CONFLICT (company_id, key) DO NOTHING`,
      [companyId, key.slice(0, 300), now, now],
    );
    known[key] = now;
  }
  if (options.incomplete) return known;
  for (const key of Object.keys(known)) {
    if (current.has(key)) continue;
    await env.ctx.db.execute(`DELETE FROM ${WARNINGS} WHERE company_id = $1 AND key = $2`, [companyId, key]);
    delete known[key];
  }
  return known;
}

/** How long a warning has lasted: its own `since` when it has one, else when the Cockpit first saw it. */
export function warningAgeMs(check: Pick<HealthEntry, "since">, firstSeen: string | null | undefined, now: Date): number {
  const own = check.since ? Date.parse(check.since) : Number.NaN;
  const seen = firstSeen ? Date.parse(firstSeen) : Number.NaN;
  const start = Number.isFinite(own) ? own : seen;
  return Number.isFinite(start) ? Math.max(0, now.getTime() - start) : 0;
}

/**
 * Everything the System health issue lists, worst first: "bad" checks,
 * warnings unresolved for more than a day, plugins not reporting and agent
 * alerts. `trackWarnings` (the hourly job) records when warnings started.
 */
export async function collectProblems(env: Env, companyId: string, input?: { snapshots?: CockpitSnapshot[]; agents?: AgentLite[]; listeningSince?: string | null; trackWarnings?: boolean }): Promise<Problems> {
  const stored = input?.snapshots
    ? input.snapshots.map((snapshot) => ({ snapshot, receivedAt: snapshot.checkedAt }))
    : [...(await storedSnapshots(env, companyId)), { snapshot: await ownSnapshot(env, companyId), receivedAt: env.now().toISOString() }];
  const roles = input?.listeningSince !== undefined ? null : await getRoles(env.ctx, companyId);
  const listeningSince = input?.listeningSince !== undefined ? input.listeningSince : roles?.createdAt ?? null;
  const now = env.now();
  const ownIncomplete = ownIncompleteParts(stored.map(({ snapshot }) => snapshot));
  const warnKeys = stored.flatMap(({ snapshot }) => snapshot.health.filter((check) => check.status === "warn").map((check) => `${snapshot.plugin}:${check.key}`));
  const since = input?.trackWarnings ? await trackWarnings(env, companyId, warnKeys, now.toISOString(), { incomplete: !!ownIncomplete }) : await warningSince(env, companyId);
  const entries: HealthEntry[] = [];
  for (const { snapshot } of stored) {
    for (const check of snapshot.health) {
      // Raw service errors in plain words; the raw text goes under Details.
      const plain = plainDetail(check.detail);
      if (check.status === "bad") entries.push({ ...check, detail: plain?.text ?? null, raw: plain?.raw ?? null, plugin: snapshot.plugin, pluginTitle: snapshot.title });
      else if (check.status === "warn" && warningAgeMs(check, since[`${snapshot.plugin}:${check.key}`], now) >= WARN_ESCALATE_MS) {
        entries.push({
          ...check,
          detail: [plain?.text, "Unresolved for more than a day."].filter(Boolean).join(" "),
          raw: plain?.raw ?? null,
          since: check.since ?? since[`${snapshot.plugin}:${check.key}`] ?? null,
          plugin: snapshot.plugin,
          pluginTitle: snapshot.title,
        });
      }
    }
  }
  const last = Object.fromEntries(stored.map(({ snapshot }) => [snapshot.plugin, snapshot.checkedAt]));
  const expected = await expectedPlugins(env, companyId, Object.keys(last));
  entries.push(...staleChecks({ expected, lastSnapshot: last, now: env.now(), listeningSince }));
  entries.push(...agentHealth(input?.agents ?? (await listAgents(env, companyId))));
  const rank = { bad: 0, warn: 1, ok: 2 } as const;
  entries.sort((a, b) => rank[a.status] - rank[b.status] || a.pluginTitle.localeCompare(b.pluginTitle) || a.title.localeCompare(b.title));
  const keys = entries.map((entry) => `${entry.plugin}:${entry.key}`);
  return ownIncomplete ? { entries, keys, ownIncomplete } : { entries, keys };
}

export interface HealthIssueContent {
  title: string;
  description: string;
}

/** The line a System health issue carries while some checks did not finish. */
export function incompleteSentence(parts: string[]): string {
  return `Some checks did not finish this time: ${parts.join(", ")}. Problems they find are not in this update.`;
}

/**
 * Title and description of the System health issue (pure). Null when no entry.
 * `incomplete`: the unfinished parts; the description says so (and so its fingerprint differs from a complete run's).
 */
export function healthIssueContent(entries: HealthEntry[], prefix: string | null, incomplete?: string[] | null): HealthIssueContent | null {
  if (entries.length === 0) return null;
  const bad = entries.filter((entry) => entry.status === "bad").length;
  const lines = [
    `${entries.length} ${entries.length === 1 ? "problem needs" : "problems need"} attention${bad ? ` (${bad} serious)` : ""}. Each one says what to do. This issue updates itself every hour and closes when everything is ok.`,
    "",
    `[Open the Cockpit](${linkFor("/cockpit", prefix)})`,
  ];
  if (incomplete?.length) lines.splice(1, 0, "", incompleteSentence(incomplete));
  let group = "";
  for (const entry of entries) {
    if (entry.pluginTitle !== group) {
      group = entry.pluginTitle;
      lines.push("", `## ${group}`, "");
    }
    const plain = entry.raw ? { text: entry.detail ?? "", raw: entry.raw } : plainDetail(entry.detail);
    const parts = [`- [ ] **${entry.status === "bad" ? "Problem" : "Warning"}: ${entry.title}**`];
    if (plain?.text) parts.push(`— ${plain.text}`);
    if (entry.href) parts.push(`[Open](${linkFor(entry.href, prefix)})`);
    lines.push(parts.join(" "));
    if (entry.fix) lines.push(`  - Fix: ${entry.fix}`);
    // The service's own words, kept for whoever fixes it.
    if (plain?.raw) lines.push(`  - Details: ${plain.raw.replace(/\s+/g, " ").replace(/`/g, "'").slice(0, 400)}`);
  }
  return {
    title: `System health: ${entries.length} ${entries.length === 1 ? "problem" : "problems"}`,
    description: lines.join("\n"),
  };
}

export type HealthRefresh =
  | { action: "skipped"; reason: string }
  | { action: "kept"; reason: string; issueId: string | null }
  | { action: "created" | "updated" | "unchanged" | "closed" | "none"; issueId: string | null; problems: number };

async function healthIssueOn(env: Env, companyId: string): Promise<boolean> {
  try {
    return (await readConfig(env.ctx, companyId)).healthIssue !== false;
  } catch {
    return true;
  }
}

/**
 * The oldest open issue with the health origin, or null. Several: the oldest is
 * adopted and the rest are left alone. A refused list falls back to creating.
 */
async function findOpenByOrigin(env: Env, companyId: string) {
  try {
    const rows = await env.ctx.issues.list({ companyId, originKind: ORIGIN.health as `plugin:${string}`, originId: `${ORIGIN_ID.health}${companyId}`, limit: 50 });
    const openRows = rows
      .filter((row) => !CLOSED.has(String(row.status)))
      .sort((a, b) => new Date(String(a.createdAt)).getTime() - new Date(String(b.createdAt)).getTime());
    if (openRows.length > 1) env.ctx.logger.info("Several open health issues; adopting the oldest", { companyId, adopted: openRows[0]!.id, others: openRows.slice(1).map((row) => row.id) });
    return openRows[0] ?? null;
  } catch (error) {
    env.ctx.logger.info("Health issue look-up by origin failed", { companyId, error: message(error) });
    return null;
  }
}

/** Keep the one System health issue for the company current. */
export async function refreshHealthIssue(env: Env, companyId: string, problems?: Problems, options: { actingUserId?: string | null } = {}): Promise<HealthRefresh> {
  // A person's save or refresh caused the wake; a job passes no person (PAR-17088).
  const wakeCause = personWakeActor(options.actingUserId);
  const roles = await getRoles(env.ctx, companyId);
  if (!roles) return { action: "skipped", reason: "Cockpit settings not saved" };
  if (!(await healthIssueOn(env, companyId))) return { action: "skipped", reason: "health issue switched off" };
  const found = problems ?? (await collectProblems(env, companyId, { trackWarnings: true }));
  // One uncaught read. When the plugin call has ended the host refuses it; then the
  // tracked issue cannot be read either, so touch nothing (no close, create or record delete).
  let company: Awaited<ReturnType<Env["ctx"]["companies"]["get"]>>;
  try {
    company = await env.ctx.companies.get(companyId);
  } catch {
    return { action: "kept", reason: "company not readable", issueId: null };
  }
  // Some own checks did not finish: an empty list is not "all ok", and a key missing now may only be unchecked.
  const incomplete = found.ownIncomplete?.length ? found.ownIncomplete : null;
  const content = healthIssueContent(found.entries, company?.issuePrefix ?? null, incomplete);
  const existing = await getHealthIssue(env.ctx, companyId);
  const issue = existing ? await env.ctx.issues.get(existing.issueId, companyId).catch(() => null) : null;
  let open = issue && !CLOSED.has(String(issue.status)) ? issue : null;
  let tracked = existing;
  const now = env.now().toISOString();

  if (!content) {
    // Unfinished checks never close the issue nor forget the record.
    if (incomplete) return open ? { action: "kept", reason: "checks incomplete", issueId: open.id } : { action: "none", issueId: null, problems: 0 };
    if (open) {
      await env.ctx.issues.update(open.id, { status: "done" }, companyId);
      try {
        await env.ctx.issues.createComment(open.id, "Everything is ok again. Closed by the Cockpit.", companyId);
      } catch (error) {
        env.ctx.logger.info("Health close comment skipped", { error: message(error) });
      }
      await clearHealthIssue(env.ctx, companyId);
      return { action: "closed", issueId: open.id, problems: 0 };
    }
    if (existing) await clearHealthIssue(env.ctx, companyId);
    return { action: "none", issueId: null, problems: 0 };
  }

  // No tracked open issue: a create whose record save failed leaves an open issue with our origin.
  if (!open) {
    const adopted = await findOpenByOrigin(env, companyId);
    if (adopted) {
      open = adopted;
      if (tracked?.issueId !== adopted.id) tracked = null;
    }
  }

  const operator = await operatorAgentId(env, companyId);
  const owner = roles.ownerUserId;
  const print = fingerprint(content.title, content.description);
  if (open) {
    const reassign = operator
      ? open.assigneeAgentId !== operator && !open.assigneeUserId
        ? { assigneeAgentId: operator }
        : null
      : !open.assigneeAgentId && !open.assigneeUserId && owner
        ? { assigneeUserId: owner }
        : null;
    if (tracked?.fingerprint === print && !reassign) return { action: "unchanged", issueId: open.id, problems: found.entries.length };
    await env.ctx.issues.update(open.id, { title: content.title, description: content.description, ...(reassign ?? {}) }, companyId);
    // Incomplete: keep the earlier keys too, so a problem of an unfinished part that shows again is not new.
    const problemKeys = incomplete ? [...new Set([...found.keys, ...(tracked?.problemKeys ?? [])])] : found.keys;
    await saveHealthIssue(env.ctx, { companyId, issueId: open.id, fingerprint: print, problemKeys }, now);
    const before = new Set(tracked?.problemKeys ?? []);
    const fresh = found.keys.some((key) => !before.has(key));
    const assignee = reassign?.assigneeAgentId ?? open.assigneeAgentId ?? null;
    if ((fresh || reassign) && assignee) await wakeIssue(env.ctx, open.id, companyId, "New system health problems", wakeCause);
    return { action: "updated", issueId: open.id, problems: found.entries.length };
  }
  const created = await createWorkIssue(env.ctx, {
    companyId,
    title: content.title,
    description: content.description,
    priority: found.entries.some((entry) => entry.status === "bad") ? "high" : "medium",
    originKind: ORIGIN.health as `plugin:${string}`,
    originId: `${ORIGIN_ID.health}${companyId}`,
    wakeActor: wakeCause,
    ...(operator ? { assigneeAgentId: operator } : owner ? { assigneeUserId: owner } : {}),
    wakeReason: "System health problems",
  });
  await saveHealthIssue(env.ctx, { companyId, issueId: created.id, fingerprint: print, problemKeys: found.keys }, now);
  return { action: "created", issueId: created.id, problems: found.entries.length };
}

/**
 * Hourly job: every company with saved Cockpit settings. Also settles
 * questions whose reply or close event was missed, re-announces answers whose
 * effect has no result yet, opens the questions the Cockpit asks on its own
 * account (a grant, goals), hands approvals nobody was assigned to the
 * approver, and brings every company's managed skills up to date.
 */
export async function healthAlerts(env: Env): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const rows = await listRoles(env.ctx);
  for (const row of rows) {
    let key: string;
    if (!(await configSaved(env.ctx, row.companyId))) key = "skipped";
    else {
      try {
        const asks = await reconcileAsks(env, row.companyId);
        if (asks.answered || asks.closed) counts.asksSettled = (counts.asksSettled ?? 0) + asks.answered + asks.closed;
        if (asks.handedBack) counts.asksHandedBack = (counts.asksHandedBack ?? 0) + asks.handedBack;
      } catch (error) {
        env.ctx.logger.info("Question check failed", { companyId: row.companyId, error: message(error) });
      }
      try {
        // A question that only asked the owner to merge a PR is settled once GitHub says it is merged (PAR-14492).
        const merged = await reconcileMergedPrAsks(env, row.companyId);
        if (merged.handedBack || merged.closed) counts.asksSettledByMerge = (counts.asksSettledByMerge ?? 0) + merged.handedBack + merged.closed;
      } catch (error) {
        env.ctx.logger.info("Merged-PR question check failed", { companyId: row.companyId, error: message(error) });
      }
      try {
        const effects = await reannounceEffects(env, row.companyId);
        counts.effectsResent = (counts.effectsResent ?? 0) + effects.resent;
        counts.effectsTimedOut = (counts.effectsTimedOut ?? 0) + effects.timedOut;
      } catch (error) {
        env.ctx.logger.info("Answered-ask effects check failed", { companyId: row.companyId, error: message(error) });
      }
      try {
        const asked = await ensureCockpitAsks(env, row.companyId);
        for (const [name, action] of Object.entries(asked)) if (action === "opened") counts[`asked_${name}`] = (counts[`asked_${name}`] ?? 0) + 1;
      } catch (error) {
        env.ctx.logger.info("Cockpit questions failed", { companyId: row.companyId, error: message(error) });
      }
      try {
        const repaired = await repairUnroutedApprovals(env.ctx, row.companyId, { now: env.now().getTime() });
        if (repaired.repaired.length) counts.approvalsRouted = (counts.approvalsRouted ?? 0) + repaired.repaired.length;
      } catch (error) {
        env.ctx.logger.info("Approval repair failed", { companyId: row.companyId, error: message(error) });
      }
      try {
        const ladderCounts = await ladderTick(env, row.companyId);
        for (const [name, value] of Object.entries(ladderCounts)) {
          if (value > 0) counts[`ladder_${name}`] = (counts[`ladder_${name}`] ?? 0) + value;
        }
      } catch (error) {
        env.ctx.logger.info("Ladder tick failed", { companyId: row.companyId, error: message(error) });
      }
      try {
        const routineCounts = await routineFailureTick(env, row.companyId);
        for (const [name, value] of Object.entries(routineCounts)) {
          if (value > 0) counts[name] = (counts[name] ?? 0) + value;
        }
      } catch (error) {
        env.ctx.logger.info("Routine failure tick failed", { companyId: row.companyId, error: message(error) });
      }
      try {
        // The hourly issue is built from fresh checks, not the page's ten-minute copy.
        forgetChecks(env, row.companyId);
        key = (await refreshHealthIssue(env, row.companyId)).action;
      } catch (error) {
        key = "failed";
        env.ctx.logger.info("System health issue failed", { companyId: row.companyId, error: message(error) });
      }
      try {
        // Auth card: when agents fail with claude_auth_required in a row, ask the owner to re-login.
        const runs = await readStreakRuns(env.ctx, row.companyId, env.now());
        const authAgents = authStreakAgents(runs);
        if (authAgents.size > 0) {
          const result = await ensureAuthCard(env, row.companyId, [...authAgents.keys()]);
          if (result.action === "opened") counts.authCardOpened = (counts.authCardOpened ?? 0) + 1;
        }
      } catch (error) {
        env.ctx.logger.info("Auth card failed", { companyId: row.companyId, error: message(error) });
      }
      try {
        // Critical triggers: push notifications for critical health, agent errors, auth issues
        const agents = await listAgents(env, row.companyId);
        const runs = await readStreakRuns(env.ctx, row.companyId, env.now());
        const authAgentsMap = authStreakAgents(runs);
        const authAgentIds = new Set(authAgentsMap.keys());
        const problems = await collectProblems(env, row.companyId, { trackWarnings: false });
        // Unfinished checks with nothing bad: the level is unknown, which neither pushes nor clears.
        const anyBad = problems.entries.some((e) => e.status === "bad");
        const healthLevel = anyBad ? "bad" : problems.ownIncomplete?.length ? "unknown" : problems.entries.length === 0 ? "ok" : "warn";
        const criticalsNotified = await checkCriticalTriggers(env.ctx, row.companyId, {
          agents: agents.map((a) => ({ status: a.status, id: a.id, name: a.name })),
          authAgentIds,
          healthLevel,
        });
        if (criticalsNotified > 0) counts.criticalsPushed = (counts.criticalsPushed ?? 0) + criticalsNotified;
      } catch (error) {
        env.ctx.logger.info("Critical triggers failed", { companyId: row.companyId, error: message(error) });
      }
    }
    counts[key] = (counts[key] ?? 0) + 1;
  }
  // Every company's skills, not only the ones a call happened to reach (Q7-2, Q3-9). A company with no saved settings cannot be synced from a job: the sweep says so.
  if (typeof env.skills.check === "function") {
    try {
      const sweep = await syncAllCompanies(env.ctx, env.skills as unknown as KitSkillSyncer, {
        companyIds: rows.map((r) => r.companyId),
        isEnabled: (companyId) => isModuleEnabled(env.ctx, companyId, PLUGIN_KEY),
        plugin: "Cockpit",
      });
      counts.skillsSynced = sweep.outcomes.filter((o) => o.status === "synced").length;
      counts.skillsNeedSettings = sweep.outcomes.filter((o) => o.status === "needs_settings").length;
    } catch (error) {
      env.ctx.logger.info("Skill sweep failed", { error: message(error) });
    }
  }
  return counts;
}

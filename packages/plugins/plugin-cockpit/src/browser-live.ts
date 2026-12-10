/**
 * Watch live (PAR-14514 design 3, stage S3): the owner or an admin watches display :99 read-only from Cockpit.
 *
 * - Setting `browserLive: off | view | takeover`, default `off`, read through `readBrowserLiveSetting`, which answers
 *   `off` when the read fails (fail closed).
 * - `browser.live.ticket {mode: "view" | "control", identity?}` hands a signed-in owner or admin of the owner company a
 *   random ticket. `view` needs the setting `view` or `takeover`; `control` (take over, S4) needs `takeover` and an
 *   identity. Memory keeps only its hash, the user id, the company, the mode, the identity and a 30-second expiry. The
 *   daemon is not contacted: the signed control stream itself starts the take-over lease.
 * - `GET /browser/live` (websocket, board) repeats every check, redeems the ticket (single use, same user as the
 *   upgrade) and returns the daemon's local socket: `/stream?mode=view` or `/stream?mode=control&identity=<id>`. Core then signs the upgrade for a session person only (design 1).
 *   Every refusal is the same answer as an unknown ticket.
 * - `browser.live.status` passes the daemon's `/status` through.
 *
 * Who: never an agent (also not one acting for an owner), never the local board user, never another company, never
 * a member who is not owner or admin. The core action route has no person-only mode, so these checks live here.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Issue, PluginActingPersonContext, PluginApiRequestInput, PluginApiResponse, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { actingPersonOf, isOwnerCompany, LOCAL_BOARD_USER_ID, roleOf, type AccessGuard } from "@partnersinbiz/pib-plugin-kit";
import { recordActivity } from "./activity.js";
import { BrowserDaemonError, browserLiveSocket, parseWaiting, readBrowserDaemonStatus } from "./browser-daemon-client.js";
import { splitWaiting } from "./browser-takeover.js";
import { CockpitError, message, type Env } from "./env.js";

export const BROWSER_LIVE_ROUTE_KEY = "browser-live";
export const BROWSER_LIVE_SETTINGS = ["off", "view", "takeover"] as const;
export type BrowserLiveSetting = (typeof BROWSER_LIVE_SETTINGS)[number];
export type BrowserLiveMode = "view" | "control";

export const TICKET_TTL_MS = 30_000;
/** More open tickets than this is not a person clicking; the oldest go first. */
const MAX_TICKETS = 200;

/**
 * The one answer for every refused upgrade: an unknown, expired, used or foreign ticket, the wrong person, company or
 * role, the setting `off`, a failed read. 403 is also the access guard's refusal status, so a guard refusal looks the
 * same. Core turns any non-socket answer into `{ error: "Plugin connection unavailable" }` with this status.
 */
export const BROWSER_LIVE_REFUSAL: Readonly<PluginApiResponse> = Object.freeze({ status: 403, body: Object.freeze({ error: "Live browser unavailable" }) });
const refused = (): PluginApiResponse => ({ status: BROWSER_LIVE_REFUSAL.status, body: { ...(BROWSER_LIVE_REFUSAL.body as object) } });

/** `off` unless the company's saved Cockpit settings say `view` or `takeover`; `off` when the read fails. */
export async function readBrowserLiveSetting(env: Env, companyId: string): Promise<BrowserLiveSetting> {
  try {
    const config = (await env.ctx.config.get(companyId)) as Record<string, unknown> | null | undefined;
    const value = config?.browserLive;
    return value === "view" || value === "takeover" ? value : "off";
  } catch (error) {
    env.ctx.logger.warn("Browser live setting could not be read; treated as off", { companyId, error: message(error) });
    return "off";
  }
}

/** `view` at `view` or `takeover`; `control` only at `takeover`. */
export const modeAllowed = (setting: BrowserLiveSetting, mode: BrowserLiveMode) => (mode === "control" ? setting === "takeover" : setting !== "off");

export type PersonCheck = { ok: true; userId: string } | { ok: false; reason: string };

/** A signed-in person, not the local board, owner or admin of the owner company. */
export async function checkPerson(env: Env, companyId: string | null, actorType: string | null | undefined, userId: string | null | undefined): Promise<PersonCheck> {
  if (actorType !== "user") return { ok: false, reason: "Only a signed-in person can watch the live browser" };
  const id = typeof userId === "string" ? userId.trim() : "";
  // The local board user is a board without a person (kit permissions.ts:331 lets it bypass roles); refused by name.
  if (!id || id === LOCAL_BOARD_USER_ID) return { ok: false, reason: "Only a signed-in person can watch the live browser" };
  if (!companyId || !(await isOwnerCompany(env.ctx, companyId))) return { ok: false, reason: "The live browser is only available in the owner company" };
  let role: string | null;
  try {
    role = await roleOf(env.ctx, companyId, id);
  } catch {
    return { ok: false, reason: "Cannot verify your role in this company" };
  }
  if (role !== "owner" && role !== "admin") return { ok: false, reason: "Only a company owner or admin can watch the live browser" };
  return { ok: true, userId: id };
}

/** Role and owner-company answers are kept this long per (company, person); a failed lookup is never kept. */
export const PERSON_CACHE_MS = 30_000;
const PERSON_CACHE = new WeakMap<object, Map<string, { at: number; check: PersonCheck }>>();

/** `checkPerson`, but the owner-company and role answers are reused for 30 s per (companyId, userId). */
export async function checkPersonCached(env: Env, companyId: string | null, actorType: string | null | undefined, userId: string | null | undefined): Promise<PersonCheck> {
  const id = typeof userId === "string" ? userId.trim() : "";
  // The cheap refusals never reach the lookups, so they need no memory.
  if (actorType !== "user" || !id || id === LOCAL_BOARD_USER_ID || !companyId) return checkPerson(env, companyId, actorType, userId);
  let cache = PERSON_CACHE.get(env.ctx);
  if (!cache) PERSON_CACHE.set(env.ctx, (cache = new Map()));
  const key = `${companyId}|${id}`;
  const now = env.now().getTime();
  const hit = cache.get(key);
  if (hit && now - hit.at < PERSON_CACHE_MS) return hit.check;
  const check = await checkPerson(env, companyId, actorType, userId);
  // "Cannot verify your role" is a failed read, not an answer.
  if (check.ok || check.reason !== "Cannot verify your role in this company") {
    for (const [k, v] of cache) if (now - v.at >= PERSON_CACHE_MS) cache.delete(k);
    cache.set(key, { at: now, check });
  }
  return check;
}

interface TicketEntry {
  userId: string;
  companyId: string;
  mode: BrowserLiveMode;
  identity: string | null;
  expiresAt: number;
}

/** Per worker (per plugin context): ticket hash -> entry. Never the ticket itself. */
const STORES = new WeakMap<object, Map<string, TicketEntry>>();
function ticketStore(env: Env): Map<string, TicketEntry> {
  let store = STORES.get(env.ctx);
  if (!store) STORES.set(env.ctx, (store = new Map()));
  return store;
}
const hashTicket = (ticket: string) => createHash("sha256").update(ticket).digest("hex");

function prune(store: Map<string, TicketEntry>, now: number): void {
  for (const [hash, entry] of store) if (entry.expiresAt <= now) store.delete(hash);
  // Map keeps insertion order, so the first keys are the oldest.
  while (store.size >= MAX_TICKETS) store.delete(store.keys().next().value as string);
}

/** Single use: the entry is gone whatever happens next, even when the rest of the checks refuse. */
function takeTicket(env: Env, ticket: string): TicketEntry | null {
  const store = ticketStore(env);
  const hash = hashTicket(ticket);
  const entry = store.get(hash) ?? null;
  store.delete(hash);
  return entry;
}

/** What the Browser tab may show this caller: the setting when they may watch, else `off`. Never throws. */
export async function browserLiveFor(env: Env, context: PluginPerformActionContext): Promise<BrowserLiveSetting> {
  try {
    const who = await checkPersonCached(env, context.companyId, context.actor?.type, context.actor?.userId);
    return who.ok ? await readBrowserLiveSetting(env, context.companyId!) : "off";
  } catch {
    return "off";
  }
}

/** The daemon's identity rule (pib-browser policy.cjs parseIdentity); anything else is refused, never stored. */
const IDENTITY_PART = /^[a-z0-9][a-z0-9-]{0,40}$/i;
export function isBrowserIdentity(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const p = value.split(":");
  if (p[0] === "pib") return p.length === 2 && IDENTITY_PART.test(p[1]!);
  if (p[0] === "client") return p.length === 3 && IDENTITY_PART.test(p[1]!) && IDENTITY_PART.test(p[2]!);
  return p[0] === "canary" && p.length === 2 && p[1] === "wp";
}
function parseTicketIdentity(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (!isBrowserIdentity(value)) throw new CockpitError("identity is not valid");
  return value;
}

export interface BrowserLiveTicket {
  ticket: string;
  mode: BrowserLiveMode;
  expiresAt: string;
}

export async function issueBrowserLiveTicket(env: Env, params: Record<string, unknown>, context: PluginPerformActionContext): Promise<BrowserLiveTicket> {
  const companyId = context.companyId;
  const who = await checkPerson(env, companyId, context.actor.type, context.actor.userId);
  if (!who.ok) throw new CockpitError(who.reason);
  if (params.mode !== "view" && params.mode !== "control") throw new CockpitError("mode must be view or control");
  const mode: BrowserLiveMode = params.mode;
  const identity = parseTicketIdentity(params.identity);
  if (mode === "control" && !identity) throw new CockpitError("Take over needs the login identity");
  // After the person check, so only an owner or admin learns how the setting stands.
  const setting = await readBrowserLiveSetting(env, companyId!);
  if (!modeAllowed(setting, mode)) {
    throw new CockpitError(mode === "control" && setting === "view" ? "Take over is not turned on in the Cockpit settings (only Watch live is)" : "Watch live is turned off in the Cockpit settings");
  }
  const now = env.now().getTime();
  const store = ticketStore(env);
  prune(store, now);
  const ticket = randomBytes(32).toString("base64url");
  const expiresAt = now + TICKET_TTL_MS;
  store.set(hashTicket(ticket), { userId: who.userId, companyId: companyId!, mode, identity, expiresAt });
  return { ticket, mode, expiresAt: new Date(expiresAt).toISOString() };
}

function queryValue(query: PluginApiRequestInput["query"], key: string): string | null {
  const value = query?.[key];
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null;
}

/** The websocket route's worker half. Never throws: any failure is the one refusal. */
export async function handleBrowserLiveRoute(env: Env, input: PluginApiRequestInput): Promise<PluginApiResponse> {
  try {
    const ticket = queryValue(input.query, "ticket");
    const entry = ticket ? takeTicket(env, ticket) : null;
    if (!entry || entry.expiresAt <= env.now().getTime()) return refused();
    const userId = input.actor?.actorType === "user" ? input.actor.userId ?? input.actor.actorId : null;
    if (entry.userId !== userId || entry.companyId !== input.companyId) return refused();
    const who = await checkPerson(env, input.companyId, input.actor.actorType, userId);
    if (!who.ok) return refused();
    if (!modeAllowed(await readBrowserLiveSetting(env, input.companyId), entry.mode)) return refused();
    const control = entry.mode === "control" && entry.identity !== null;
    if (entry.mode === "control" && !control) return refused();
    // The record is part of the watch: no record, no stream. Identity and person only, never screen content.
    // A take-over stream comes back every 5 minutes (the proxy's socket lifetime): only the first is "started".
    const text = control
      ? `${takeoverReconnect(env, entry.identity!, who.userId) ? "Take-over stream reconnected" : "Take-over started"} by user ${who.userId} (identity ${entry.identity})`
      : `Watch live started by user ${who.userId}${entry.identity ? ` (identity ${entry.identity})` : ""}`;
    const recorded = await recordActivity(env.ctx, input.companyId, {
      key: `browser-live:${control ? "takeover" : "watch"}:${hashTicket(ticket!).slice(0, 32)}`,
      kind: "browser_live",
      at: env.now().toISOString(),
      text,
      href: "/cockpit",
      agentId: null,
    }).then(() => true, (error: unknown) => {
      env.ctx.logger.warn("Browser live watch not started: the activity record failed", { companyId: input.companyId, error: message(error) });
      return false;
    });
    if (!recorded) return refused();
    env.ctx.logger.info(control ? "Browser take-over stream started" : "Browser live watch started", { companyId: input.companyId, userId: who.userId, mode: entry.mode });
    if (control) noteTakeoverStream(env, entry.identity!, who.userId);
    // The identity matches the daemon's own rule (isBrowserIdentity), so it needs no escaping; core signs this exact path.
    const path = control
      ? `/stream?mode=control&identity=${entry.identity}`
      : entry.identity
        ? `/stream?mode=view&identity=${entry.identity}`
        : `/stream?mode=view`;
    return { websocket: { local: { socket: browserLiveSocket(), path } } };
  } catch (error) {
    env.ctx.logger.warn("Browser live route refused after an error", { error: message(error) });
    return refused();
  }
}

/** Per worker: identity -> the person whose take-over stream opened last, and when. Only for the activity text. */
const TAKEOVER_STREAMS = new WeakMap<object, Map<string, { userId: string; at: number }>>();
/** The daemon's longest lease (20 minutes) and a little. */
const TAKEOVER_MEMORY_MS = 21 * 60_000;
function takeoverStreams(env: Env) {
  let map = TAKEOVER_STREAMS.get(env.ctx);
  if (!map) TAKEOVER_STREAMS.set(env.ctx, (map = new Map()));
  return map;
}
function takeoverReconnect(env: Env, identity: string, userId: string): boolean {
  const last = takeoverStreams(env).get(identity);
  return !!last && last.userId === userId && env.now().getTime() - last.at < TAKEOVER_MEMORY_MS;
}
function noteTakeoverStream(env: Env, identity: string, userId: string): void {
  takeoverStreams(env).set(identity, { userId, at: env.now().getTime() });
}
/** Done, Stop or the setting ended the take-over: the next control stream for the identity is a new one. */
export function forgetTakeoverStream(env: Env, identity?: string): void {
  if (identity === undefined) takeoverStreams(env).clear();
  else takeoverStreams(env).delete(identity);
}

export interface BrowserLiveStatus {
  reachable: boolean;
  /** The daemon's `/status`, unchanged; null when it could not be read. */
  status: Record<string, unknown> | null;
  reason?: BrowserDaemonError["reason"];
}

/** Works at every setting (design 3): the drawer must always see what is live. */
export async function loadBrowserLiveStatus(env: Env, context: PluginPerformActionContext, readStatus = readBrowserDaemonStatus): Promise<BrowserLiveStatus> {
  const who = await checkPerson(env, context.companyId, context.actor.type, context.actor.userId);
  if (!who.ok) throw new CockpitError(who.reason);
  try {
    return { reachable: true, status: await readStatus() };
  } catch (error) {
    if (error instanceof BrowserDaemonError) return { reachable: false, status: null, reason: error.reason };
    throw error;
  }
}

export interface LiveSession {
  agentId: string;
  identity: string;
  issue: string | null;
}

/** An agent session with no command for this long is treated as ended (the daemon has no idle timer of its own). */
export const LIVE_SESSION_STALE_MS = 90_000;
/** Many tabs poll this; the daemon is asked at most once per window. */
export const LIVE_SESSIONS_CACHE_MS = 3_000;
const STATUS_CACHE = new WeakMap<object, { at: number; read: Promise<Record<string, unknown>> }>();

/** The daemon's whole `/status`, read at most once per window by every caller (the one reader). */
export function readStatusCached(env: Env, readStatus: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const now = env.now().getTime();
  let cached = STATUS_CACHE.get(env.ctx);
  if (!cached || now - cached.at >= LIVE_SESSIONS_CACHE_MS) {
    const read = readStatus();
    const entry = { at: now, read };
    cached = entry;
    STATUS_CACHE.set(env.ctx, entry);
    read.catch(() => { if (STATUS_CACHE.get(env.ctx) === entry) STATUS_CACHE.delete(env.ctx); });
  }
  return cached.read;
}

/**
 * Who has a live browser session in this company right now. A person who may not watch, a setting of `off`, a daemon
 * that is down or sends something unreadable all answer `{ sessions: [] }`: the chip simply hides. The answer holds
 * agent, identity and issue only; no ticket, path or screen content, and nothing is logged.
 */
export async function loadBrowserLiveSessions(env: Env, context: PluginPerformActionContext, readStatus = readBrowserDaemonStatus): Promise<{ sessions: LiveSession[] }> {
  const none = { sessions: [] as LiveSession[] };
  try {
    if ((await browserLiveFor(env, context)) === "off") return none;
    const now = env.now().getTime();
    const status = await readStatusCached(env, readStatus);
    const rows: unknown[] = Array.isArray(status.sessions) ? status.sessions : [];
    const sessions: LiveSession[] = [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      if (r.companyId !== context.companyId || typeof r.agentId !== "string" || !isBrowserIdentity(r.identity)) continue;
      if (typeof r.lastActiveAt !== "number" || now - r.lastActiveAt > LIVE_SESSION_STALE_MS) continue;
      sessions.push({ agentId: r.agentId, identity: r.identity, issue: typeof r.issue === "string" && r.issue.length <= 40 ? r.issue : null });
    }
    return { sessions };
  } catch {
    return none;
  }
}

export interface TaskBrowserLease {
  identity: string;
  state: "live" | "ended";
  mine: boolean;
  controlConnected: boolean;
  secondsLeft: number | null;
  reason: string | null;
}
export interface TaskBrowserState {
  visible: boolean;
  setting: BrowserLiveSetting;
  sessions: Array<{ agentId: string; identity: string }>;
  waiting: Array<{ identity: string; reason: string | null; at: string | null }>;
  lease: TaskBrowserLease | null;
}
const hiddenTaskState = (): TaskBrowserState => ({ visible: false, setting: "off", sessions: [], waiting: [], lease: null });

function leaseOf(value: unknown, userId: string): TaskBrowserLease | null {
  if (!value || typeof value !== "object") return null;
  const l = value as Record<string, unknown>;
  if (!isBrowserIdentity(l.identity)) return null;
  const mine = typeof l.userId === "string" && l.userId === userId;
  if (l.state === "live") {
    return { identity: l.identity, state: "live", mine, controlConnected: l.controlConnected === true, secondsLeft: typeof l.secondsLeft === "number" && Number.isFinite(l.secondsLeft) ? l.secondsLeft : null, reason: null };
  }
  // An ended lease stays until someone confirms it; a confirmed one is over.
  if (l.state === "ended" && l.confirmed !== true) {
    return { identity: l.identity, state: "ended", mine, controlConnected: false, secondsLeft: null, reason: typeof l.reason === "string" ? l.reason.slice(0, 80) : null };
  }
  return null;
}

/**
 * What the task's Live browser tab and chip show for one person and one task (PAR-16238 T2). The only place that
 * decides `visible`: the action and the tab-visibility handler both call it. Any failure answers hidden and empty.
 * No user id, ticket or path leaves the worker; `mine` is computed here.
 */
export async function taskBrowserState(env: Env, input: { companyId: string; userId: string; issueId: string }, readStatus = readBrowserDaemonStatus): Promise<TaskBrowserState> {
  try {
    const { companyId, userId, issueId } = input;
    if (!companyId || !userId || !issueId) return hiddenTaskState();
    const who = await checkPersonCached(env, companyId, "user", userId);
    if (!who.ok) return hiddenTaskState();
    const setting = await readBrowserLiveSetting(env, companyId);
    if (setting === "off") return hiddenTaskState();
    const issue = (await env.ctx.issues.get(issueId, companyId)) as (Issue & { conversationAgentId?: string | null }) | null;
    if (!issue || issue.companyId !== companyId) return hiddenTaskState();
    const identifier = typeof issue.identifier === "string" ? issue.identifier : null;
    const chatAgent = typeof issue.conversationAgentId === "string" && issue.conversationAgentId ? issue.conversationAgentId : null;
    const status = await readStatusCached(env, readStatus);
    const now = env.now().getTime();

    const sessions: TaskBrowserState["sessions"] = [];
    for (const row of Array.isArray(status.sessions) ? (status.sessions as unknown[]) : []) {
      if (!row || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      if (r.companyId !== companyId || typeof r.agentId !== "string" || !isBrowserIdentity(r.identity)) continue;
      if (typeof r.lastActiveAt !== "number" || now - r.lastActiveAt > LIVE_SESSION_STALE_MS) continue;
      if (!((identifier !== null && r.issue === identifier) || (chatAgent !== null && r.agentId === chatAgent))) continue;
      sessions.push({ agentId: r.agentId, identity: r.identity });
    }

    // Only rows Done would wake for this task (the same split Done uses).
    const waiting: TaskBrowserState["waiting"] = [];
    const mineWaiting = identifier === null ? [] : parseWaiting(status.waiting).filter((e) => e.issue === identifier);
    for (const identity of new Set(mineWaiting.map((e) => e.identity))) {
      const split = await splitWaiting(env, companyId, identity, mineWaiting);
      for (const { entry } of split.wake) if (entry.issue === identifier) waiting.push({ identity: entry.identity, reason: entry.reason, at: entry.at });
    }

    const lease = leaseOf(status.lease, userId);
    return { visible: true, setting, sessions, waiting, lease };
  } catch {
    return hiddenTaskState();
  }
}

/**
 * The tab-visibility answer: the person is positively a signed-in, unrestricted person, then the same state function.
 * The person is the kit's one reader's (PAR-16697 stage 5): system work and an unclassed run have none.
 */
export async function browserTabVisible(env: Env, params: Record<string, unknown>, context: { actor?: PluginActingPersonContext | null }): Promise<{ visible: boolean }> {
  try {
    const person = actingPersonOf(context?.actor);
    const userId = person?.userId ?? "";
    if (!person || person.restricted || userId === LOCAL_BOARD_USER_ID) return { visible: false };
    const companyId = typeof params.companyId === "string" ? params.companyId : "";
    const issueId = typeof params.issueId === "string" ? params.issueId : "";
    return { visible: (await taskBrowserState(env, { companyId, userId, issueId })).visible };
  } catch {
    return { visible: false };
  }
}

export function registerBrowserLive(env: Env, guard: AccessGuard): void {
  guard.action("browser.live.task", async (params, context) => {
    const who = await checkPersonCached(env, context.companyId, context.actor?.type, context.actor?.userId);
    if (!who.ok) throw new CockpitError(who.reason);
    const issueId = typeof params.issueId === "string" ? params.issueId : "";
    if (!issueId) throw new CockpitError("issueId is required");
    return taskBrowserState(env, { companyId: context.companyId!, userId: who.userId, issueId });
  });
  env.ctx.data.register("browser.live.tab-visible", (params, context) => browserTabVisible(env, params, context));
  guard.action("browser.live.ticket", async (params, context) => issueBrowserLiveTicket(env, params, context));
  guard.action("browser.live.sessions", async (_params, context) => loadBrowserLiveSessions(env, context));
  guard.action("browser.live.status", async (_params, context) => loadBrowserLiveStatus(env, context));
}

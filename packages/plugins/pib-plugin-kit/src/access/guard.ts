/**
 * The access guard (PAR-12578 plan, 4.4). Wraps the registration of a plugin's
 * actions and tools; it does not change what a handler does.
 *
 * Under the switch `off`, or with no row, every call goes to the handler with no
 * lookup beyond the one switch read. Under `report` and `enforce` the caller is
 * decided by these rules:
 *
 * | caller                                            | decision                          |
 * |---------------------------------------------------|-----------------------------------|
 * | no company on the call                            | signed-in person or system pass (the bridge only lets an instance admin call without one); else refused |
 * | system (the host itself)                          | pass                              |
 * | person: owner, admin, local board                 | pass                              |
 * | person: limited                                   | grant + table entry + scope rule  |
 * | agent                                             | by kind and people (table below)  |
 *
 * The acting person from the host (PAR-12608 4.10, H3). A core that sends
 * `onBehalfOfUserId` on the caller has already decided who the call works for
 * (a run's person, a long-lived key's person, a connection's person), so the
 * guard uses that person and never looks a run id up:
 *
 * | caller, host sent the fields                      | decision                          |
 * |---------------------------------------------------|-----------------------------------|
 * | person                                            | as above (his own id)             |
 * | `onBehalfOfRestricted` and no company row          | refused, even with the switch absent |
 * | `onBehalfOfRestricted`, any row (PAR-15255 3.4)    | decided as under `enforce`, whatever Setup's switch says |
 * | `linked` grant, resource not scopable             | refused, code `access_scope_not_scopable` |
 *
 * Without the fields (a core older than H3) everything stays as in the first table,
 * except for agents (below). The run lookup the guard made for such an agent is gone
 * (PAR-16697 stage 5): an agent the host sent no person for has none.
 *
 * Agent runs under `report` and `enforce` (PAR-16697 plan rev 4, "Target design" 4,
 * stage 3a): core sends the class of the run (`onBehalfOfKind`) and everyone on
 * the tasks it works on (`onBehalfOfPeople`), read at call time. These replace the
 * agent rows of both tables above, on tools, actions and routes alike:
 *
 * | agent call                                        | decision                          |
 * |---------------------------------------------------|-----------------------------------|
 * | entry flagged `CHANGES_ACCESS` (D1)               | refused, whatever the list        |
 * | kind `none`, or no kind sent (an older core)      | refused                           |
 * | a kind but no list sent                           | refused                           |
 * | empty list, kind `agent_service`                  | pass, scope `all`, logged (agent, origin, key) |
 * | empty list, kind `person`                         | refused                           |
 * | people on the list                                | each judged as his own call; all must pass |
 * | two of them limited (scope not `all`) on the key  | refused; one: his scope           |
 * | a members read fails                              | refused, `CANNOT_VERIFY_ACCESS`   |
 *
 * `onBehalfOfUserId` is not read for an agent any more; a person's own call is
 * judged as before and the flag does not apply to it. `off` is untouched; `report`
 * passes every call and reports what `enforce` would refuse.
 *
 * `enforce` answers a refusal (an action: the 200 refusal form; a tool: a tool
 * `error`; an API route: a 403 with the refusal form). `report` lets the call
 * through. Both report the refusal to Setup.
 *
 * API routes (4.4 "API routes", F26): the plugin registers each route with
 * `apiRoute(routeKey, handler)` and makes `handleApiRequest` its one
 * `onApiRequest`. The route caller is mapped to the form above (`routeCaller`).
 * Under `report` and `enforce` a route key with no `api:` table entry is refused
 * for every caller; under `off` it goes where it went before (the fallback, else
 * a 404). The guard also registers `access.me` (4.6, `./me.ts`) and, in every
 * plugin but Setup, the receiver of Setup's `access.updated` (4.2, `./receiver.ts`).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { PluginApiRequestInput, PluginApiResponse, PluginContext, PluginPerformActionContext, PluginToolDeclaration, ToolResult, ToolRunContext } from "@paperclipai/plugin-sdk";
import { BYPASS, OWN_WORK, decideAccess, permissionKey, type Access, type Decision, type PermissionAction } from "../permissions.js";
import { normalizeToolResult } from "../tool-result.js";
import { hostActingPerson, type HostActingPerson } from "./acting-person.js";
import { CANNOT_VERIFY_ACCESS, cachedAccessFor, noteAccessReceived } from "./cache.js";
import { ACCESS_ME_ACTION, allowedKeys, areaKeys, areasOf, type AccessMe } from "./me.js";
import { SETUP_PLUGIN } from "../setup.js";
import { onAccessReceived, registerAccessReceiver } from "./receiver.js";
import { permissionRefusal, refusalOf, type ActionRefusal } from "./refusal.js";
import { reportAccessRefusal } from "./report.js";
import { readAccessSwitch, type AccessMode, type AccessSwitchState } from "./switch.js";
import { LOCAL_BOARD_USER_ID } from "../cockpit.js";

type SwitchSource = AccessSwitchState["source"];

export const ADMIN_ONLY = "ADMIN_ONLY";
/** Open to every active member; the reason is written in the table. */
export interface AnyMemberEntry {
  anyMember: string;
}
export const ANY_MEMBER = (reason: string): AnyMemberEntry => ({ anyMember: reason });
/**
 * `scoped: true` only once the handler filters its records by the decision's companies (stages B, B2).
 * `changesAccess: true`: see `CHANGES_ACCESS`.
 */
export interface PermissionEntry {
  resource: string;
  action: PermissionAction;
  scoped?: true;
  changesAccess?: true;
}
/** `ADMIN_ONLY` with the access-change flag; written `CHANGES_ACCESS(ADMIN_ONLY)`. Judged as `ADMIN_ONLY`. */
export interface AdminOnlyEntry {
  adminOnly: true;
  changesAccess: true;
  /** PAR-17855: an agent run may pass under the named operator (`AccessGuardOptions.accessOperator`). */
  operatorApplies?: true;
}
export type AccessTableEntry = PermissionEntry | typeof ADMIN_ONLY | AdminOnlyEntry | AnyMemberEntry;

/**
 * Flags an entry that changes access: grants, members, the mode, keys (PAR-16697 D1). No agent run passes a
 * flagged entry, whoever is on its list and whatever its kind; only a person's own call can. A person's own call is
 * judged as without the flag.
 *
 * `{ operatorApplies: true }` (PAR-17855, admin-only form only): the one exception. With the guard option
 * `accessOperator`, an agent run passes when the run and the operator pass `operatorVerdict`; without it, as above.
 */
export function CHANGES_ACCESS(entry: typeof ADMIN_ONLY, mark?: { operatorApplies: true }): AdminOnlyEntry;
export function CHANGES_ACCESS(entry: PermissionEntry): PermissionEntry;
export function CHANGES_ACCESS(entry: typeof ADMIN_ONLY | PermissionEntry, mark?: { operatorApplies: true }): AdminOnlyEntry | PermissionEntry {
  if (entry !== ADMIN_ONLY) return Object.freeze({ ...entry, changesAccess: true as const });
  return Object.freeze({ adminOnly: true as const, changesAccess: true as const, ...(mark?.operatorApplies === true ? { operatorApplies: true as const } : {}) });
}

/** True for an entry flagged with `CHANGES_ACCESS`. */
export function isAccessChange(entry: AccessTableEntry | undefined): boolean {
  return typeof entry === "object" && "changesAccess" in entry && entry.changesAccess === true;
}

/** True for the admin-only access change marked `operatorApplies` (PAR-17855). */
export function isOperatorApplied(entry: AccessTableEntry | undefined): boolean {
  return isAccessChange(entry) && typeof entry === "object" && "operatorApplies" in entry && entry.operatorApplies === true && isAdminOnly(entry);
}

/**
 * The system origins the operator exception accepts (PAR-17855, the five core classes as `agent_service` today,
 * `heartbeat/causing-actor.ts`). Written out, not imported: a new core origin is refused here until it is reviewed.
 */
export const OPERATOR_ORIGINS: readonly string[] = Object.freeze(["routine_schedule", "blocked_issue_sweeper", "sla_watchdog_timer", "recovery_liveness", "plugin_job"]);

/** `ADMIN_ONLY`, flagged or not. */
export function isAdminOnly(entry: AccessTableEntry | undefined): entry is typeof ADMIN_ONLY | AdminOnlyEntry {
  return entry === ADMIN_ONLY || (typeof entry === "object" && "adminOnly" in entry && entry.adminOnly === true);
}
/** Keyed by action key, `api:<routeKey>` or `tool:<name>`. */
export type AccessTable = Readonly<Record<string, AccessTableEntry>>;

export interface AccessCaller {
  type: "user" | "agent" | "system";
  userId: string | null;
  agentId: string | null;
  runId: string | null;
  /** The acting person the host sent (H3); absent from a core older than H3. */
  onBehalfOf?: HostActingPerson;
}

export type AccessAllowed = Extract<Decision, { allowed: true }>;
const ALL: AccessAllowed = Object.freeze({ allowed: true, scope: "all" }) as AccessAllowed;

/** Handed to the handler. `decision` is a limit only under `enforce`; otherwise scope `all`. */
export interface AccessCheck {
  mode: AccessMode;
  caller: AccessCaller;
  decision: AccessAllowed;
  /** PAR-22316: the person whose own-companies limit (`linked`) this call carries; set with that decision only. */
  limitedUserId?: string;
  /** PAR-17855: set only under `enforce` when an agent run passed a marked entry; the operator on record. */
  operatorUserId?: string;
}

/**
 * The check of the guarded call in progress (PAR-16004, G12). Every guarded action, tool and API route handler runs
 * inside it, so code the handler starts (awaited or not) can tell whom the call works for: the kit `driveSave` sends
 * that person to the CRM. Outside a guarded call (events, jobs, `runDetached` work) there is none.
 */
const currentCheck = new AsyncLocalStorage<AccessCheck>();
export function currentAccessCheck(): AccessCheck | undefined {
  return currentCheck.getStore();
}

type Verdict = { ok: true; decision: AccessAllowed; userId?: string | null; operatorUserId?: string } | { ok: false; reason: string; userId: string | null; userIds?: readonly string[]; code?: string };

export type GuardedAction = (params: Record<string, unknown>, context: PluginPerformActionContext, check: AccessCheck) => Promise<unknown>;
export type GuardedTool = (params: unknown, run: ToolRunContext, check: AccessCheck) => Promise<ToolResult>;
type ToolDeclaration = Pick<PluginToolDeclaration, "displayName" | "description" | "parametersSchema">;
export type GuardedApiRoute = (input: PluginApiRequestInput, check: AccessCheck) => Promise<PluginApiResponse>;

export interface AccessGuard {
  readonly pluginKey: string;
  action(key: string, handler: GuardedAction): void;
  tool(name: string, declaration: ToolDeclaration, handler: GuardedTool): void;
  /** Registers the handler of one API route; its table key is `api:<routeKey>`. */
  apiRoute(routeKey: string, handler: GuardedApiRoute): void;
  /**
   * The plugin's `onApiRequest`. `fallback` gets a key with no registered handler
   * (today's behaviour, Billing's grant route); without one such a key answers 404.
   */
  handleApiRequest(input: PluginApiRequestInput, fallback?: GuardedApiRoute): Promise<PluginApiResponse>;
  /**
   * The guard's decision for `caller` on `key`, as if he had made that call (PAR-16004: the CRM's producer Drive save
   * route decides a producer's acting person as a `tool:drive_file_save` call). Refusals are reported like any other.
   */
  decide(companyId: string, key: string, caller: AccessCaller): Promise<{ check: AccessCheck } | { refused: string }>;
  /**
   * Keys registered through this guard (action keys, `api:<routeKey>`, `tool:<name>`),
   * for the registration check. The guard's own `access.me` is not one of them.
   */
  keys(): string[];
}

export interface AccessGuardOptions {
  pluginKey: string;
  table: AccessTable;
  /** Clock for the switch and the report, for tests. */
  now?: () => number;
  /**
   * The CRM companies this person manages (stage B, PAR-12581). When set, a `linked`
   * decision under `enforce` carries this list instead of the grant's `linkedCompanyIds`:
   * the CRM is the source of a person's own companies. A read that throws refuses the
   * call. The CRM answers from its own tables, the other plugins from their CRM copy
   * (`listManagedCrmCompanyIds`).
   */
  linkedCompanies?: (companyId: string, userId: string) => Promise<string[]>;
  /**
   * PAR-17855: the user id of the operator on record for an agent run on an entry marked `operatorApplies`, or null
   * when none applies (no setting, or this agent is not the seat the plugin lets apply it). Read on every such call;
   * a read that throws refuses. Without this option a marked entry refuses every agent run.
   */
  accessOperator?: (companyId: string, caller: AccessCaller) => Promise<string | null>;
}

const NO_PERSON = "The run of this call names no person";
const NO_RUN = "This agent call has no run, so the person it works for is unknown";
const NOT_OPEN = "This is not open to limited members";
const UNKNOWN_ROUTE = "This route is not in the plugin's access table";
const NO_ROW = "Your access is restricted, and this app has no access settings for this company yet";
const NO_CLASS = "This run could not be classed as system work or as a person's work";
const AGENT_CHANGES_ACCESS = "Only a person can change access, in his own session; an agent run cannot";
const PERSON_RUN_NO_PEOPLE = "This run works for a person, but names nobody";
const PEOPLE_NOT_SENT = "Cannot verify the people this run works for";
const TWO_LIMITS = "This run works for more than one person whose access to this is limited";
const OWN_COMPANIES = "Your access is limited to your own companies, and this is not yet limited that way";
const OPERATOR_ORIGIN = "An agent run may change access only as a person's work or as system work from this origin list; this run is system work from this origin, which is not on it";
const OPERATOR_UNSET = "No operator is set for agent access changes in this company, so only a person can do this";
const OPERATOR_LOCAL_BOARD = "The local board cannot be the operator for agent access changes";
const OPERATOR_NOT_ADMIN = "The operator for agent access changes is not an active owner or admin of this company";
const OPERATOR_NO_ROW = "Access changes by an agent run need this company's access settings to be read, and they were not";

/**
 * Set on every handler the guard registers, so the registration check (4.5,
 * `./testing.ts`) can tell a guarded registration from a direct one.
 */
export const GUARDED_HANDLER: unique symbol = Symbol.for("partnersinbiz.access.guarded-handler");
const guarded = <T extends object>(handler: T): T => Object.defineProperty(handler, GUARDED_HANDLER, { value: true });

/**
 * Test seam for the access test helper (4.5 items 4 to 6, `./testing.ts`), by
 * plugin key. Only that helper sets one, and only while it runs; with none set
 * the guard behaves exactly as without this seam.
 */
export interface GuardProbe {
  /** Answers instead of the plugin's handler when the guard lets a call through. */
  reached(key: string, check: AccessCheck): unknown;
  /** Keys the guard treats as missing from the table. */
  hidden: ReadonlySet<string>;
}
const PROBES = Symbol.for("partnersinbiz.access.guard-probes");
export function guardProbes(): Map<string, GuardProbe> {
  const g = globalThis as { [PROBES]?: Map<string, GuardProbe> };
  return (g[PROBES] ??= new Map());
}

export function permissionOf(entry: AccessTableEntry | undefined): string | null {
  if (entry === undefined) return null;
  if (isAdminOnly(entry)) return ADMIN_ONLY;
  return "anyMember" in entry ? "ANY_MEMBER" : permissionKey(entry.resource, entry.action);
}

/** What a verified person may do with one table entry, with the scope rule. */
export function judgeAccess(access: Access, entry: AccessTableEntry | undefined): Verdict {
  if (access.bypass) return { ok: true, decision: ALL };
  if (access.reason) return { ok: false, reason: access.reason, userId: access.userId };
  if (entry === undefined || isAdminOnly(entry)) {
    return { ok: false, reason: entry ? "Only an owner or admin can do this" : NOT_OPEN, userId: access.userId };
  }
  if ("anyMember" in entry) return { ok: true, decision: ALL };
  const d = decideAccess(access, entry.resource, entry.action);
  if (!d.allowed) return { ok: false, reason: d.reason, userId: access.userId, ...(d.code ? { code: d.code } : {}) };
  if (d.scope === "linked" && entry.scoped !== true) return { ok: false, reason: OWN_COMPANIES, userId: access.userId };
  return { ok: true, decision: d };
}

/**
 * An action caller in the guard's form (F3). Like the sdk's worker host, an
 * unknown or missing actor type is the host itself (`system`): the host always
 * sends the actor it authenticated, and a caller cannot set it.
 */
export function actionCaller(context: PluginPerformActionContext | undefined): AccessCaller {
  const a = context?.actor;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const type = a?.type === "agent" || a?.type === "user" ? a.type : "system";
  return withHostPerson({ type, userId: str(a?.userId), agentId: str(a?.agentId), runId: str(a?.runId) }, a);
}

/** Adds the host's acting person when the host sent one (never to `system`: the host itself has none). */
function withHostPerson(caller: AccessCaller, raw: Parameters<typeof hostActingPerson>[0]): AccessCaller {
  const host = caller.type === "system" ? null : hostActingPerson(raw);
  return host ? { ...caller, onBehalfOf: host } : caller;
}

/**
 * An API route caller in the guard's form (F26: the route says `actorType`).
 * Core only sends a person or an agent here, so there is no `system` route
 * caller: anything else is a person nobody signed in as, and is refused. An
 * agent's person always comes from its run, never from the request.
 */
export function routeCaller(actor: Partial<PluginApiRequestInput["actor"]> | null | undefined): AccessCaller {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  if (actor?.actorType === "agent") return withHostPerson({ type: "agent", userId: null, agentId: str(actor.agentId), runId: str(actor.runId) }, actor);
  if (actor?.actorType === "user") return withHostPerson({ type: "user", userId: str(actor.userId) ?? str(actor.actorId), agentId: null, runId: str(actor.runId) }, actor);
  return { type: "user", userId: null, agentId: null, runId: null };
}

/** A refused API route: 403 with the refusal form, so a page `fetch` does not read it as data. */
export const routeRefusal = (reason: string, code?: string): PluginApiResponse => ({ status: 403, body: code ? refusalOf({ code, message: reason }) : permissionRefusal(reason) });

/**
 * The tool refusal text (PAR-19884). A run carries everyone on its tasks, not only the person it works for: when
 * someone else on that list is the one refused, the text names him (user id), so nobody reads it as the run's own
 * person (an owner) being limited. The fix then is the other person's access, or an owner taking the task over.
 * `OWN_COMPANIES` is the exception (PAR-23029): the tool has no own-companies form, so no setting helps.
 */
export function toolRefusalText(r: { refused: string; userId?: string | null; userIds?: readonly string[] }, caller: AccessCaller): string {
  const runPerson = caller.onBehalfOf?.userId ?? null;
  if (r.userIds && r.userIds.length > 1) {
    return `Access refused: more than one person on this run's tasks has limited access (users ${r.userIds.join(", ")}) (${r.refused}). An owner can take the task over to remove them from it, or change their access in Setup under People.`;
  }
  const other = Boolean(r.userId && caller.onBehalfOf?.people && r.userId !== runPerson);
  if (r.refused === OWN_COMPANIES) {
    return other
      ? `Access refused: another person on this run's tasks (user ${r.userId}) is limited to their own companies, and this tool does not support that yet. It needs a plugin change. An owner can take the task over to remove him from it.`
      : "Access refused: the person this run works for is limited to their own companies, and this tool does not support that yet. It needs a plugin change.";
  }
  if (other) {
    return `Access refused: another person on this run's tasks (user ${r.userId}) may not do this (${r.refused}). An owner can take the task over to remove him from it, or change his access in Setup under People.`;
  }
  return `Access refused: the person this run works for may not do this (${r.refused}). An owner can change it in Setup under People.`;
}

/**
 * The text of a refusal made after the guard, because the call is limited to a person's own companies (PAR-22316).
 * When that person is not the run's own person, it names him and the way out (`toolRefusalText`); otherwise (his own
 * run, a person's own call, no limit) it is `plain`. `reason` must not say whether a record exists or whose it is.
 */
export function ownCompanyRefusalText(reason: string, check: AccessCheck | null | undefined, plain = `Access refused: ${reason}.`): string {
  const userId = check?.limitedUserId;
  const caller = check?.caller;
  if (!userId || caller?.type !== "agent" || !caller.onBehalfOf?.people || userId === caller.onBehalfOf.userId) return plain;
  return toolRefusalText({ refused: reason, userId }, caller);
}

export const toolCaller = (run: ToolRunContext): AccessCaller =>
  withHostPerson({ type: "agent", userId: null, agentId: run?.agentId || null, runId: run?.runId || null }, run);

export function createAccessGuard(ctx: PluginContext, options: AccessGuardOptions): AccessGuard {
  const { pluginKey, table } = options;
  const registered = new Set<string>();
  const routes = new Map<string, GuardedApiRoute>();
  const areas = areasOf(pluginKey);
  const probe = () => guardProbes().get(pluginKey);
  onAccessReceived(ctx, (companyId) => noteAccessReceived(ctx, companyId));
  // Every guarded plugin keeps its copy of Setup's row (4.2; PAR-15008: no plugin called
  // this itself, so nothing ever confirmed). Setup is the source: it reads `access_settings`
  // and counts itself confirmed, so it runs no receiver.
  if (pluginKey !== SETUP_PLUGIN) registerAccessReceiver(ctx, pluginKey);

  /** The caller's access, or why it has none (`unverified`: a read failed). */
  async function accessOf(companyId: string, caller: AccessCaller): Promise<{ access: Access } | { reason: string; userId: string | null; unverified: boolean }> {
    if (caller.type === "system") return { access: BYPASS };
    let userId = caller.userId;
    const host = caller.onBehalfOf;
    if (host?.userId) {
      // H3: core computed the person (and checked a run a long-lived key names, H5); no run lookup.
      userId = host.userId;
    } else if (caller.type === "agent") {
      // No person from the host. Stage 5 (PAR-16697): the kit no longer looks the run up in core's run table for a
      // core older than H3; such a call has no person and is refused.
      return { reason: caller.runId ? NO_PERSON : NO_RUN, userId: null, unverified: false };
    }
    if (!userId) return { reason: "Sign in to continue", userId: null, unverified: false };
    return { access: await cachedAccessFor(ctx, companyId, userId) };
  }

  /**
   * An agent run (PAR-16697 plan rev 4, "Target design" 4): judged by the kind core classed it as and by everyone
   * on its tasks, never by one person alone. A flagged entry is refused whatever the list (D1). Every person must pass;
   * two people limited to their own companies on this key are refused; one carries his scope, as for his own call.
   */
  async function agentVerdict(companyId: string, key: string, entry: AccessTableEntry | undefined, caller: AccessCaller, mode: AccessMode, source: SwitchSource): Promise<Verdict> {
    if (isAccessChange(entry)) {
      if (!isOperatorApplied(entry) || !options.accessOperator) return { ok: false, reason: AGENT_CHANGES_ACCESS, userId: null };
      return operatorVerdict(companyId, key, entry, caller, mode, source);
    }
    const host = caller.onBehalfOf;
    if (host?.kind !== "person" && host?.kind !== "agent_service") return { ok: false, reason: NO_CLASS, userId: null };
    if (!host.people) return { ok: false, reason: PEOPLE_NOT_SENT, userId: null };
    if (host.people.length === 0) {
      if (host.kind === "person") return { ok: false, reason: PERSON_RUN_NO_PEOPLE, userId: null };
      ctx.logger?.info("Access: system work passed", { pluginKey, companyId, agentId: caller.agentId, runId: caller.runId, origin: host.origin ?? null, key, mode });
      return { ok: true, decision: ALL, userId: null };
    }
    let limited: Extract<Verdict, { ok: true }> | null = null;
    // Everyone limited on this key, so the refusal can name each (PAR-22316). Two or more are refused whatever follows.
    const limitedIds: string[] = [];
    const twoLimits = (): Verdict => ({ ok: false, reason: TWO_LIMITS, userId: limitedIds[1]!, userIds: [...limitedIds] });
    for (const userId of host.people) {
      let verdict: Verdict;
      try {
        verdict = judgeAccess(await cachedAccessFor(ctx, companyId, userId), entry);
      } catch (error) {
        if (limitedIds.length > 1) return twoLimits();
        throw error;
      }
      if (!verdict.ok) {
        if (limitedIds.length > 1) continue;
        return verdict;
      }
      if (verdict.decision.scope === "all") continue;
      limitedIds.push(userId);
      limited = { ...verdict, userId };
    }
    if (limitedIds.length > 1) return twoLimits();
    return limited ?? { ok: true, decision: ALL, userId: null };
  }

  /**
   * PAR-17855 (plan rev 2, "Target design" 1): an agent run on the entry marked `operatorApplies`, with the plugin's
   * `accessOperator` set. In order: a person's work, or system work from `OPERATOR_ORIGINS`; everyone on its tasks an
   * active owner or admin (the entry is admin-only, so the people loop judges exactly that); the switch read from a
   * real row; the operator named, not the local board, and an active owner or admin. A read that throws refuses
   * (the caller's `try`).
   */
  async function operatorVerdict(companyId: string, key: string, entry: AccessTableEntry | undefined, caller: AccessCaller, mode: AccessMode, source: SwitchSource): Promise<Verdict> {
    const host = caller.onBehalfOf;
    if (host?.kind !== "person" && host?.kind !== "agent_service") return { ok: false, reason: NO_CLASS, userId: null };
    if (host.kind === "agent_service" && !OPERATOR_ORIGINS.includes(host.origin ?? "")) return { ok: false, reason: OPERATOR_ORIGIN, userId: null };
    if (!host.people) return { ok: false, reason: PEOPLE_NOT_SENT, userId: null };
    if (host.people.length === 0 && host.kind === "person") return { ok: false, reason: PERSON_RUN_NO_PEOPLE, userId: null };
    for (const userId of host.people) {
      const verdict = judgeAccess(await cachedAccessFor(ctx, companyId, userId), entry);
      if (!verdict.ok) return verdict;
    }
    if (source !== "row") return { ok: false, reason: OPERATOR_NO_ROW, userId: null };
    const operatorUserId = (await options.accessOperator!(companyId, caller))?.trim() || null;
    if (!operatorUserId) return { ok: false, reason: OPERATOR_UNSET, userId: null };
    if (operatorUserId === LOCAL_BOARD_USER_ID) return { ok: false, reason: OPERATOR_LOCAL_BOARD, userId: null };
    const operator = await cachedAccessFor(ctx, companyId, operatorUserId);
    if (!operator.bypass) return { ok: false, reason: operator.reason === CANNOT_VERIFY_ACCESS ? CANNOT_VERIFY_ACCESS : OPERATOR_NOT_ADMIN, userId: operatorUserId };
    ctx.logger?.info("Access: an agent run changed access under the operator", { pluginKey, companyId, agentId: caller.agentId, runId: caller.runId, origin: host.origin ?? null, operatorUserId, key, mode });
    return { ok: true, decision: ALL, userId: null, operatorUserId };
  }

  async function verdictFor(companyId: string, key: string, entry: AccessTableEntry | undefined, caller: AccessCaller, mode: AccessMode, source: SwitchSource): Promise<Verdict> {
    if (caller.type === "agent") return agentVerdict(companyId, key, entry, caller, mode, source);
    const a = await accessOf(companyId, caller);
    if (!("access" in a)) return { ok: false, reason: a.reason, userId: a.userId };
    const verdict = judgeAccess(a.access, entry);
    return verdict.ok ? { ...verdict, userId: a.access.userId } : verdict;
  }

  /**
   * Under `enforce`, a `linked` decision gets the person's companies from the plugin's resolver (stage B). The
   * own-work marker comes only from his grant (PAR-20716): a resolver id equal to `OWN_WORK` is dropped, and the
   * grant's marker is kept as `ownWork: true`.
   */
  async function withLinkedCompanies(companyId: string, verdict: Extract<Verdict, { ok: true }>): Promise<Verdict> {
    const resolve = options.linkedCompanies;
    if (!resolve || verdict.decision.scope !== "linked") return verdict;
    if (!verdict.userId) return { ok: false, reason: CANNOT_VERIFY_ACCESS, userId: null };
    const ownWork = verdict.decision.ownWork === true;
    try {
      const ids = [...new Set(await resolve(companyId, verdict.userId))].filter((id) => typeof id === "string" && id !== "" && id !== OWN_WORK);
      const decision = ownWork ? { allowed: true, scope: "linked", companyIds: ids, ownWork: true } : { allowed: true, scope: "linked", companyIds: ids };
      return { ...verdict, decision: Object.freeze(decision) as AccessAllowed };
    } catch {
      return { ok: false, reason: CANNOT_VERIFY_ACCESS, userId: verdict.userId };
    }
  }

  /**
   * The decision for one call: `refused` means answer the refusal with that reason.
   * `strictKey` (API routes): a key with no table entry is refused under `report` too.
   */
  async function check(companyId: string | null, key: string, caller: AccessCaller, strictKey = false): Promise<{ check: AccessCheck } | { refused: string; code?: string; userId?: string | null; userIds?: readonly string[] }> {
    if (!companyId) {
      // Only an instance admin reaches an action with no company (the bridge checks it); there is no switch to read.
      const admin = caller.type === "system" || (caller.type === "user" && caller.userId !== null);
      return admin ? { check: { mode: "off", caller, decision: ALL } } : { refused: "This call names no company" };
    }
    const { mode: switchMode, source } = await readAccessSwitch(ctx, companyId, pluginKey, { now: options.now });
    // PAR-15255 3.4 (G6): a person core restricts (flagged, company on `enforce`) is decided by his grant whatever Setup's switch says.
    const restricted = caller.onBehalfOf?.restricted === true;
    if (switchMode === "off") {
      if (!restricted) return { check: { mode: switchMode, caller, decision: ALL } };
      if (source === "absent") {
        // H3: core enforces this person's restriction, and this plugin has no row to decide by.
        const userId = caller.onBehalfOf!.userId;
        await reportAccessRefusal(ctx, "enforce", { companyId, pluginKey, userId, key, permission: null, viaAgentId: caller.type === "agent" ? caller.agentId : null }, { now: options.now });
        return { refused: NO_ROW };
      }
    }
    const mode: AccessMode = restricted ? "enforce" : switchMode;
    const entry = Object.hasOwn(table, key) && !probe()?.hidden.has(key) ? table[key] : undefined;
    const viaAgentId = caller.type === "agent" ? caller.agentId : null;
    if (strictKey && entry === undefined) {
      await reportAccessRefusal(ctx, mode, { companyId, pluginKey, userId: caller.userId, key, permission: null, viaAgentId }, { now: options.now });
      return { refused: UNKNOWN_ROUTE };
    }
    let verdict: Verdict;
    try {
      verdict = await verdictFor(companyId, key, entry, caller, mode, source);
    } catch {
      verdict = { ok: false, reason: CANNOT_VERIFY_ACCESS, userId: caller.userId };
    }
    // Only `enforce` hands a limit to the handler, so only then is the list read.
    if (verdict.ok && mode === "enforce") verdict = await withLinkedCompanies(companyId, verdict);
    if (verdict.ok) {
      // PAR-17855: only `enforce` names the operator; under `report` the call passes as before, with none.
      const operator = mode === "enforce" && verdict.operatorUserId ? { operatorUserId: verdict.operatorUserId } : {};
      const limitedBy = mode === "enforce" && verdict.decision.scope === "linked" && verdict.userId ? { limitedUserId: verdict.userId } : {};
      return { check: { mode, caller, decision: mode === "enforce" ? verdict.decision : ALL, ...limitedBy, ...operator } };
    }
    await reportAccessRefusal(ctx, mode, { companyId, pluginKey, userId: verdict.userId, key, permission: permissionOf(entry), viaAgentId }, { now: options.now });
    return mode === "enforce" ? { refused: verdict.reason, userId: verdict.userId, ...(verdict.userIds ? { userIds: verdict.userIds } : {}), ...(verdict.code ? { code: verdict.code } : {}) } : { check: { mode, caller, decision: ALL } };
  }

  /** `access.me` for one caller. A read that failed keeps the page open: the guard still refuses behind it. */
  async function accessMe(companyId: string | null, caller: AccessCaller): Promise<AccessMe | ActionRefusal> {
    const every = () => areaKeys(areas);
    if (!companyId) {
      const admin = caller.type === "system" || (caller.type === "user" && caller.userId !== null);
      return admin ? { mode: "off", open: true, permissions: every() } : permissionRefusal("This call names no company");
    }
    const { mode, source } = await readAccessSwitch(ctx, companyId, pluginKey, { now: options.now });
    const restricted = caller.onBehalfOf?.restricted === true;
    if (mode === "off" && source === "absent" && restricted) return { mode, open: false, permissions: [] };
    if (mode !== "enforce" && !restricted) return { mode, open: true, permissions: every() };
    let a: Awaited<ReturnType<typeof accessOf>>;
    try {
      a = await accessOf(companyId, caller);
    } catch {
      a = { reason: CANNOT_VERIFY_ACCESS, userId: null, unverified: true };
    }
    if (!("access" in a)) return { mode: "enforce", open: a.unverified, permissions: [] };
    if (a.access.reason === CANNOT_VERIFY_ACCESS) return { mode: "enforce", open: true, permissions: [] };
    // PAR-21448: a plugin with no areas (Live) has only ANY_MEMBER rows, so it opens as the guard does for them:
    // owners, admins and any active member; a non-member (his access carries a reason) stays closed.
    if (areas.length === 0) return { mode: "enforce", open: a.access.bypass || !a.access.reason, permissions: [] };
    const permissions = allowedKeys(a.access, areas);
    return { mode: "enforce", open: permissions.length > 0, permissions };
  }

  ctx.actions.register(
    ACCESS_ME_ACTION,
    guarded(async (_params, context) => accessMe(context?.companyId ?? context?.actor?.companyId ?? null, actionCaller(context))),
  );

  return {
    pluginKey,
    action(key, handler) {
      registered.add(key);
      ctx.actions.register(
        key,
        guarded(async (params: Record<string, unknown>, context: PluginPerformActionContext): Promise<unknown | ActionRefusal> => {
          const companyId = context?.companyId ?? context?.actor?.companyId ?? null;
          const r = await check(companyId, key, actionCaller(context));
          if ("refused" in r) return r.code ? refusalOf({ code: r.code, message: r.refused }) : permissionRefusal(r.refused);
          const p = probe();
          return p ? p.reached(key, r.check) : currentCheck.run(r.check, () => handler(params, context, r.check));
        }),
      );
    },
    tool(name, declaration, handler) {
      const key = `tool:${name}`;
      registered.add(key);
      ctx.tools.register(
        name,
        declaration,
        guarded(async (params: unknown, run: ToolRunContext) => {
          const r = await check(run?.companyId || null, key, toolCaller(run));
          if ("refused" in r) return normalizeToolResult({ error: toolRefusalText(r, toolCaller(run)) });
          const p = probe();
          return p ? (p.reached(key, r.check) as ToolResult) : currentCheck.run(r.check, () => handler(params, run, r.check));
        }),
      );
    },
    apiRoute(routeKey, handler) {
      registered.add(`api:${routeKey}`);
      routes.set(routeKey, handler);
    },
    async handleApiRequest(input, fallback) {
      const companyId = typeof input?.companyId === "string" && input.companyId.trim() ? input.companyId : null;
      // Core answers 400 before a route without a company reaches the plugin; this is the fail-closed backstop.
      if (!companyId) return routeRefusal("This call names no company");
      const r = await check(companyId, `api:${input.routeKey}`, routeCaller(input.actor), true);
      if ("refused" in r) return routeRefusal(r.refused, r.code);
      const handler = routes.get(input.routeKey) ?? fallback;
      const p = probe();
      if (p && handler) return p.reached(`api:${input.routeKey}`, r.check) as PluginApiResponse;
      return handler ? currentCheck.run(r.check, () => handler(input, r.check)) : { status: 404, body: { error: "Unknown route" } };
    },
    decide: (companyId, key, caller) => check(companyId, key, caller),
    keys: () => [...registered],
  };
}

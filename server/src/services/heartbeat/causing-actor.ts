import { and, eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import type { MemberRestrictionMode } from "@paperclipai/shared";
import { honestPersonRuleFor } from "../member-restriction/honest-person.js";
import { memberRestrictionKillSwitchOn, memberRestrictionUnavailable } from "../member-restriction/resolver.js";

/**
 * The causing actor of a wake: who led to an agent's run (PAR-12608 4.7).
 *
 * Every wake names one: the acting user, the acting agent and its run, or a
 * system origin when no person's request leads to the call (timers, sweepers,
 * events). The field is required on the wake options, so a call site that
 * forgets it does not compile. The acting run is always taken from the
 * signed-in actor by the server, never from a request body.
 */
export type ClassedWakeCausingActor =
  | { type: "user"; userId: string }
  | { type: "agent"; agentId: string; runId: string | null }
  | SystemCausingActor;

/**
 * What a wake call passes. A system wake always names its origin: the legacy
 * literal `"system"` (no origin) was removed in PAR-17144 and no longer
 * compiles.
 */
export type WakeCausingActor = ClassedWakeCausingActor;

/**
 * Every system origin a wake can name (PAR-16697 stage 1, closed union). Each
 * one is decided below: it gives `agent_service` or it is refused (`none`).
 */
export const SYSTEM_WAKE_ORIGINS = [
  "routine_schedule",
  "blocked_issue_sweeper",
  "sla_watchdog_timer",
  "recovery_liveness",
  "plugin_job",
  "unattributed",
  "approval_decided",
  "plugin_request",
  "plugin_session_message",
  "unblock_request",
  "mail_channel",
  "connection_intent",
  "interaction_resolved",
  "chat_completion",
  "tool_action_decided",
  "decision_decided",
] as const;
export type SystemWakeOrigin = (typeof SYSTEM_WAKE_ORIGINS)[number];

/**
 * The one list of origins whose system wakes run as `agent_service` (plan
 * "Target design" 1, rule 6). A new origin is `none` until a reviewed change
 * adds it here.
 */
export const AGENT_SERVICE_WAKE_ORIGINS = [
  "routine_schedule",
  "blocked_issue_sweeper",
  "sla_watchdog_timer",
  "recovery_liveness",
  "plugin_job",
] as const satisfies readonly SystemWakeOrigin[];

/**
 * Origins that are refused (`none`): a fallback with no named origin, and the
 * fallback of each site the PAR-16710 census marks as possibly person-caused.
 * Since stage 1b (PAR-17088) those sites pass the user or the acting run and
 * use the origin only when core has neither (`plugin_request`: the plugin
 * named an actor core could not verify).
 */
export const REFUSED_WAKE_ORIGINS = [
  "unattributed",
  "approval_decided",
  "plugin_request",
  "plugin_session_message",
  "unblock_request",
  "mail_channel",
  "connection_intent",
  "interaction_resolved",
  "chat_completion",
  "tool_action_decided",
  "decision_decided",
] as const satisfies readonly SystemWakeOrigin[];

// Build-time check: an origin in neither list fails the typecheck until
// someone decides it (structural test of plan "Verification" stage 1).
type UndecidedWakeOrigin = Exclude<
  SystemWakeOrigin,
  (typeof AGENT_SERVICE_WAKE_ORIGINS)[number] | (typeof REFUSED_WAKE_ORIGINS)[number]
>;
export const EVERY_WAKE_ORIGIN_DECIDED: [UndecidedWakeOrigin] extends [never] ? true : UndecidedWakeOrigin = true;

export type SystemCausingActor = { type: "system"; origin: SystemWakeOrigin };

/** The causing actor of a wake no person's request leads to, with its origin. */
export function systemCausingActor<O extends SystemWakeOrigin>(origin: O): { type: "system"; origin: O } {
  return { type: "system", origin };
}

export function isSystemWakeOrigin(value: unknown): value is SystemWakeOrigin {
  return typeof value === "string" && (SYSTEM_WAKE_ORIGINS as readonly string[]).includes(value);
}

export function isAgentServiceWakeOrigin(value: unknown): boolean {
  return typeof value === "string" && (AGENT_SERVICE_WAKE_ORIGINS as readonly string[]).includes(value);
}

/** The signed-in actor of a request (the shape `getActorInfo` returns). */
export interface CausingRequestActor {
  actorType: "user" | "agent";
  actorId: string;
  agentId?: string | null;
  runId?: string | null;
  /** How the actor signed in; only `agent_jwt` (the run's own token) proves `runId`. */
  actorSource: string;
}

/**
 * The cause of a wake a request leads to. An agent names its run only when
 * its own run token proved it (`provenActorRunId`, PAR-17662): a long-lived
 * key's run header is not proof, so that wake names no run.
 */
export function wakeCausingActorFromActor(actor: CausingRequestActor): ClassedWakeCausingActor {
  if (actor.actorType === "user") return { type: "user", userId: actor.actorId };
  const runId = actor.actorSource === "agent_jwt" ? actor.runId?.trim() || null : null;
  return { type: "agent", agentId: actor.agentId ?? actor.actorId, runId };
}

/**
 * A causing actor from the generic `{ actorType, actorId }` shape services pass
 * around. Without a user or agent the wake is system work of the caller's
 * named origin (PAR-16697 stage 1: the caller decides, no default).
 */
export function wakeCausingActorFromActorRef(
  actor: { actorType?: string | null; actorId?: string | null; runId?: string | null } | null | undefined,
  systemOrigin: SystemWakeOrigin,
): ClassedWakeCausingActor {
  if (actor?.actorId && actor.actorType === "user") return { type: "user", userId: actor.actorId };
  if (actor?.actorId && actor.actorType === "agent") return { type: "agent", agentId: actor.actorId, runId: actor.runId ?? null };
  return systemCausingActor(systemOrigin);
}

function matchesNonSystemActor(
  candidate: ClassedWakeCausingActor | null,
  fromColumns: ClassedWakeCausingActor,
): candidate is Exclude<ClassedWakeCausingActor, SystemCausingActor> {
  if (!candidate || candidate.type === "system" || fromColumns.type === "system") return false;
  if (candidate.type !== fromColumns.type) return false;
  return (candidate.type === "user" ? candidate.userId : candidate.agentId) ===
    (fromColumns.type === "user" ? fromColumns.userId : fromColumns.agentId);
}

/**
 * The causing actor of a stored wake request that is replayed. A wake stored
 * by the previous version carries only the optional requestedBy columns; when
 * they are empty the wake runs as system work, which is never restricted. The
 * stored wake context (server-written) may carry the H1 stamp (`wakeCausingActor`)
 * and/or the server-written `wakeCause`; whichever matches the requestedBy
 * columns (with `wakeCausingActor` taking precedence) is kept, so a causing run
 * survives deferred-wake replay even when rule H does not bind a member.
 * A system wake keeps the origin of its stored wake cause, else `unattributed`.
 */
export function wakeCausingActorFromStoredWake(
  wake: {
    requestedByActorType?: string | null;
    requestedByActorId?: string | null;
  },
  storedContext?: Record<string, unknown> | null,
): ClassedWakeCausingActor {
  const storedCause = readWakeCause(storedContext);
  const fromColumns = wakeCausingActorFromActorRef({
    actorType: wake.requestedByActorType,
    actorId: wake.requestedByActorId,
  }, storedCause?.type === "system" ? storedCause.origin : "unattributed");
  const stamped = readStampedWakeCausingActor(storedContext);
  if (matchesNonSystemActor(stamped, fromColumns)) return stamped;
  if (matchesNonSystemActor(storedCause, fromColumns)) return storedCause;
  return fromColumns;
}

/**
 * Wake-context key of the H1 stamp (PAR-12608 4.10). The server writes it only
 * when the causing person is bound by rule group H, so a company on `off` keeps
 * today's context byte for byte. A value from a caller's context is never kept.
 */
export const WAKE_CAUSING_ACTOR_CONTEXT_KEY = "wakeCausingActor";

/**
 * Wake-context key of the wake cause (PAR-16697 stage 1): the causing actor of
 * every wake, with the origin of a system wake, written by the server whether
 * or not H binds the person. Run start classes the plugin caller from it. A
 * value from a caller's context is never kept.
 */
export const WAKE_CAUSE_CONTEXT_KEY = "wakeCause";

/**
 * Wake-context key of the other causing runs (PAR-22389): the agent runs whose
 * wake folded into this one and that are not its wake cause. Written by the
 * server only. Classing and the reader at call time treat them as causing
 * runs; `runWorksFor` does not read them. A value from a caller's context is
 * never kept.
 */
export const WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY = "wakeOtherCausingRunIds";

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function readStampedWakeCausingActor(
  context: Record<string, unknown> | null | undefined,
): ClassedWakeCausingActor | null {
  const value = context?.[WAKE_CAUSING_ACTOR_CONTEXT_KEY];
  if (!value || typeof value !== "object") return null;
  const actor = value as Record<string, unknown>;
  if (actor.type === "user" && nonEmpty(actor.userId)) return { type: "user", userId: actor.userId };
  if (actor.type === "agent" && nonEmpty(actor.agentId)) {
    return { type: "agent", agentId: actor.agentId, runId: nonEmpty(actor.runId) ? actor.runId : null };
  }
  return null;
}

/** The server-written wake cause of a context, or null when absent or malformed. */
export function readWakeCause(context: Record<string, unknown> | null | undefined): ClassedWakeCausingActor | null {
  const value = context?.[WAKE_CAUSE_CONTEXT_KEY];
  if (!value || typeof value !== "object") return null;
  const actor = value as Record<string, unknown>;
  if (actor.type === "system") return isSystemWakeOrigin(actor.origin) ? systemCausingActor(actor.origin) : null;
  return readStampedWakeCausingActor({ [WAKE_CAUSING_ACTOR_CONTEXT_KEY]: value });
}

/** The other causing runs of a context (PAR-22389); malformed entries are ignored. */
export function readOtherCausingRunIds(context: Record<string, unknown> | null | undefined): string[] {
  const value = context?.[WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY];
  return Array.isArray(value) ? [...new Set(value.filter(nonEmpty))] : [];
}

/** Every causing run a server-written context names: its wake cause's run and the other ones. */
export function causingRunIdsOfContext(context: Record<string, unknown> | null | undefined): string[] {
  const cause = readWakeCause(context);
  return [...new Set([
    ...readOtherCausingRunIds(context),
    ...(cause?.type === "agent" && cause.runId ? [cause.runId] : []),
  ])];
}

/** Replace the other causing runs of a context: `runIds` without the run of the cause it keeps. */
export function setOtherCausingRunIds(
  context: Record<string, unknown>,
  cause: WakeCausingActor | null,
  runIds: readonly string[],
): void {
  const others = [...new Set(runIds)].filter((id) => !(cause?.type === "agent" && cause.runId === id));
  if (others.length > 0) context[WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY] = others;
  else delete context[WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY];
}

const WAKE_CAUSE_RANK = { system: 0, agent: 1, user: 2 } as const;

/**
 * The wake cause a coalesced context keeps (PAR-16697 stage 1): a person's
 * cause never turns into an agent's or into system work, and an agent's never
 * into system work. Equal rank takes the later wake. A malformed or missing
 * value counts as no cause.
 */
export function coalescedWakeCause(
  existing: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown> | null | undefined,
): ClassedWakeCausingActor | null {
  const kept = readWakeCause(existing);
  const next = readWakeCause(incoming);
  if (!kept) return next;
  if (!next) return kept;
  return WAKE_CAUSE_RANK[next.type] >= WAKE_CAUSE_RANK[kept.type] ? next : kept;
}

export interface CausingPerson {
  personId: string;
  mode: Exclude<MemberRestrictionMode, "off">;
}

/**
 * The person bound by H who caused a wake: the acting user, or the person the
 * acting run works for (read from the run row, scoped to its agent and
 * company). Null for a system wake, a run with no person, an agent with no run, or a
 * person H does not bind. A failed read throws 503 `MEMBER_RESTRICTION_UNAVAILABLE`.
 */
export async function causingPersonFor(
  db: Db,
  companyId: string,
  causingActor: WakeCausingActor | null | undefined,
): Promise<CausingPerson | null> {
  const actor = causingActor ?? null;
  if (!actor || actor.type === "system" || memberRestrictionKillSwitchOn()) return null;
  let personId: string | null = actor.type === "user" ? actor.userId : null;
  if (actor.type === "agent" && actor.runId) {
    const runId = actor.runId;
    const run = await db
      .select({ responsibleUserId: heartbeatRuns.responsibleUserId })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, actor.agentId), eq(heartbeatRuns.id, runId)))
      .then((rows) => rows[0] ?? null)
      .catch((error: unknown) => { throw memberRestrictionUnavailable(error); });
    personId = run?.responsibleUserId ?? null;
  }
  if (!personId) return null;
  const rule = await honestPersonRuleFor(db, personId, companyId);
  if (!rule.bound || rule.mode === "off") return null;
  return { personId, mode: rule.mode };
}

/**
 * Replace any H1 stamp and wake cause in a new wake's context with the
 * server's own: the wake cause always (PAR-16697 stage 1), the H1 stamp only
 * when the causing person is bound by H. `causingRunIds` are the causing runs of
 * the stored wake this one replays (PAR-22389); a new wake has none.
 */
export async function stampWakeCausingActor(
  db: Db,
  companyId: string,
  contexts: Array<Record<string, unknown>>,
  causingActor: WakeCausingActor | null | undefined,
  causingRunIds: readonly string[] = [],
): Promise<void> {
  const actor = causingActor ?? null;
  for (const context of contexts) {
    delete context[WAKE_CAUSING_ACTOR_CONTEXT_KEY];
    delete context[WAKE_CAUSE_CONTEXT_KEY];
    setOtherCausingRunIds(context, actor, causingRunIds);
  }
  if (!actor) return;
  for (const context of contexts) context[WAKE_CAUSE_CONTEXT_KEY] = { ...actor };
  if (actor.type === "system" || !(await causingPersonFor(db, companyId, actor))) return;
  for (const context of contexts) context[WAKE_CAUSING_ACTOR_CONTEXT_KEY] = { ...actor };
}

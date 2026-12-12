import { and, desc, eq, ne } from "drizzle-orm";
import { agentTaskSessions, agentWakeupRequests, heartbeatRuns, runIdentityContexts, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import {
  isAgentServiceWakeOrigin,
  isSystemWakeOrigin,
  readWakeCause,
  wakeCausingActorFromStoredWake,
  type SystemWakeOrigin,
  type ClassedWakeCausingActor,
} from "./heartbeat/causing-actor.js";
import { loadIssuePeopleChain } from "./issue-hierarchy.js";
import { LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH } from "./trust-preset-resolver.js";

/**
 * The plugin caller of a run (PAR-16697 stage 1, plan "Target design" 1): who
 * a plugin call made by the run works for. Core classes it once per identity
 * context revision, in the transaction that writes the row, and stores it on
 * the row. It never changes the run's person in core.
 */
export const PLUGIN_CALLER_KINDS = ["person", "agent_service", "none"] as const;
export type PluginCallerKind = (typeof PLUGIN_CALLER_KINDS)[number];

export interface PluginCallerClass {
  kind: PluginCallerKind;
  /** The person of a `person` class; null for every other kind. */
  userId: string | null;
  /** The system origin the class came from, when one did; null otherwise. */
  origin: SystemWakeOrigin | null;
}

/**
 * The classing version written with every new identity row (PAR-16697 stage
 * 1c). Version 2 links the run to its tasks in the classing transaction (stage
 * 1b); the reader gives `none` for a row with an older or no version.
 */
export const PLUGIN_CALLER_VERSION = 2;

/** The identity cause core writes when no source named a person (run-preparation). */
export const COMPANY_DEFAULT_IDENTITY_CAUSE = "company_default";

const NONE: PluginCallerClass = { kind: "none", userId: null, origin: null };
const RETRY_CHAIN_MAX_DEPTH = 16;
const PROVIDER_LIMIT_WAIT_ERROR_CODE = "provider_limit_wait";

type Reader = Pick<Db, "select" | "execute">;

function person(userId: string | null | undefined): PluginCallerClass {
  return userId ? { kind: "person", userId, origin: null } : NONE;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isPluginCallerKind(value: unknown): value is PluginCallerKind {
  return typeof value === "string" && (PLUGIN_CALLER_KINDS as readonly string[]).includes(value);
}

/** A stored row's class; a row written before the classification is `none`. */
export function storedPluginCallerClass(row: {
  pluginCallerKind?: string | null;
  pluginCallerUserId?: string | null;
  pluginCallerOrigin?: string | null;
} | null | undefined): PluginCallerClass {
  if (!row || !isPluginCallerKind(row.pluginCallerKind)) return NONE;
  const origin = isSystemWakeOrigin(row.pluginCallerOrigin) ? row.pluginCallerOrigin : null;
  if (row.pluginCallerKind === "person") return row.pluginCallerUserId ? { ...person(row.pluginCallerUserId), origin } : NONE;
  return { kind: row.pluginCallerKind, userId: null, origin };
}

/** The class on a run's active identity context, read with the run's company (and agent, when given). */
async function classOfRun(
  executor: Reader,
  companyId: string,
  runId: string,
  agentId?: string,
): Promise<PluginCallerClass> {
  if (!isUuidLike(runId)) return NONE;
  const [row] = await executor
    .select({
      pluginCallerKind: runIdentityContexts.pluginCallerKind,
      pluginCallerUserId: runIdentityContexts.pluginCallerUserId,
      pluginCallerOrigin: runIdentityContexts.pluginCallerOrigin,
    })
    .from(heartbeatRuns)
    .innerJoin(runIdentityContexts, and(
      eq(runIdentityContexts.id, heartbeatRuns.activeIdentityContextId),
      eq(runIdentityContexts.companyId, heartbeatRuns.companyId),
      eq(runIdentityContexts.runId, heartbeatRuns.id),
    ))
    .where(and(
      eq(heartbeatRuns.id, runId),
      eq(heartbeatRuns.companyId, companyId),
      ...(agentId ? [eq(heartbeatRuns.agentId, agentId)] : []),
    ));
  return storedPluginCallerClass(row);
}

function taskIdOf(run: { nativeIssueId: string | null; issueId: string | null; contextSnapshot: Record<string, unknown> | null }) {
  const id = run.nativeIssueId ?? run.issueId ?? nonEmpty(run.contextSnapshot?.issueId) ?? nonEmpty(run.contextSnapshot?.taskId);
  return id && isUuidLike(id) ? id : null;
}

/**
 * The causing actor of the wake that started the run: the server's wake cause
 * in the run context. A user named by the run's own wake request is kept even
 * when the stamp says otherwise, so a merged person's wake never turns into
 * system work. Without either, the stored-wake reading (`unattributed`).
 */
export async function wakeCauseOfRun(
  executor: Reader,
  run: { id: string; companyId: string; agentId: string; wakeupRequestId: string | null; contextSnapshot: Record<string, unknown> | null },
): Promise<ClassedWakeCausingActor> {
  const [wake] = run.wakeupRequestId
    ? await executor
        .select({
          requestedByActorType: agentWakeupRequests.requestedByActorType,
          requestedByActorId: agentWakeupRequests.requestedByActorId,
        })
        .from(agentWakeupRequests)
        .where(and(
          eq(agentWakeupRequests.id, run.wakeupRequestId),
          eq(agentWakeupRequests.companyId, run.companyId),
          eq(agentWakeupRequests.agentId, run.agentId),
        ))
    : [];
  const requestedUser = wake?.requestedByActorType === "user" ? nonEmpty(wake.requestedByActorId) : null;
  if (requestedUser) return { type: "user", userId: requestedUser };
  return readWakeCause(run.contextSnapshot) ?? wakeCausingActorFromStoredWake(wake ?? {}, run.contextSnapshot);
}

/**
 * Class the plugin caller of one identity context revision, first rule that
 * matches (plan "Target design" 1):
 *
 * 1. The context names a person (cause other than `company_default`).
 * 2. A user caused the wake, whether or not rule H binds him.
 * 3. A retry copies the retried run's class; otherwise the task or an
 *    ancestor created by a user, nearest first.
 * 4. The agent's last run on this task was a person run: that person.
 * 5. An agent caused the wake: the causing run's class (same company and
 *    agent); no run id, or no such run, is `none`.
 * 6. A system wake: `agent_service` only for an origin in
 *    `AGENT_SERVICE_WAKE_ORIGINS`, else `none`.
 *
 * The run is read by its id and company together, and the agent comes from
 * the run row only. A run that is not found is `none`.
 */
/**
 * The class of the run a retry replaces (rule 3). When the retried run wrote
 * an active identity context, copy its stored class verbatim (including `none`
 * or a pre-classing row). When it was deferred before `initializeRunIdentity`
 * could run (`provider_limit_wait`), classify the deferred run itself (walking
 * any chained deferrals) so `provider_limit_retry` preserves the original
 * `person` or `agent_service` class instead of falling back to `none`.
 */
async function classOfRetriedRun(
  executor: Reader,
  companyId: string,
  retryOfRunId: string,
  visited: Set<string>,
): Promise<PluginCallerClass> {
  if (!isUuidLike(retryOfRunId) || visited.has(retryOfRunId) || visited.size >= RETRY_CHAIN_MAX_DEPTH) {
    return NONE;
  }
  const [retried] = await executor
    .select({
      id: heartbeatRuns.id,
      activeIdentityContextId: heartbeatRuns.activeIdentityContextId,
      errorCode: heartbeatRuns.errorCode,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, retryOfRunId), eq(heartbeatRuns.companyId, companyId)));
  if (!retried) return NONE;
  if (retried.activeIdentityContextId) return classOfRun(executor, companyId, retried.id);
  if (retried.errorCode === PROVIDER_LIMIT_WAIT_ERROR_CODE) {
    return classifyPluginCallerInternal(
      executor,
      {
        companyId,
        runId: retried.id,
        cause: COMPANY_DEFAULT_IDENTITY_CAUSE,
        responsibleUserId: null,
      },
      visited,
    );
  }
  return NONE;
}

export async function classifyPluginCaller(
  executor: Reader,
  input: { companyId: string; runId: string; cause: string; responsibleUserId: string | null },
): Promise<PluginCallerClass> {
  return classifyPluginCallerInternal(executor, input, new Set<string>());
}

async function classifyPluginCallerInternal(
  executor: Reader,
  input: { companyId: string; runId: string; cause: string; responsibleUserId: string | null },
  visited: Set<string>,
): Promise<PluginCallerClass> {
  if (!isUuidLike(input.runId) || visited.has(input.runId)) return NONE;
  visited.add(input.runId);
  const [run] = await executor
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      wakeupRequestId: heartbeatRuns.wakeupRequestId,
      retryOfRunId: heartbeatRuns.retryOfRunId,
      issueId: heartbeatRuns.issueId,
      nativeIssueId: heartbeatRuns.nativeIssueId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
  if (!run) return NONE;
  const context = (run.contextSnapshot ?? null) as Record<string, unknown> | null;

  // 1. Core named a person.
  if (input.cause !== COMPANY_DEFAULT_IDENTITY_CAUSE) return person(input.responsibleUserId);

  // 2. A user caused the wake.
  const cause = await wakeCauseOfRun(executor, { ...run, contextSnapshot: context });
  if (cause.type === "user") return person(cause.userId);

  // 3. A retry copies the retried run; otherwise the task's nearest creator.
  const retryOfRunId = run.retryOfRunId ?? nonEmpty(context?.retryOfRunId);
  if (retryOfRunId) return classOfRetriedRun(executor, input.companyId, retryOfRunId, visited);
  const taskId = taskIdOf({ ...run, contextSnapshot: context });
  if (taskId) {
    const chain = await loadIssuePeopleChain(executor, input.companyId, taskId, LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH);
    const creator = chain.map((row) => nonEmpty(row.createdByUserId)).find(Boolean);
    if (creator) return person(creator);
  }

  // 4. The agent's last run on this task was a person run.
  const taskKey = nonEmpty(context?.taskKey) ?? nonEmpty(context?.taskId) ?? taskId;
  if (taskKey) {
    const [session] = await executor
      .select({ lastRunId: agentTaskSessions.lastRunId })
      .from(agentTaskSessions)
      .where(and(
        eq(agentTaskSessions.companyId, input.companyId),
        eq(agentTaskSessions.agentId, run.agentId),
        eq(agentTaskSessions.taskKey, taskKey),
        ne(agentTaskSessions.lastRunId, run.id),
      ))
      .orderBy(desc(agentTaskSessions.updatedAt))
      .limit(1);
    if (session?.lastRunId) {
      const last = await classOfRun(executor, input.companyId, session.lastRunId, run.agentId);
      if (last.kind === "person") return last;
    }
  }

  // 5. An agent caused the wake: copy the causing run (same company, same agent).
  if (cause.type === "agent") {
    return cause.runId ? classOfRun(executor, input.companyId, cause.runId, cause.agentId) : NONE;
  }

  // 6. System wake: only a listed origin is agent service.
  return isAgentServiceWakeOrigin(cause.origin)
    ? { kind: "agent_service", userId: null, origin: cause.origin }
    : { kind: "none", userId: null, origin: cause.origin };
}

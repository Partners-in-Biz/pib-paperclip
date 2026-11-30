import { and, eq, gte, isNull, lte, sql } from "drizzle-orm";
import { agentWakeupRequests } from "@paperclipai/db";

/**
 * PAR-15471: bounded reclaim and stale-cleanup predicates for orphaned
 * `deferred_issue_execution` wake-ups whose issue no longer holds an active
 * execution lock or live run.
 *
 * Specialized deferred handlers (`task_retry`, `queuedCommentInterrupt`,
 * `chat-inbound:`, explicit `executionWait.recoveryActionId`, pause-lifted
 * receipts, and stranded comment/interaction/dependency queues) keep ownership
 * of their rows. Anything left parked past the settle window with no active
 * lock is either replayed once through ordinary admission (bounded by
 * `ORPHAN_DEFERRED_MAX_ATTEMPTS`) or cancelled when its task has finished,
 * been reassigned, or was superseded by a later run.
 */
export const ORPHAN_DEFERRED_MIN_AGE_MS = 10 * 60_000;
export const ORPHAN_DEFERRED_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const ORPHAN_DEFERRED_STALE_CANCEL_AGE_MS = 24 * 60 * 60_000;
export const ORPHAN_DEFERRED_RETRY_COOLDOWN_MS = 60_000;
export const ORPHAN_DEFERRED_MAX_ATTEMPTS = 6;

const orphanDeferredBaseSql = () =>
  and(
    eq(agentWakeupRequests.status, "deferred_issue_execution"),
    isNull(agentWakeupRequests.runId),
    sql`coalesce(${agentWakeupRequests.reason}, '') <> 'task_retry'`,
    sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is null`,
    sql`coalesce(${agentWakeupRequests.idempotencyKey}, '') not like 'chat-inbound:%'`,
    sql`${agentWakeupRequests.payload}->'executionWait'->>'recoveryActionId' is null`,
    sql`coalesce(${agentWakeupRequests.payload}->'executionWait'->>'reason', '') in ('execution_recovery', 'agent.not_invokable', '')`,
    sql`${agentWakeupRequests.payload}->>'issueId' is not null`,
  );

/**
 * Matches an orphaned `deferred_issue_execution` wake that still targets an
 * open task assigned to an invokable agent, with no active execution lock or
 * live run, after the settle window has elapsed.
 */
export function orphanDeferredLiveCandidateSql(now: Date = new Date()) {
  const minAgeCutoff = new Date(now.getTime() - ORPHAN_DEFERRED_MIN_AGE_MS);
  const maxAgeCutoff = new Date(now.getTime() - ORPHAN_DEFERRED_MAX_AGE_MS);
  return and(
    orphanDeferredBaseSql(),
    lte(agentWakeupRequests.createdAt, minAgeCutoff),
    gte(agentWakeupRequests.createdAt, maxAgeCutoff),
    sql`exists (
      select 1 from companies c
      where c.id = ${agentWakeupRequests.companyId}
        and c.status = 'active'
    )`,
    sql`exists (
      select 1 from agents a
      where a.id = ${agentWakeupRequests.agentId}
        and a.status not in ('paused', 'terminated', 'pending_approval', 'error')
    )`,
    sql`exists (
      select 1 from issues i
      where i.company_id = ${agentWakeupRequests.companyId}
        and i.id::text = ${agentWakeupRequests.payload}->>'issueId'
        and i.execution_run_id is null
        and i.hidden_at is null
        and i.assignee_user_id is null
        and i.assignee_agent_id = ${agentWakeupRequests.agentId}
        and (
          i.status in ('todo', 'in_progress', 'in_review')
          or (i.status = 'blocked' and ${agentWakeupRequests.requestedByActorType} = 'user')
        )
    )`,
    sql`not exists (
      select 1 from heartbeat_runs live_issue_run
      where live_issue_run.company_id = ${agentWakeupRequests.companyId}
        and (
          live_issue_run.context_snapshot->>'issueId' = ${agentWakeupRequests.payload}->>'issueId'
          or live_issue_run.native_issue_id::text = ${agentWakeupRequests.payload}->>'issueId'
        )
        and live_issue_run.status in ('queued', 'running', 'scheduled_retry')
    )`,
  );
}

/**
 * Matches a stale `deferred_issue_execution` wake older than 24 h whose task
 * is finished (`done` / `cancelled`), reassigned away from this agent, or
 * deleted, and has no active execution lock or live run.
 */
export function orphanDeferredStaleCandidateSql(now: Date = new Date()) {
  const staleCutoff = new Date(now.getTime() - ORPHAN_DEFERRED_STALE_CANCEL_AGE_MS);
  return and(
    orphanDeferredBaseSql(),
    lte(agentWakeupRequests.createdAt, staleCutoff),
    sql`not exists (
      select 1 from issues i
      where i.company_id = ${agentWakeupRequests.companyId}
        and i.id::text = ${agentWakeupRequests.payload}->>'issueId'
        and i.status not in ('done', 'cancelled')
        and i.assignee_agent_id = ${agentWakeupRequests.agentId}
    )`,
    sql`not exists (
      select 1 from issues locked_issue
      where locked_issue.company_id = ${agentWakeupRequests.companyId}
        and locked_issue.id::text = ${agentWakeupRequests.payload}->>'issueId'
        and locked_issue.execution_run_id is not null
    )`,
    sql`not exists (
      select 1 from heartbeat_runs live_issue_run
      where live_issue_run.company_id = ${agentWakeupRequests.companyId}
        and (
          live_issue_run.context_snapshot->>'issueId' = ${agentWakeupRequests.payload}->>'issueId'
          or live_issue_run.native_issue_id::text = ${agentWakeupRequests.payload}->>'issueId'
        )
        and live_issue_run.status in ('queued', 'running', 'scheduled_retry')
    )`,
  );
}

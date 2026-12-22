import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, agentWakeupRequests, companies, heartbeatRuns, issues } from "@paperclipai/db";
import { isAgentInvokable } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { logActivity } from "./activity-log.js";
import { systemCausingActor } from "./heartbeat/causing-actor.js";
import type { IssueAssignmentWakeupDeps } from "./issue-assignment-wakeup.js";
import { CANCELLED_BLOCKERS_WAKE_ACTOR_ID, CANCELLED_BLOCKERS_WAKE_REASON } from "./issue-wake-guards.js";
import { issueService } from "./issues.js";

export const CANCELLED_BLOCKER_SWEEP_MIN_AGE_MS = 30 * 60 * 1000;
export const CANCELLED_BLOCKER_SWEEP_MAX_PER_TICK = 50;
/** How soon an overdue task the sweep had to leave alone (busy, paused agent) is looked at again. */
export const CANCELLED_BLOCKER_SWEEP_RETRY_MS = 5 * 60 * 1000;
/** How soon a wake the queue refused (run cap, pause hold) is tried again, also when the hold ends sooner. */
export const CANCELLED_BLOCKER_SWEEP_REFUSED_RETRY_MS = 24 * 60 * 60 * 1000;
export const CANCELLED_BLOCKERS_NOTICE_ACTION = "issue.cancelled_blockers_notified";
const WAKEABLE_AGENT_STATUSES = new Set(["idle", "active", "running"]);

/** One key per task and set of cancelled blockers; the wake row that carries it is the repeat guard. */
export function cancelledBlockersWakeKey(issueId: string, blockerIssueIds: readonly string[]) {
  const digest = createHash("sha256").update([...blockerIssueIds].sort().join(",")).digest("hex").slice(0, 32);
  return `cancelled-blockers:${issueId}:${digest}`;
}

/**
 * PAR-22607: only a done blocker clears a dependency, so a `todo` task held only
 * by cancelled blockers can never start and every ordinary wake is refused. This
 * wakes its assignee once per set of cancelled blockers to remove the link,
 * replace it, or close the task. It never changes the link itself.
 */
export function cancelledBlockerSweep(db: Db, heartbeat: IssueAssignmentWakeupDeps) {
  const issuesSvc = issueService(db);

  /** Held tasks not yet notified for their current blockers, with the time each is due. */
  async function listPending() {
    // The hold starts when the last blocker closed or the last link was added.
    const heldSince = sql<string>`(
      select max(greatest(r.created_at, case b.status
        when 'cancelled' then coalesce(b.cancelled_at, b.updated_at)
        else coalesce(b.completed_at, b.updated_at) end))
      from issue_relations r join issues b on b.id = r.issue_id
      where r.company_id = "issues"."company_id" and r.related_issue_id = "issues"."id" and r.type = 'blocks')`;
    const hasBlocker = (condition: ReturnType<typeof sql>) => sql`exists (
      select 1 from issue_relations r join issues b on b.id = r.issue_id
      where r.company_id = "issues"."company_id" and r.related_issue_id = "issues"."id" and r.type = 'blocks'
        and ${condition})`;
    const rows = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        identifier: issues.identifier,
        assigneeAgentId: issues.assigneeAgentId,
        executionRunId: issues.executionRunId,
        heldSince,
      })
      .from(issues)
      .innerJoin(companies, eq(companies.id, issues.companyId))
      .where(
        and(
          eq(companies.status, "active"),
          eq(issues.status, "todo"),
          isNull(issues.hiddenAt),
          isNull(issues.assigneeUserId),
          isNotNull(issues.assigneeAgentId),
          hasBlocker(sql`b.status = 'cancelled'`),
          sql`not ${hasBlocker(sql`b.status not in ('done', 'cancelled')`)}`,
        ),
      );
    if (rows.length === 0) return [];

    const candidates = [];
    for (const companyId of new Set(rows.map((row) => row.companyId))) {
      const held = rows.filter((row) => row.companyId === companyId);
      const readiness = await issuesSvc.listDependencyReadiness(companyId, held.map((row) => row.id));
      for (const row of held) {
        const state = readiness.get(row.id);
        // A done blocker still copying its workspace back is a live blocker.
        if (!state || state.unresolvedBlockerCount === 0 || state.pendingFinalizeBlockerIssueIds.length > 0) continue;
        const blockerIssueIds = [...state.unresolvedBlockerIssueIds].sort();
        candidates.push({ ...row, blockerIssueIds, wakeKey: cancelledBlockersWakeKey(row.id, blockerIssueIds) });
      }
    }
    if (candidates.length === 0) return [];

    // The wake rows are the durable repeat guard. An accepted wake is never sent
    // again; a refused one (run cap, pause hold) is tried again a day later.
    const sent = await db
      .select({
        key: agentWakeupRequests.idempotencyKey,
        accepted: sql<boolean>`bool_or(${agentWakeupRequests.status} <> 'skipped')`,
        lastAt: sql<string>`max(${agentWakeupRequests.updatedAt})`,
      })
      .from(agentWakeupRequests)
      .where(
        and(
          inArray(agentWakeupRequests.companyId, [...new Set(candidates.map((row) => row.companyId))]),
          inArray(agentWakeupRequests.idempotencyKey, candidates.map((row) => row.wakeKey)),
          eq(agentWakeupRequests.requestedByActorId, CANCELLED_BLOCKERS_WAKE_ACTOR_ID),
        ),
      )
      .groupBy(agentWakeupRequests.idempotencyKey);
    const sentByKey = new Map(sent.map((row) => [row.key, row]));
    return candidates
      .filter((row) => !sentByKey.get(row.wakeKey)?.accepted)
      .map((row) => {
        const refused = sentByKey.get(row.wakeKey);
        const dueAt = Math.max(
          new Date(row.heldSince).getTime() + CANCELLED_BLOCKER_SWEEP_MIN_AGE_MS,
          refused ? new Date(refused.lastAt).getTime() + CANCELLED_BLOCKER_SWEEP_REFUSED_RETRY_MS : 0,
        );
        return { ...row, dueAt };
      })
      .sort((a, b) => a.dueAt - b.dueAt);
  }

  async function hasActiveRun(companyId: string, issueId: string) {
    const [row] = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  async function sweep(now = new Date()) {
    const due = (await listPending()).filter((row) => row.dueAt <= now.getTime());
    let woken = 0;
    let skipped = 0;
    if (due.length === 0) return { checked: 0, woken, skipped };

    const agentRows = await db
      .select({ id: agents.id, companyId: agents.companyId, name: agents.name, status: agents.status, reportsTo: agents.reportsTo })
      .from(agents)
      .where(inArray(agents.companyId, [...new Set(due.map((row) => row.companyId))]));

    for (const row of due) {
      if (woken >= CANCELLED_BLOCKER_SWEEP_MAX_PER_TICK) break;
      try {
        const agent = agentRows.find((a) => a.id === row.assigneeAgentId && a.companyId === row.companyId);
        if (
          !agent ||
          row.executionRunId ||
          !WAKEABLE_AGENT_STATUSES.has(agent.status) ||
          !isAgentInvokable({ agent, agents: agentRows.filter((a) => a.companyId === row.companyId) }) ||
          (await hasActiveRun(row.companyId, row.id))
        ) {
          skipped += 1;
          continue;
        }
        // The queue rechecks status, assignee and blockers under the issue lock.
        const run = await heartbeat.wakeup(agent.id, {
          causingActor: systemCausingActor("blocked_issue_sweeper"),
          source: "automation",
          triggerDetail: "system",
          reason: CANCELLED_BLOCKERS_WAKE_REASON,
          idempotencyKey: row.wakeKey,
          // A coalesced refusal is stored under the queue's own key, which hides it from listPending.
          allowRunCoalescing: false,
          requestedByActorType: "system",
          requestedByActorId: CANCELLED_BLOCKERS_WAKE_ACTOR_ID,
          payload: { issueId: row.id, cancelledBlockerIssueIds: row.blockerIssueIds },
          contextSnapshot: {
            issueId: row.id,
            taskId: row.id,
            wakeReason: CANCELLED_BLOCKERS_WAKE_REASON,
            source: CANCELLED_BLOCKERS_WAKE_ACTOR_ID,
          },
        });
        if (!run) {
          skipped += 1;
          continue;
        }
        woken += 1;
        await logActivity(db, {
          companyId: row.companyId,
          actorType: "system",
          actorId: CANCELLED_BLOCKERS_WAKE_ACTOR_ID,
          action: CANCELLED_BLOCKERS_NOTICE_ACTION,
          entityType: "issue",
          entityId: row.id,
          issueId: row.id,
          details: {
            identifier: row.identifier,
            assigneeAgentId: agent.id,
            cancelledBlockerIssueIds: row.blockerIssueIds,
          },
        });
      } catch (err) {
        logger.error({ err, issueId: row.id }, "cancelled blocker sweep failed for issue");
      }
    }
    return { checked: due.length, woken, skipped };
  }

  /** When the sweep next has work, or null when no task waits on it (issues.ts re-arms the queue). */
  async function nextDueAt(now = new Date()) {
    const [first] = await listPending();
    if (!first) return null;
    return first.dueAt > now.getTime() ? first.dueAt : now.getTime() + CANCELLED_BLOCKER_SWEEP_RETRY_MS;
  }

  return { sweep, nextDueAt };
}

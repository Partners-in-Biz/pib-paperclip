import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createHeartbeatQueue } from "./queue.js";
import { WAKE_CAUSE_CONTEXT_KEY, WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY } from "./causing-actor.js";
import { createHeartbeatQueueTestDependencies as callbacks } from "../../__tests__/helpers/heartbeat-queue.js";
import { withQueuedCommentIdsInWakePayload } from "../issue-queued-comment-queue.js";
import { createHeartbeatRunControl } from "./run-control.js";
import { callbacks as runControlCallbacks } from "./__tests__/run-control-fixtures.js";
import { ORPHAN_DEFERRED_MIN_AGE_MS, ORPHAN_DEFERRED_STALE_CANCEL_AGE_MS } from "./orphan-deferred-wakeup.js";

describe("reclaimOrphanedDeferredWakeups (PAR-15471)", () => {
  let db: Db;
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const external = resolveExternalTestDatabaseUrl("PAPERCLIP_HEARTBEAT_QUEUE_TEST_DATABASE_URL");
    if (external) {
      db = createDb(external);
      return;
    }
    const embedded = await startEmbeddedPostgresTestDatabase("orphan-deferred-");
    db = createDb(embedded.connectionString);
    cleanup = embedded.cleanup;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await cleanup?.();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
  });

  async function seedFixture(opts?: {
    issueStatus?: "todo" | "in_progress" | "in_review" | "blocked" | "done" | "cancelled";
    agentStatus?: "idle" | "paused" | "terminated";
    withExecutionLock?: boolean;
  }) {
    const companyId = randomUUID();
    const userId = `orphan-user-${randomUUID()}`;
    await db.insert(authUsers).values({
      id: userId,
      name: "Orphan Test Owner",
      email: `${userId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companies).values({
      id: companyId,
      name: `Orphan Co ${companyId.slice(0, 6)}`,
      issuePrefix: `OR${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: userId,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalId: userId,
      principalType: "user",
      status: "active",
      membershipRole: "owner",
    });
    const [agent] = await db.insert(agents).values({
      companyId,
      name: "Worker Agent",
      adapterType: "process",
      status: opts?.agentStatus ?? "idle",
      adapterConfig: { command: process.execPath, args: ["-e", "console.log('ok')"] },
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Orphaned deferred wake test issue",
      status: opts?.issueStatus ?? "todo",
      assigneeAgentId: agent.id,
    }).returning();

    let lockRunId: string | null = null;
    if (opts?.withExecutionLock) {
      const [lockRun] = await db.insert(heartbeatRuns).values({
        companyId,
        agentId: agent.id,
        issueId: issue.id,
        status: "running",
        responsibleUserId: userId,
        contextSnapshot: { issueId: issue.id },
      }).returning();
      lockRunId = lockRun.id;
      await db.update(issues).set({ executionRunId: lockRun.id }).where(eq(issues.id, issue.id));
    }

    const deps = callbacks(db);
    deps.getAgent.mockImplementation(async (id: string) => {
      const [row] = await db.select().from(agents).where(eq(agents.id, id));
      return row ?? null;
    });
    deps.getAgentInvokability.mockImplementation(async (row) => {
      if (!row) {
        return { invokable: false, reason: "missing", message: "Agent missing", details: {}, invalidOrgChain: false };
      }
      if (row.status === "paused" || row.status === "terminated" || row.status === "pending_approval") {
        return {
          invokable: false,
          reason: row.status,
          message: `Agent status is ${row.status}`,
          details: { status: row.status },
          invalidOrgChain: false,
        };
      }
      return { invokable: true };
    });
    deps.instanceSettings.getExperimental.mockResolvedValue({
      enableIsolatedWorkspaces: false,
      enableIsolatedWorkspacesByDefault: false,
    } as never);
    deps.issuesSvc.getDependencyReadiness.mockResolvedValue({
      isDependencyReady: true,
      blockingIssueIds: [],
      unresolvedBlockerCount: 0,
    } as never);
    const queue = createHeartbeatQueue(db, deps);
    return { companyId, userId, agent, issue, lockRunId, queue, deps };
  }

  it("reclaims an aged orphaned deferred_issue_execution wake with no execution lock and marks the old row coalesced", async () => {
    const f = await seedFixture();
    const agedAt = new Date(Date.now() - ORPHAN_DEFERRED_MIN_AGE_MS - 60_000);
    const [orphan] = await db.insert(agentWakeupRequests).values({
      companyId: f.companyId,
      agentId: f.agent.id,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      requestedByActorId: f.agent.id,
      payload: {
        issueId: f.issue.id,
        executionWait: { reason: "agent.not_invokable", recoveryActionId: null },
        _paperclipWakeContext: { issueId: f.issue.id, wakeReason: "issue_assigned" },
      },
      createdAt: agedAt,
      requestedAt: agedAt,
      updatedAt: agedAt,
    }).returning();

    await f.queue.resumeDeferredExecutionReceipts({ companyId: f.companyId });

    const [updated] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, orphan.id));
    expect(updated.status).toBe("coalesced");
    expect(updated.runId).toBeTruthy();
    expect(updated.error).toBe("Reclaimed orphaned deferred wake");

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.id).toBe(updated.runId);
    expect(runs[0]!.agentId).toBe(f.agent.id);
  });

  it("does not prematurely touch young deferred wakes, locked issues, paused agents, or explicit recoveryActionId waits", async () => {
    const young = await seedFixture();
    const [youngWake] = await db.insert(agentWakeupRequests).values({
      companyId: young.companyId,
      agentId: young.agent.id,
      source: "automation",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      payload: { issueId: young.issue.id },
    }).returning();
    await young.queue.resumeDeferredExecutionReceipts({ companyId: young.companyId });
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, youngWake.id)))[0]!.status)
      .toBe("deferred_issue_execution");

    const agedAt = new Date(Date.now() - ORPHAN_DEFERRED_MIN_AGE_MS - 60_000);

    const locked = await seedFixture({ withExecutionLock: true });
    const [lockedWake] = await db.insert(agentWakeupRequests).values({
      companyId: locked.companyId,
      agentId: locked.agent.id,
      source: "automation",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      payload: { issueId: locked.issue.id },
      createdAt: agedAt,
      requestedAt: agedAt,
      updatedAt: agedAt,
    }).returning();
    await locked.queue.resumeDeferredExecutionReceipts({ companyId: locked.companyId });
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, lockedWake.id)))[0]!.status)
      .toBe("deferred_issue_execution");

    const paused = await seedFixture({ agentStatus: "paused" });
    const [pausedWake] = await db.insert(agentWakeupRequests).values({
      companyId: paused.companyId,
      agentId: paused.agent.id,
      source: "automation",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      payload: { issueId: paused.issue.id, executionWait: { reason: "agent.not_invokable" } },
      createdAt: agedAt,
      requestedAt: agedAt,
      updatedAt: agedAt,
    }).returning();
    await paused.queue.resumeDeferredExecutionReceipts({ companyId: paused.companyId });
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, pausedWake.id)))[0]!.status)
      .toBe("deferred_issue_execution");

    const recovery = await seedFixture();
    const [recoveryWake] = await db.insert(agentWakeupRequests).values({
      companyId: recovery.companyId,
      agentId: recovery.agent.id,
      source: "automation",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      payload: {
        issueId: recovery.issue.id,
        executionWait: { reason: "execution_recovery", recoveryActionId: randomUUID() },
      },
      createdAt: agedAt,
      requestedAt: agedAt,
      updatedAt: agedAt,
    }).returning();
    await recovery.queue.resumeDeferredExecutionReceipts({ companyId: recovery.companyId });
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, recoveryWake.id)))[0]!.status)
      .toBe("deferred_issue_execution");
  });

  it("cancels an orphaned deferred wake without spawning a duplicate run when the agent already ran on the task after it", async () => {
    const f = await seedFixture();
    const agedAt = new Date(Date.now() - ORPHAN_DEFERRED_MIN_AGE_MS - 120_000);
    const [orphan] = await db.insert(agentWakeupRequests).values({
      companyId: f.companyId,
      agentId: f.agent.id,
      source: "assignment",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      payload: { issueId: f.issue.id },
      createdAt: agedAt,
      requestedAt: agedAt,
      updatedAt: agedAt,
    }).returning();

    // Agent already ran on this issue after the deferred wake was created.
    await db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.agent.id,
      issueId: f.issue.id,
      status: "succeeded",
      responsibleUserId: f.userId,
      contextSnapshot: { issueId: f.issue.id },
      createdAt: new Date(agedAt.getTime() + 60_000),
      finishedAt: new Date(agedAt.getTime() + 90_000),
    });

    await f.queue.resumeDeferredExecutionReceipts({ companyId: f.companyId });

    const [updated] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, orphan.id));
    expect(updated.status).toBe("cancelled");
    expect(updated.error).toBe("Superseded by later run for this agent on this task");
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    expect(runs).toHaveLength(1);
  });

  it("does not replay an older sibling when the newest orphan for the same agent+task is in reclaim cooldown", async () => {
    const f = await seedFixture();
    const olderAt = new Date(Date.now() - ORPHAN_DEFERRED_MIN_AGE_MS - 300_000);
    const newerAt = new Date(Date.now() - ORPHAN_DEFERRED_MIN_AGE_MS - 60_000);
    const [older] = await db.insert(agentWakeupRequests).values({
      companyId: f.companyId,
      agentId: f.agent.id,
      source: "automation",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      payload: { issueId: f.issue.id },
      createdAt: olderAt,
      requestedAt: olderAt,
      updatedAt: olderAt,
    }).returning();
    const [newer] = await db.insert(agentWakeupRequests).values({
      companyId: f.companyId,
      agentId: f.agent.id,
      source: "automation",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      payload: {
        issueId: f.issue.id,
        orphanDeferredReclaim: { attempt: 1, lastAttemptAt: new Date().toISOString() },
      },
      createdAt: newerAt,
      requestedAt: newerAt,
      updatedAt: newerAt,
    }).returning();

    await f.queue.resumeDeferredExecutionReceipts({ companyId: f.companyId });

    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId));
    expect(runs).toHaveLength(0);
    const [olderRow] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, older.id));
    expect(olderRow.status).toBe("cancelled");
    expect(olderRow.runId).toBeNull();
    expect(olderRow.error).toBe("Superseded by newer orphaned deferred wake");
    const [newerRow] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, newer.id));
    expect(newerRow.status).toBe("deferred_issue_execution");
    expect(newerRow.runId).toBeNull();
  });

  it("cancels stale (>24h) deferred wakes left on terminal or reassigned issues", async () => {
    const f = await seedFixture({ issueStatus: "done" });
    const staleAt = new Date(Date.now() - ORPHAN_DEFERRED_STALE_CANCEL_AGE_MS - 60_000);
    const [stale] = await db.insert(agentWakeupRequests).values({
      companyId: f.companyId,
      agentId: f.agent.id,
      source: "automation",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      payload: { issueId: f.issue.id },
      createdAt: staleAt,
      requestedAt: staleAt,
      updatedAt: staleAt,
    }).returning();

    await f.queue.resumeDeferredExecutionReceipts({ companyId: f.companyId });

    const [updated] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, stale.id));
    expect(updated.status).toBe("cancelled");
    expect(updated.error).toContain("task finished, reassigned, or deleted");
  });

  it("retains wakeCause.runId on orphan-deferred-reclaim when wakeCausingActor H1 stamp is absent (PAR-18292)", async () => {
    const f = await seedFixture();
    const causingRunId = randomUUID();
    const agedAt = new Date(Date.now() - ORPHAN_DEFERRED_MIN_AGE_MS - 60_000);
    const [orphan] = await db.insert(agentWakeupRequests).values({
      companyId: f.companyId,
      agentId: f.agent.id,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      requestedByActorId: f.agent.id,
      payload: {
        issueId: f.issue.id,
        executionWait: { reason: "agent.not_invokable", recoveryActionId: null },
        _paperclipWakeContext: {
          issueId: f.issue.id,
          wakeReason: "issue_assigned",
          [WAKE_CAUSE_CONTEXT_KEY]: { type: "agent", agentId: f.agent.id, runId: causingRunId },
        },
      },
      createdAt: agedAt,
      requestedAt: agedAt,
      updatedAt: agedAt,
    }).returning();

    await f.queue.resumeDeferredExecutionReceipts({ companyId: f.companyId });

    const [updated] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, orphan.id));
    expect(updated.status).toBe("coalesced");
    expect(updated.runId).toBeTruthy();

    const [replayedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, updated.runId!));
    expect(replayedRun?.contextSnapshot?.[WAKE_CAUSE_CONTEXT_KEY]).toEqual({
      type: "agent",
      agentId: f.agent.id,
      runId: causingRunId,
    });
  });

  // The stored context holds the merged causes, its requestedBy columns only the first wake's agent.
  it("keeps every causing run of a deferred wake that others folded into when it is replayed (PAR-22389)", async () => {
    const f = await seedFixture();
    const [otherRunId, causingRunId] = [randomUUID(), randomUUID()];
    const agedAt = new Date(Date.now() - ORPHAN_DEFERRED_MIN_AGE_MS - 60_000);
    const [orphan] = await db.insert(agentWakeupRequests).values({
      companyId: f.companyId,
      agentId: f.agent.id,
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_execution_deferred",
      status: "deferred_issue_execution",
      requestedByActorType: "agent",
      requestedByActorId: f.agent.id,
      payload: {
        issueId: f.issue.id,
        executionWait: { reason: "agent.not_invokable", recoveryActionId: null },
        _paperclipWakeContext: {
          issueId: f.issue.id,
          wakeReason: "issue_assigned",
          [WAKE_CAUSE_CONTEXT_KEY]: { type: "agent", agentId: randomUUID(), runId: causingRunId },
          [WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]: [otherRunId],
        },
      },
      createdAt: agedAt,
      requestedAt: agedAt,
      updatedAt: agedAt,
    }).returning();

    await f.queue.resumeDeferredExecutionReceipts({ companyId: f.companyId });

    const [updated] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, orphan.id));
    const [replayedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, updated.runId!));
    expect(replayedRun?.contextSnapshot?.[WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]).toEqual([otherRunId, causingRunId]);
  });

  // PAR-22389, review of PR #1994: other folds and replays of a saved wake.
  async function saveWake(
    f: Awaited<ReturnType<typeof seedFixture>>,
    input: { actor: { type: "user" | "agent"; id: string }; reason: string; causes: Record<string, unknown>; payload?: Record<string, unknown>; id?: string },
  ) {
    const [comment] = await db.insert(issueComments).values({
      companyId: f.companyId, issueId: f.issue.id, body: "Saved input", authorType: "user", authorUserId: f.userId,
    }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({
      ...(input.id ? { id: input.id } : {}),
      companyId: f.companyId, agentId: f.agent.id, source: "automation", triggerDetail: "system",
      reason: input.reason, status: "deferred_issue_execution",
      requestedByActorType: input.actor.type, requestedByActorId: input.actor.id,
      payload: withQueuedCommentIdsInWakePayload({
        ...input.payload,
        issueId: f.issue.id,
        _paperclipWakeContext: { issueId: f.issue.id, wakeReason: input.reason, ...input.causes },
      }, [comment!.id]),
    }).returning();
    return wake!;
  }

  function runControlOver(f: Awaited<ReturnType<typeof seedFixture>>) {
    const deps = runControlCallbacks(db);
    deps.enqueueWakeup.mockImplementation(((...args: Parameters<typeof f.queue.enqueueWakeup>) =>
      f.queue.enqueueWakeup(...args)) as never);
    return { control: createHeartbeatRunControl(db, deps), deps };
  }

  async function runThatTook(wakeId: string) {
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeId));
    expect(wake!.status).toBe("coalesced");
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wake!.runId!));
    return run!;
  }

  it("keeps the causing runs of a deferred comment wake that a new wake adopts", async () => {
    const f = await seedFixture();
    const [causingRunId, otherRunId] = [randomUUID(), randomUUID()];
    const saved = await saveWake(f, {
      actor: { type: "agent", id: f.agent.id }, reason: "issue_commented",
      causes: {
        [WAKE_CAUSE_CONTEXT_KEY]: { type: "agent", agentId: f.agent.id, runId: causingRunId },
        [WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]: [otherRunId],
      },
    });
    const [comment] = await db.insert(issueComments).values({
      companyId: f.companyId, issueId: f.issue.id, body: "New input", authorType: "user", authorUserId: f.userId,
    }).returning();
    const run = await f.queue.enqueueWakeup(f.agent.id, {
      source: "automation", triggerDetail: "system", reason: "issue_commented",
      causingActor: { type: "user", userId: f.userId }, requestedByActorType: "user", requestedByActorId: f.userId,
      payload: { issueId: f.issue.id, commentId: comment!.id },
      contextSnapshot: { issueId: f.issue.id, wakeCommentId: comment!.id, wakeReason: "issue_commented" },
    });

    const took = await runThatTook(saved.id);
    expect(took.id).toBe(run?.id);
    expect(took.contextSnapshot?.[WAKE_CAUSE_CONTEXT_KEY]).toEqual({ type: "user", userId: f.userId });
    expect(took.contextSnapshot?.[WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]).toEqual([otherRunId, causingRunId]);
  });

  it("keeps the causing runs of a saved user queue that an agent wake folded into when it is delivered", async () => {
    const f = await seedFixture();
    const agentRunId = randomUUID();
    const saved = await saveWake(f, {
      actor: { type: "user", id: f.userId }, reason: "issue_commented",
      causes: {
        [WAKE_CAUSE_CONTEXT_KEY]: { type: "user", userId: f.userId },
        [WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]: [agentRunId],
      },
    });
    const { control, deps } = runControlOver(f);
    await control.resumeSavedLegacyComments(f.companyId, saved.id);

    // The replay names them itself: it can be deferred again before a run adopts the saved wake.
    expect(deps.enqueueWakeup.mock.calls[0]![1]).toMatchObject({ replayedCausingRunIds: [agentRunId] });
    expect((await runThatTook(saved.id)).contextSnapshot?.[WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]).toEqual([agentRunId]);
  });

  it("names the causing runs of a saved task retry when it is dispatched", async () => {
    const f = await seedFixture();
    const [id, agentRunId] = [randomUUID(), randomUUID()];
    const saved = await saveWake(f, {
      id, actor: { type: "user", id: f.userId }, reason: "task_retry",
      payload: { taskRetry: {
        schema: "paperclip.task-retry.v1", generationId: id, sourceRunId: randomUUID(),
        actorId: f.userId, actorSource: "session", strategy: "evaluate",
      } },
      causes: {
        [WAKE_CAUSE_CONTEXT_KEY]: { type: "user", userId: f.userId },
        [WAKE_OTHER_CAUSING_RUNS_CONTEXT_KEY]: [agentRunId],
      },
    });
    const { control, deps } = runControlOver(f);
    deps.enqueueWakeup.mockImplementation((async () => null) as never);
    await control.resumeTaskRetry(f.companyId, saved.id);

    expect(deps.enqueueWakeup.mock.calls[0]![1]).toMatchObject({ replayedCausingRunIds: [agentRunId] });
  });
});

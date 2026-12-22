// PAR-22357: the automatic review retry is a limit per review round. A retry
// that recorded its decision must not block the round after it.
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueExecutionDecisions,
  issueRecoveryActions,
  issueRelations,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";

const mockAdapterExecute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null,
  summary: "Review round test run.", provider: "test", model: "test-model",
})));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

const RETRY_REASON = "execution_review_participant_recovery";
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("review retry limit per review round", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-recovery-review-round-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 20_000);

  afterEach(async () => {
    runningProcesses.clear();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    mockAdapterExecute.mockClear();
    for (let attempt = 0; ; attempt += 1) {
      try {
        for (const table of [environmentLeases, issueRelations, issueRecoveryActions, issueExecutionDecisions,
          issueComments, issues, heartbeatRunEvents, activityLog, costEvents, heartbeatRuns, agentWakeupRequests,
          agentRuntimeState, agents, environments, executionWorkspaces, companySkills, companyMemberships, companies]) {
          await db.delete(table);
        }
        break;
      } catch (error) {
        if (attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const at = (minute: number) => new Date(Date.UTC(2026, 2, 19, 0, minute));

  /** An issue pending review whose latest reviewer run is a settled automatic retry created at minute 0. */
  async function seed(input: {
    status: "cancelled" | "failed";
    errorCode: string;
    decision: { at: Date; byRetry: boolean };
  }) {
    const companyId = randomUUID();
    const reviewerId = randomUUID();
    const executorId = randomUUID();
    const issueId = randomUUID();
    const retryRunId = randomUUID();
    const stageId = randomUUID();
    const decisionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(authUsers).values({ id: "responsible-user", name: "Responsible user",
      email: "review-round@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values([[reviewerId, "Reviewer"], [executorId, "Builder"]].map(([id, name]) => ({
      id, companyId, name: name!, role: "engineer", status: "idle", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    })));
    await db.insert(heartbeatRuns).values({ id: retryRunId, companyId, agentId: reviewerId,
      invocationSource: "automation", triggerDetail: "system", status: input.status, errorCode: input.errorCode,
      responsibleUserId: "responsible-user",
      // The evidence production runs keep: the provider conversation can continue,
      // so the sweep reaches the review branch instead of legacy reconciliation.
      resultJson: { conversationContinuation: "continue_conversation_v1",
        ...(input.status === "cancelled"
          ? { reassignmentStopConfirmed: true, cancellation: { source: "control_plane", expected: true } }
          : {}) },
      contextSnapshot: { issueId, taskId: issueId, wakeReason: RETRY_REASON, retryReason: RETRY_REASON },
      createdAt: at(0), startedAt: at(0), finishedAt: at(5), updatedAt: at(5) });
    await db.insert(issues).values({ id: issueId, companyId, title: "Back in review", status: "in_review",
      priority: "medium", assigneeAgentId: reviewerId, responsibleUserId: "responsible-user",
      executionState: { status: "pending", currentStageId: stageId, currentStageIndex: 0, currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerId, userId: null },
        returnAssignee: { type: "agent", agentId: executorId, userId: null },
        reviewRequest: null, completedStageIds: [], lastDecisionId: decisionId,
        lastDecisionOutcome: "changes_requested" } });
    await db.insert(issueExecutionDecisions).values({ id: decisionId, companyId, issueId, stageId,
      stageType: "review", actorAgentId: reviewerId, outcome: "changes_requested", body: "Fix the null case.",
      createdByRunId: input.decision.byRetry ? retryRunId : null, createdAt: input.decision.at });
    return { issueId, reviewerId, retryRunId };
  }

  async function sweep(ids: { issueId: string; reviewerId: string; retryRunId: string }) {
    const result = await heartbeat.reconcileStrandedAssignedIssues();
    const [issue] = await db.select().from(issues).where(eq(issues.id, ids.issueId));
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, ids.reviewerId));
    return { result, status: issue?.status, newRuns: runs.filter((run) => run.id !== ids.retryRunId) };
  }

  it.each([
    ["by the retry itself", { at: at(4), byRetry: true }],
    ["by the retry, stamped by a clock that runs behind", { at: at(-1), byRetry: true }],
    ["by someone else while the retry ran", { at: at(4), byRetry: false }],
  ])("starts review round 2 when round 1 was decided %s", async (_who, decision) => {
    const ids = await seed({ status: "cancelled", errorCode: "issue_reassigned", decision });
    const { result, status, newRuns } = await sweep(ids);

    expect(result.escalated).toBe(0);
    expect(result.reviewParticipantRequeued).toBe(1);
    expect(status).toBe("in_review");
    const first = newRuns.find((run) => run.contextSnapshot?.wakeReason === "execution_review_requested");
    expect(first?.contextSnapshot).toMatchObject({ issueId: ids.issueId, executionStage: { wakeRole: "reviewer" } });
    // Round 2 keeps its own bounded retry: its first run is not marked as one.
    expect(first?.contextSnapshot).not.toHaveProperty("retryReason");
    expect(first?.retryOfRunId).toBeNull();
  });

  it.each([
    ["cancelled", "issue_reassigned"],
    ["failed", "adapter_failed"],
  ] as const)("still blocks when the current round's retry ended %s/%s without a decision", async (status, errorCode) => {
    // The decision on record is the one from the round before this retry.
    const ids = await seed({ status, errorCode, decision: { at: at(-60), byRetry: false } });
    const swept = await sweep(ids);

    expect(swept.result.reviewParticipantRequeued).toBe(0);
    expect(swept.result.escalated).toBe(1);
    expect(swept.status).toBe("blocked");
    expect(swept.newRuns).toHaveLength(0);
  });

  // The reviewer decides and the executor resubmits while the reviewer's process
  // is still open, so its release already sees round 2 pending.
  it.each([
    ["the automatic retry", { wakeReason: RETRY_REASON, retryReason: RETRY_REASON }],
    ["an ordinary review run", { wakeReason: "execution_review_requested" }],
  ])("gives round 2 its own retry when round 1 was decided by %s before it settled", async (_who, wakeContext) => {
    // The seeded run and decision are history; the live run below decides round 1.
    const ids = await seed({ status: "cancelled", errorCode: "issue_reassigned", decision: { at: at(4), byRetry: true } });
    const [issue] = await db.select().from(issues).where(eq(issues.id, ids.issueId));
    const failure = { exitCode: 1, signal: null, timedOut: false, errorCode: "adapter_failed",
      errorMessage: "Reviewer process crashed.", summary: "", provider: "test", model: "test-model" };
    mockAdapterExecute.mockImplementationOnce(async () => {
      const [live] = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.agentId, ids.reviewerId), eq(heartbeatRuns.status, "running")));
      await db.insert(issueExecutionDecisions).values({ companyId: issue!.companyId, issueId: ids.issueId,
        stageId: randomUUID(), stageType: "review", actorAgentId: ids.reviewerId, outcome: "changes_requested",
        body: "Fix the second case.", createdByRunId: live!.id });
      await db.insert(issueComments).values({ companyId: issue!.companyId, issueId: ids.issueId,
        authorAgentId: ids.reviewerId, body: "Fix the second case.", createdByRunId: live!.id });
      return { ...failure, exitCode: 0, errorCode: undefined, errorMessage: null } as never;
    });
    mockAdapterExecute.mockImplementationOnce(async () => failure as never);
    const settle = async () => {
      await drainHeartbeatRunsToQuiescence(db, heartbeat);
      const rows = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, ids.reviewerId))
        .orderBy(asc(heartbeatRuns.createdAt));
      const [current] = await db.select().from(issues).where(eq(issues.id, ids.issueId));
      return { status: current?.status, runs: rows.filter((run) => run.id !== ids.retryRunId) };
    };

    await heartbeat.wakeup(ids.reviewerId, { source: "assignment", triggerDetail: "system",
      reason: wakeContext.wakeReason, payload: { issueId: ids.issueId },
      contextSnapshot: { issueId: ids.issueId, taskId: ids.issueId, ...wakeContext } });
    const decided = await settle();
    expect(decided.status).toBe("in_review");
    expect(decided.runs).toHaveLength(1);

    const { reviewParticipantRequeued } = await heartbeat.reconcileStrandedAssignedIssues();
    expect(reviewParticipantRequeued).toBe(1);
    const { status, runs } = await settle();
    expect(status).toBe("in_review");
    expect(mockAdapterExecute).toHaveBeenCalledTimes(2);
    expect(runs).toHaveLength(3);
    const [, first, retry] = runs;
    expect(first).toMatchObject({ status: "failed", errorCode: "adapter_failed", retryOfRunId: null,
      contextSnapshot: { wakeReason: "execution_review_requested" } });
    expect(first!.contextSnapshot).not.toHaveProperty("retryReason");
    expect(retry).toMatchObject({ status: "scheduled_retry", retryOfRunId: first!.id,
      contextSnapshot: { retryReason: RETRY_REASON } });
  });
});

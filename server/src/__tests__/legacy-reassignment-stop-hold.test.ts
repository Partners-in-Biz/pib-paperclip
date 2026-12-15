import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { legacyExecutionNeedsReconciliation, terminalizeLegacyExecution } from "../services/legacy-execution-recovery.js";

// PAR-19831: a reviewer's own hand-back stops her run with `issue_reassigned`.
// When the task comes back to her for review, that Stop must not leave a
// board-only reconciliation hold that skips every later wake.
const support = await getEmbeddedPostgresTestSupport();
describe("legacy reassignment stop hold database", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

const handBackResult = () => ({
  reassignmentStopConfirmed: true, issueMutationStopId: randomUUID(), stopReason: "cancelled",
  cancellation: { source: "control_plane", expected: true, initiator: { type: "system" },
    reason: "Cancelled before issue reassignment", recordedAt: new Date().toISOString() },
});
const unexpectedResult = () => ({
  stopReason: "cancelled",
  cancellation: { source: "provider", expected: false, initiator: { type: "provider" },
    reason: "Provider cancelled execution", recordedAt: new Date().toISOString() },
});

(support.supported ? describe : describe.skip)("legacy reassignment stop hold", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("legacy-reassignment-stop-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); });

  /** A started legacy reviewer run that has stopped; the task is back with that reviewer. */
  async function seed(input: { errorCode: string | null; resultJson: Record<string, unknown> }) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Hand-back", defaultResponsibleUserId: "board", issuePrefix: "H" + companyId.replaceAll("-", "") });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reviewer", role: "qa", adapterType: "hermes_local", status: "idle" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Review the fix", status: "in_review", assigneeAgentId: agentId });
    const [run] = await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, runtimeMode: "legacy", status: "cancelled",
      startedAt: new Date(Date.now() - 120_000), finishedAt: new Date(Date.now() - 60_000),
      errorCode: input.errorCode, error: "Cancelled before issue reassignment",
      contextSnapshot: { issueId, taskId: issueId }, resultJson: input.resultJson,
    }).returning();
    return { companyId, agentId, issueId, runId, run: run! };
  }

  /** The row the previous release wrote for this Stop. */
  async function previousReleaseHold(f: Awaited<ReturnType<typeof seed>>, settled: boolean) {
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${f.runId}`,
      ownerType: "board", returnOwnerAgentId: f.agentId, nextAction: "Inspect the stopped provider.",
      ...(settled ? { status: "resolved", outcome: "blocked", resolvedAt: new Date() } : { status: "active" }),
      evidence: { runId: f.runId, originalFailureCode: f.run.errorCode, adapterRecovery: "unsupported_or_unknown", attempt: 1,
        ...(settled ? { automaticRecovery: { policy: "preserve_without_replay_v1", runId: f.runId, replay: "blocked", actionOutcome: "unknown" } } : {}) },
    }).returning();
    return hold!;
  }

  const holds = (companyId: string) =>
    db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
  const issueStatus = async (issueId: string) =>
    (await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId)))[0]!.status;

  it("records no board hold for a confirmed hand-back stop and keeps the next wake open", async () => {
    const f = await seed({ errorCode: "issue_reassigned", resultJson: handBackResult() });
    expect(legacyExecutionNeedsReconciliation(f.run)).toBe(false);
    await terminalizeLegacyExecution({ db, run: f.run, status: "cancelled", reconcileIfNeeded: true });
    expect(await holds(f.companyId)).toHaveLength(0);
    await settleUnrecoverableExecutions(db);
    expect(await issueStatus(f.issueId)).toBe("in_review");
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it("stops a hold saved by the previous release from skipping wakes, keeping its audit row", async () => {
    const f = await seed({ errorCode: "issue_reassigned", resultJson: handBackResult() });
    const hold = await previousReleaseHold(f, true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
    expect((await holds(f.companyId)).map(row => row.id)).toEqual([hold.id]);
  });

  it("settles an active hold left by the previous release without blocking the task", async () => {
    const f = await seed({ errorCode: "issue_reassigned", resultJson: handBackResult() });
    const hold = await previousReleaseHold(f, false);
    await settleUnrecoverableExecutions(db);
    expect(await issueStatus(f.issueId)).toBe("in_review");
    const [settled] = await holds(f.companyId);
    expect(settled).toMatchObject({ id: hold.id, status: "resolved", outcome: "false_positive" });
    expect(settled!.evidence).not.toHaveProperty("legacyCancellationBlock");
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it("still holds an unexpected cancellation of a started run", async () => {
    const f = await seed({ errorCode: null, resultJson: unexpectedResult() });
    expect(legacyExecutionNeedsReconciliation(f.run)).toBe(true);
    await terminalizeLegacyExecution({ db, run: f.run, status: "cancelled", reconcileIfNeeded: true });
    expect(await holds(f.companyId)).toEqual([expect.objectContaining({
      cause: "legacy_execution_requires_reconciliation", ownerType: "board", status: "active" })]);
    await settleUnrecoverableExecutions(db);
    expect(await issueStatus(f.issueId)).toBe("blocked");
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });

  it("still holds a reassignment code without the server's confirmed-stop receipt", async () => {
    const { reassignmentStopConfirmed: _omit, ...unconfirmed } = handBackResult();
    const f = await seed({ errorCode: "issue_reassigned", resultJson: unconfirmed });
    expect(legacyExecutionNeedsReconciliation(f.run)).toBe(true);
    await previousReleaseHold(f, true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
  });
});

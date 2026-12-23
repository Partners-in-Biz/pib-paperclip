import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, environmentLeases, environments, heartbeatRunEvents, heartbeatRuns,
  issueRecoveryActions, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { settleUnrecoverableExecutions } from "../services/execution-recovery-resolution.js";
import { legacyExecutionNeedsReconciliationWithEvidence, terminalizeLegacyExecution } from "../services/legacy-execution-recovery.js";

// PAR-23047: the host's pib-hygiene-guard cancels queued runs. A run that never
// started has no provider actions, so it must not hold or block its task.
const support = await getEmbeddedPostgresTestSupport();
describe("legacy hygiene_guard hold database", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("legacy hygiene_guard cancellation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("legacy-hygiene-guard-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); });

  async function seed(evidence?: "startedAt" | "processPid" | "lease" | "adapter.invoke") {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Guard", defaultResponsibleUserId: "board", issuePrefix: "G" + companyId.replaceAll("-", "") });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", adapterType: "hermes_local", status: "idle" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Queued work", status: "todo", assigneeAgentId: agentId });
    const [run] = await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, runtimeMode: "legacy", status: "cancelled",
      errorCode: "hygiene_guard", error: "hygiene_guard_stale_or_duplicate", finishedAt: new Date(),
      contextSnapshot: { issueId, taskId: issueId },
      ...(evidence === "startedAt" ? { startedAt: new Date(Date.now() - 60_000) } : {}),
      // A pid that cannot exist: the settlement path must not probe a live process.
      ...(evidence === "processPid" ? { processPid: 2_147_483_000 } : {}),
    }).returning();
    if (evidence === "lease") {
      const [environment] = await db.insert(environments).values({ name: "Guard sandbox", driver: "sandbox" }).returning();
      await db.insert(environmentLeases).values({
        companyId, environmentId: environment!.id, heartbeatRunId: runId, provider: "local",
        status: "released", releasedAt: new Date(),
      });
    }
    if (evidence === "adapter.invoke") {
      await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId, seq: 100, eventType: "adapter.invoke" });
    }
    return { companyId, agentId, issueId, runId, run: run! };
  }

  /** The row the previous release wrote for this cancellation. */
  async function previousReleaseHold(f: Awaited<ReturnType<typeof seed>>, settled: boolean) {
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `legacy-execution:${f.runId}`,
      ownerType: "board", returnOwnerAgentId: f.agentId, nextAction: "Inspect the stopped provider.",
      ...(settled ? { status: "resolved", outcome: "blocked", resolvedAt: new Date() } : { status: "active" }),
      evidence: { runId: f.runId, originalFailureCode: "hygiene_guard",
        ...(settled ? { automaticRecovery: { policy: "preserve_without_replay_v1", runId: f.runId, replay: "blocked", actionOutcome: "unknown" } } : {}) },
    }).returning();
    return hold!;
  }

  const holds = (companyId: string) =>
    db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
  const issueStatus = async (issueId: string) =>
    (await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId)))[0]!.status;

  it("creates no hold, does not block the task and admits the next wake", async () => {
    const f = await seed();
    await terminalizeLegacyExecution({ db, run: f.run, status: "cancelled", reconcileIfNeeded: true });
    await settleUnrecoverableExecutions(db);
    expect(await holds(f.companyId)).toHaveLength(0);
    expect(await issueStatus(f.issueId)).toBe("todo");
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it("stops a settled hold from the previous release blocking wakes", async () => {
    const f = await seed();
    await previousReleaseHold(f, true);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it("settles an active hold from the previous release without blocking the task", async () => {
    const f = await seed();
    const hold = await previousReleaseHold(f, false);
    await settleUnrecoverableExecutions(db);
    expect(await issueStatus(f.issueId)).toBe("todo");
    expect(await holds(f.companyId)).toEqual([expect.objectContaining({ id: hold.id, status: "resolved", outcome: "false_positive" })]);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it.each(["startedAt", "processPid", "lease", "adapter.invoke"] as const)(
    "keeps the hold when the run has %s", async (evidence) => {
      const f = await seed(evidence);
      expect(await legacyExecutionNeedsReconciliationWithEvidence(db, f.run)).toBe(true);
      await terminalizeLegacyExecution({ db, run: f.run, status: "cancelled", reconcileIfNeeded: true });
      expect(await holds(f.companyId)).toEqual([expect.objectContaining({
        cause: "legacy_execution_requires_reconciliation", status: "active" })]);
      await settleUnrecoverableExecutions(db);
      expect(await issueStatus(f.issueId)).toBe("blocked");
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).not.toBeNull();
    });
});

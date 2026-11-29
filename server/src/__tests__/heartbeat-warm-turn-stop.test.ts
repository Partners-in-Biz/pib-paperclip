// Voice M4f (PAR-15340): Stop on a warm voice turn. A warm turn has no process
// of the run, so Stop succeeds only on the adapter's typed proof of termination
// (`resultJson.warmTurnTermination`, contract in heartbeat/run-control.ts).
// Drives the assembled heartbeat service and the real `cancelRun`.
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  authUsers,
  budgetPolicies,
  budgetReservations,
  companies,
  companyMemberships,
  costEvents,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
} from "@paperclipai/db";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { runningProcesses, type AdapterExecutionContext, type AdapterExecutionResult } from "../adapters/index.ts";
import { parseObject } from "../adapters/utils.js";
import { adapterExecutionControls } from "../services/adapter-execution-control.js";

const mockAdapterExecute = vi.hoisted(() => vi.fn<(input: AdapterExecutionContext) => Promise<AdapterExecutionResult>>());
const mockTerminateLocalService = vi.hoisted(() => vi.fn());

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});
vi.mock("../services/local-service-supervisor.js", async () => {
  const actual = await vi.importActual<typeof import("../services/local-service-supervisor.js")>("../services/local-service-supervisor.js");
  return { ...actual, terminateLocalService: mockTerminateLocalService };
});

import { heartbeatService } from "../services/heartbeat.ts";

const externalTestDatabaseUrl = process.env.PAPERCLIP_TEST_DATABASE_URL?.trim();
const support = externalTestDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const USER = "warm-stop-user";

async function waitFor(read: () => boolean | Promise<boolean>, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await read()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

describe.skipIf(!support.supported)("Stop on a warm voice turn (Voice M4f)", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  const services: Array<ReturnType<typeof heartbeatService>> = [];

  beforeAll(async () => {
    if (externalTestDatabaseUrl) db = createDb(externalTestDatabaseUrl);
    else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-warm-turn-stop-");
      db = createDb(tempDb.connectionString);
    }
    const now = new Date();
    await db.insert(authUsers).values({ id: USER, name: "Warm Stop", email: "warm-stop@example.test", emailVerified: true, createdAt: now, updatedAt: now })
      .onConflictDoNothing();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    for (const service of services.splice(0)) await service.drainActiveRunExecutions();
    runningProcesses.clear();
    mockAdapterExecute.mockReset();
    mockTerminateLocalService.mockReset();
    await db.execute(sql`TRUNCATE companies CASCADE`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  /** A queued legacy run of a `hermes_local` agent, with a company budget so reservations are booked. */
  async function seedRun() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const wakeupRequestId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Warm stop", issuePrefix: `W${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: USER, requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: USER, status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Voice", role: "engineer", status: "idle", adapterType: "hermes_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId, agentId, source: "assignment", triggerDetail: "system",
      reason: "issue_assigned", payload: {}, status: "claimed", runId, claimedAt: new Date() });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
      status: "queued", wakeupRequestId, contextSnapshot: {}, runtimeMode: "legacy", nextEventSeq: 2, startedAt: new Date() });
    await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId, seq: 1, eventType: "adapter.invoke", payload: { adapterType: "hermes_local" } });
    await db.insert(budgetPolicies).values({ companyId, scopeType: "company", scopeId: companyId, metric: "billed_cents",
      windowKind: "calendar_month_utc", amount: 10_000, isActive: true });
    return { companyId, agentId, runId };
  }

  const usage = { inputTokens: 100, outputTokens: 25 };

  /** The Hermes warm turn's shape: no run process, the adapter owns Stop and reports its proof. */
  function warmTurn(resultJson: Record<string, unknown>) {
    mockAdapterExecute.mockImplementationOnce(async (input) => {
      await input.onCancellationReady?.();
      input.onDispatch?.();
      await new Promise<void>((resolve) => input.signal!.addEventListener("abort", () => resolve(), { once: true }));
      return { exitCode: null, signal: null, timedOut: false, errorCode: "hermes_voice_cancelled", errorMessage: "Voice turn cancelled",
        provider: "test", model: "test-model", usage, costUsd: 0.05, resultJson: { voiceWarm: true, ...resultJson } };
    });
  }

  /** A cold run: a run process that Stop terminates. */
  function coldRun(pid: number) {
    mockTerminateLocalService.mockResolvedValueOnce(undefined);
    mockAdapterExecute.mockImplementationOnce(async (input) => {
      runningProcesses.set(input.runId, { child: { pid } as ChildProcess, graceSec: 1, processGroupId: null });
      await waitFor(() => !runningProcesses.has(input.runId));
      return { exitCode: null, signal: "SIGTERM", timedOut: false, errorMessage: "Process terminated",
        provider: "test", model: "test-model", usage, costUsd: 0.05, resultJson: {} };
    });
  }

  async function startAndStop(runId: string, owned: () => boolean) {
    const heartbeat = heartbeatService(db);
    services.push(heartbeat);
    await heartbeat.resumeQueuedRuns();
    // Stop only once the adapter owns the turn, as an operator Stop mid-turn.
    expect(await waitFor(owned)).toBe(true);
    const stop = heartbeat.cancelRun(runId, "Operator Stop");
    void stop.catch(() => undefined);
    return { heartbeat, stop };
  }

  async function rows(runId: string, agentId: string) {
    const run = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
    const costs = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, runId));
    const reservations = await db.select().from(budgetReservations).where(eq(budgetReservations.runId, runId));
    const activity = await db.select().from(activityLog).where(eq(activityLog.runId, runId));
    const runtime = (await db.select().from(agentRuntimeState).where(eq(agentRuntimeState.agentId, agentId)))[0];
    return {
      status: run.status, errorCode: run.errorCode, cancellation: parseObject(run.resultJson?.executionCancellation).state,
      costAccountingPending: run.costAccountingPending,
      usage: { inputTokens: run.usageJson?.inputTokens, outputTokens: run.usageJson?.outputTokens },
      costs: costs.map((c) => ({ costCents: c.costCents, inputTokens: c.inputTokens, outputTokens: c.outputTokens })),
      reservations: reservations.map((r) => r.state).sort(),
      activity: activity.map((a) => a.action).sort(),
      totalCostCents: Number(runtime?.totalCostCents ?? 0),
    };
  }

  it.each([
    ["prompt ended", { voiceCancel: "prompt_ended", warmTurnTermination: { kind: "prompt_ended", stopReason: "cancelled" } }, "warm_prompt_ended"],
    ["process killed", { voiceCancel: "process_killed", warmTurnTermination: { kind: "process_killed" } }, "warm_process_killed"],
  ] as const)("succeeds when the %s", async (_label, resultJson, proof) => {
    const { runId } = await seedRun();
    warmTurn(resultJson);
    const { heartbeat, stop } = await startAndStop(runId, () => adapterExecutionControls.has(runId));
    expect((await stop)?.status).toBe("cancelled");
    await heartbeat.drainActiveRunExecutions();
    expect((await heartbeat.getRun(runId))?.resultJson?.executionCancellation).toMatchObject({ state: "acknowledged", proof });
    expect(mockTerminateLocalService).not.toHaveBeenCalled();
  });

  it.each([
    ["no proof", { voiceCancel: "unverified" }],
    ["a malformed proof", { voiceCancel: "prompt_ended", warmTurnTermination: { kind: "prompt_ended" } }],
    ["an unknown proof", { voiceCancel: "unverified", warmTurnTermination: { kind: "kill_unconfirmed" } }],
  ] as const)("answers 409 on %s", async (_label, resultJson) => {
    const { runId } = await seedRun();
    warmTurn(resultJson);
    const { heartbeat, stop } = await startAndStop(runId, () => adapterExecutionControls.has(runId));
    await expect(stop).rejects.toMatchObject({ status: 409, message: expect.stringContaining("provider termination could not be verified") });
    await heartbeat.drainActiveRunExecutions();
    expect((await heartbeat.getRun(runId))?.resultJson?.executionCancellation).toMatchObject({ state: "requested" });
  });

  it("books a cancelled warm turn's budget and activity rows as a cancelled cold run's", async () => {
    const cold = await seedRun();
    coldRun(12_351);
    const coldStop = await startAndStop(cold.runId, () => runningProcesses.has(cold.runId));
    expect((await coldStop.stop)?.status).toBe("cancelled");
    await coldStop.heartbeat.drainActiveRunExecutions();
    // Cold Stop is unchanged: the process path acknowledges, with no warm proof.
    expect((await coldStop.heartbeat.getRun(cold.runId))?.resultJson?.executionCancellation).not.toHaveProperty("proof");

    const warm = await seedRun();
    warmTurn({ voiceCancel: "prompt_ended", warmTurnTermination: { kind: "prompt_ended", stopReason: "cancelled" } });
    const warmStop = await startAndStop(warm.runId, () => adapterExecutionControls.has(warm.runId));
    expect((await warmStop.stop)?.status).toBe("cancelled");
    await warmStop.heartbeat.drainActiveRunExecutions();

    const coldRows = await rows(cold.runId, cold.agentId);
    expect(coldRows).toMatchObject({ status: "cancelled", cancellation: "acknowledged", costs: [{ costCents: 5 }] });
    expect(await rows(warm.runId, warm.agentId)).toEqual(coldRows);
  });
});

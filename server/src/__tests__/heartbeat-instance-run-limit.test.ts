import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issueRelations,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";
import {
  CRITICAL_RUN_YIELD_AGE_MS,
  criticalRunsFirst,
  rankWaitingAgents,
  reserveInstanceRunSlot,
  resetInstanceRunLimitStateForTests,
} from "../services/heartbeat/instance-run-limit.ts";
import { runningProcesses } from "../adapters/index.ts";

// Runs stay in the adapter until released, so each test controls when a slot frees.
const gate = vi.hoisted(() => ({ order: [] as string[], release: new Map<string, () => void>() }));
const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (input: { runId: string }) => {
    gate.order.push(input.runId);
    await new Promise<void>((resolve) => gate.release.set(input.runId, resolve));
    return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Instance run limit test run.",
    provider: "test",
    model: "test-model",
    };
  }),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("criticalRunsFirst", () => {
  it("puts critical runs first and lets an overdue run go ahead of them", () => {
    const now = Date.parse("2026-12-22T12:00:00.000Z");
    const run = (id: string, ageMs: number, critical = false) => ({ id, critical, createdAt: new Date(now - ageMs) });
    const minute = 60_000;
    const ordered = criticalRunsFirst([
      run("overdue", CRITICAL_RUN_YIELD_AGE_MS),
      run("aged", 60 * minute),
      run("critical-older", 30 * minute, true),
      run("young", 5 * minute),
      run("critical-young", minute, true),
    ], now);
    expect(ordered.map((entry) => entry.id)).toEqual(["overdue", "critical-older", "critical-young", "aged", "young"]);
  });
});

describe("rankWaitingAgents", () => {
  it("puts the longest wait first and agents with only passed-over runs last", () => {
    const queued = [
      { id: "stuck", agentId: "a" },
      { id: "b1", agentId: "b" },
      { id: "c1", agentId: "c" },
      { id: "b2", agentId: "b" },
    ];
    expect(rankWaitingAgents(queued, () => false)).toEqual(["a", "b", "c"]);
    expect(rankWaitingAgents(queued, (id) => id === "stuck")).toEqual(["b", "c", "a"]);
  });
});

describeEmbeddedPostgres("instance run limit", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-instance-run-limit-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 20_000);

  afterEach(async () => {
    // Remove the remaining queue first, so releasing a run starts nothing new.
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.status, "queued"));
    const releaseAll = setInterval(() => { for (const release of gate.release.values()) release(); }, 10);
    await heartbeat.drainActiveRunExecutions();
    clearInterval(releaseAll);
    gate.order.length = 0;
    gate.release.clear();
    runningProcesses.clear();
    resetInstanceRunLimitStateForTests();
    await setLimit(null);
    await db.execute(sql`truncate table ${companies} cascade`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const setLimit = (maxConcurrentRuns: number | null) =>
    instanceSettingsService(db).updateGeneral({ maxConcurrentRuns });

  async function insertAgent(maxConcurrentRuns = 10) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Run Limit Co", status: "active",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Run Limit Agent", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true, maxConcurrentRuns } },
    });
    return { companyId, agentId };
  }

  /** `minutesAgo` sets the queue position. A system wake without members cannot be claimed (422). */
  async function queueRun(
    agent: { companyId: string; agentId: string }, minutesAgo: number, claimable = true, issueId?: string,
  ) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId, ...agent, status: "queued", runId,
      ...(claimable
        ? { source: "on_demand", triggerDetail: "manual", requestedByActorType: "user",
          requestedByActorId: "board-user", payload: { manualUserWake: true } }
        : { source: "automation", triggerDetail: "system", requestedByActorType: "system",
          requestedByActorId: "heartbeat_test" }),
    });
    await db.insert(heartbeatRuns).values({
      id: runId, ...agent, invocationSource: "on_demand", triggerDetail: "manual", status: "queued",
      wakeupRequestId, createdAt: new Date(Date.now() - minutesAgo * 60_000),
      ...(issueId ? { contextSnapshot: { issueId } } : {}),
    });
    return runId;
  }

  async function insertIssue(agent: { companyId: string; agentId: string }, priority: string) {
    const [issue] = await db.insert(issues).values({
      companyId: agent.companyId, title: `A ${priority} task`, status: "todo", priority, assigneeAgentId: agent.agentId,
    }).returning();
    return issue!.id;
  }

  async function idsWithStatus(status: string) {
    const rows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.status, status));
    return rows.map((row) => row.id).sort();
  }

  async function finish(runId: string) {
    await vi.waitFor(() => expect(gate.release.has(runId)).toBe(true), { timeout: 10_000 });
    gate.release.get(runId)!();
  }

  it("starts everything the agents allow when no limit is set", async () => {
    const [a, b] = [await insertAgent(), await insertAgent()];
    const runs = [await queueRun(a, 3), await queueRun(a, 2), await queueRun(b, 1)];
    await heartbeat.resumeQueuedRuns();
    expect(await idsWithStatus("running")).toEqual([...runs].sort());
  });

  it("limits runs across companies and shares slots before giving one agent a second", async () => {
    await setLimit(2);
    const [a, b] = [await insertAgent(), await insertAgent()];
    const a1 = await queueRun(a, 30);
    const a2 = await queueRun(a, 20);
    const b1 = await queueRun(b, 10);
    await heartbeat.resumeQueuedRuns();
    expect(await idsWithStatus("running")).toEqual([a1, b1].sort());
    expect(await idsWithStatus("queued")).toEqual([a2]);
  });

  it("gives a freed slot to the agent that waited longest, not to the agent that freed it", async () => {
    await setLimit(1);
    const [a, b] = [await insertAgent(), await insertAgent()];
    const a1 = await queueRun(a, 30);
    await heartbeat.resumeQueuedRuns();
    const b1 = await queueRun(b, 20);
    const a2 = await queueRun(a, 10);

    await finish(a1);
    await vi.waitFor(async () => expect(await idsWithStatus("running")).toEqual([b1]), { timeout: 10_000 });
    expect(await idsWithStatus("queued")).toEqual([a2]);

    await finish(b1);
    await vi.waitFor(async () => expect(await idsWithStatus("running")).toEqual([a2]), { timeout: 10_000 });
  });

  it("gives the slot to critical work before a longer wait", async () => {
    await setLimit(1);
    const [a, b] = [await insertAgent(), await insertAgent()];
    const routine = await queueRun(a, 60, true, await insertIssue(a, "high"));
    const urgent = await queueRun(b, 1, true, await insertIssue(b, "critical"));
    await heartbeat.resumeQueuedRuns();
    expect(await idsWithStatus("running")).toEqual([urgent]);
    expect(await idsWithStatus("queued")).toEqual([routine]);
  });

  it("gives the slot to a run that waited two hours before critical work", async () => {
    await setLimit(1);
    const [a, b] = [await insertAgent(), await insertAgent()];
    const overdue = await queueRun(a, 125, true, await insertIssue(a, "low"));
    const urgent = await queueRun(b, 30, true, await insertIssue(b, "critical"));
    await heartbeat.resumeQueuedRuns();
    expect(await idsWithStatus("running")).toEqual([overdue]);
    expect(await idsWithStatus("queued")).toEqual([urgent]);
  });

  it("does not let a blocked critical issue pull its agent's other work forward", async () => {
    await setLimit(1);
    const [a, b] = [await insertAgent(), await insertAgent()];
    const blocked = await insertIssue(a, "critical");
    const blocker = await insertIssue(a, "medium");
    await db.insert(issueRelations).values({
      companyId: a.companyId, issueId: blocker, relatedIssueId: blocked, type: "blocks",
    });
    await queueRun(a, 2, true, blocked);
    await queueRun(a, 1);
    const waiting = await queueRun(b, 10);
    await heartbeat.resumeQueuedRuns();
    expect(await idsWithStatus("running")).toEqual([waiting]);
  });

  it("keeps the agent's own limit and gives the rest of the pool to others", async () => {
    await setLimit(3);
    const [a, b] = [await insertAgent(1), await insertAgent()];
    const a1 = await queueRun(a, 30);
    const a2 = await queueRun(a, 29);
    const b1 = await queueRun(b, 2);
    const b2 = await queueRun(b, 1);
    await heartbeat.resumeQueuedRuns();
    expect(await idsWithStatus("running")).toEqual([a1, b1, b2].sort());
    expect(await idsWithStatus("queued")).toEqual([a2]);
  });

  it("does not let a run that cannot be claimed block the pool", async () => {
    await setLimit(1);
    const [a, b] = [await insertAgent(), await insertAgent()];
    const stuck = await queueRun(a, 60, false);
    const b1 = await queueRun(b, 5);
    await heartbeat.resumeQueuedRuns();
    expect(await idsWithStatus("running")).toEqual([b1]);
    expect(await idsWithStatus("queued")).toEqual([stuck]);
  });

  it("never exceeds the limit when many agents ask at the same moment", async () => {
    await setLimit(3);
    const all = await Promise.all(Array.from({ length: 8 }, () => insertAgent()));
    for (const agent of all) await queueRun(agent, 5);
    // A second service in the same process must share the same pool.
    const other = heartbeatService(db);
    await Promise.all([
      heartbeat.resumeQueuedRuns(), other.resumeQueuedRuns(),
      ...all.map((agent, i) => (i % 2 ? heartbeat : other).resumeQueuedRunsForAgent(agent.companyId, agent.agentId)),
    ]);
    expect(await idsWithStatus("running")).toHaveLength(3);
    expect(await idsWithStatus("queued")).toHaveLength(5);
  });

  it("starts only the requested agent until the first full pass", async () => {
    await setLimit(5);
    const [a, b] = [await insertAgent(), await insertAgent()];
    const waitsForRecovery = await queueRun(a, 30);
    const b1 = await queueRun(b, 1);
    await heartbeat.resumeQueuedRunsForAgent(b.companyId, b.agentId);
    expect(await idsWithStatus("running")).toEqual([b1]);
    expect(await idsWithStatus("queued")).toEqual([waitsForRecovery]);
    await heartbeat.resumeQueuedRuns();
    expect(await idsWithStatus("running")).toEqual([waitsForRecovery, b1].sort());
  });

  it("does not count a run in the reserved voice slot", async () => {
    await setLimit(1);
    const a = await insertAgent();
    await db.insert(heartbeatRuns).values({ id: randomUUID(), ...a, invocationSource: "on_demand",
      status: "running", runnerProfileJson: { voiceTurn: { version: 1 } } });
    const release = await reserveInstanceRunSlot(db, randomUUID(), 1);
    expect(release).not.toBeNull();
    expect(await reserveInstanceRunSlot(db, randomUUID(), 1)).toBeNull();
    release!();
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.status, "running"));
  });

  it("starts waiting work after the limit is raised, and keeps running work after it is lowered", async () => {
    await setLimit(1);
    const a = await insertAgent();
    const runs = [await queueRun(a, 3), await queueRun(a, 2), await queueRun(a, 1)];
    await heartbeat.resumeQueuedRuns();
    expect(await idsWithStatus("running")).toEqual([runs[0]]);
    await setLimit(2);
    await heartbeat.resumeQueuedRunsAfterDrain();
    expect(await idsWithStatus("running")).toEqual([runs[0], runs[1]].sort());
    await setLimit(1);
    await heartbeat.resumeQueuedRunsAfterDrain();
    expect(await idsWithStatus("running")).toEqual([runs[0], runs[1]].sort());
    expect(await idsWithStatus("queued")).toEqual([runs[2]]);
  });
});

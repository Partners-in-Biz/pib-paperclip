// PAR-17088 (plan PAR-16697 rev 11b59a5d, "Target design" 1; census PAR-16710
// 1a #9/#10): a plugin's requestWakeup(s) uses the actor the plugin names as
// the wake's cause. A member the plugin names makes the run that member's; an
// agent run it names makes the run copy that run; the host-proven tool run is
// used when the plugin names none. No actor: the plugin's own job. A named
// actor core cannot verify is refused (`none`), never a job.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import type { WorkerHostCallContext } from "@paperclipai/plugin-sdk";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import { buildHostServices } from "../services/plugin-host-services.ts";
import { classifyPluginCaller } from "../services/run-plugin-caller.ts";
import { initializeRunIdentity } from "../services/run-identity.ts";
import { WAKE_CAUSE_CONTEXT_KEY } from "../services/heartbeat/causing-actor.ts";

const mockAdapterExecute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null,
  summary: "Plugin wake cause test run.", provider: "test", model: "test-model",
})));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

const support = await getEmbeddedPostgresTestSupport();

describe("plugin wake causing actor database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

const eventBusStub = {
  forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }),
} as unknown as Parameters<typeof buildHostServices>[3];

(support.supported ? describe : describe.skip)("plugin requestWakeup causing actor (PAR-17088)", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-wake-cause-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 30_000);

  afterEach(async () => {
    runningProcesses.clear();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    // Every test seeds its own company, so rows are left for the database cleanup.
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  // A member without any grant ("member-no-grant"), an agent with an open issue.
  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Wake cause",
      issuePrefix: `W${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "owner-user" });
    for (const id of ["owner-user", "member-no-grant"]) {
      await db.insert(authUsers).values({ id, name: id, email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() })
        .onConflictDoNothing();
    }
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: "owner-user", status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: "member-no-grant", status: "active", membershipRole: "member" },
    ]);
    await db.insert(agents).values({ id: agentId, companyId, name: "Builder", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Plugin task", status: "todo",
      priority: "medium", assigneeAgentId: agentId });
    return { companyId, agentId, issueId };
  }

  /** A finished run of the agent in the company (the "acting run"). */
  async function actingRun(companyId: string, agentId: string) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded",
      invocationSource: "on_demand", contextSnapshot: {} }).returning();
    return run!.id;
  }

  const services = () => buildHostServices(db, randomUUID(), "paperclip.wake-cause-test", eventBusStub);

  /** The wake cause the queued run carries, and the class core gives that run. */
  async function causeAndClass(companyId: string, runId: string | null) {
    expect(runId).toBeTruthy();
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId!));
    const cause = (run!.contextSnapshot as Record<string, unknown>)[WAKE_CAUSE_CONTEXT_KEY];
    const klass = await classifyPluginCaller(db, { companyId, runId: runId!, cause: "company_default", responsibleUserId: "owner-user" });
    return { cause, kind: klass.kind, userId: klass.userId, origin: klass.origin };
  }

  it("plugin wake with an actor: the member who clicked is the cause; the run is theirs, not agent service", async () => {
    const s = await seed();
    const result = await services().issues.requestWakeup({ issueId: s.issueId, companyId: s.companyId,
      reason: "A person gave feedback on your draft", actorUserId: "member-no-grant" });
    expect(await causeAndClass(s.companyId, result.runId)).toEqual({
      cause: { type: "user", userId: "member-no-grant" }, kind: "person", userId: "member-no-grant", origin: null,
    });
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, s.agentId));
    expect(wake).toMatchObject({ requestedByActorType: "user", requestedByActorId: "member-no-grant" });
  });

  it("batch wake with an actor: each run is the member's", async () => {
    const s = await seed();
    const [result] = await services().issues.requestWakeups({ issueIds: [s.issueId], companyId: s.companyId,
      reason: "Owner replied", actorUserId: "member-no-grant" });
    expect((await causeAndClass(s.companyId, result!.runId)).kind).toBe("person");
  });

  it("an agent run the plugin names is the cause; its agent comes from the run row", async () => {
    const s = await seed();
    const runId = await actingRun(s.companyId, s.agentId);
    const result = await services().issues.requestWakeup({ issueId: s.issueId, companyId: s.companyId,
      reason: "Seat asked", actorRunId: runId, actorAgentId: s.agentId });
    expect((await causeAndClass(s.companyId, result.runId)).cause).toEqual({ type: "agent", agentId: s.agentId, runId });
  });

  it("Unassigned todo auto-routed with creating runId inherits creating run's class (agent_service and person)", async () => {
    const s = await seed();
    // 1. Creating run is an agent_service (routine_schedule) run -> routed wake classifies as agent_service.
    const serviceRunId = await actingRun(s.companyId, s.agentId);
    await db.update(heartbeatRuns)
      .set({ contextSnapshot: { [WAKE_CAUSE_CONTEXT_KEY]: { type: "system", origin: "routine_schedule" } } })
      .where(eq(heartbeatRuns.id, serviceRunId));
    await initializeRunIdentity(db, {
      companyId: s.companyId,
      runId: serviceRunId,
      responsibleUserId: "owner-user",
      cause: "company_default",
    });
    const serviceWake = await services().issues.requestWakeup({
      issueId: s.issueId,
      companyId: s.companyId,
      reason: "Unassigned todo auto-routed",
      idempotencyKey: "auto-route-service",
      actorRunId: serviceRunId,
      actorAgentId: s.agentId,
    });
    expect(await causeAndClass(s.companyId, serviceWake.runId)).toEqual({
      cause: { type: "agent", agentId: s.agentId, runId: serviceRunId },
      kind: "agent_service",
      userId: null,
      origin: "routine_schedule",
    });
    await drainHeartbeatRunsToQuiescence(db, heartbeat);

    // 2. Creating run is a limited member's person run -> routed wake stays that member's person run.
    const p = await seed();
    const personRunId = await actingRun(p.companyId, p.agentId);
    await db.update(heartbeatRuns)
      .set({ contextSnapshot: { [WAKE_CAUSE_CONTEXT_KEY]: { type: "user", userId: "member-no-grant" } } })
      .where(eq(heartbeatRuns.id, personRunId));
    await initializeRunIdentity(db, {
      companyId: p.companyId,
      runId: personRunId,
      responsibleUserId: "owner-user",
      cause: "company_default",
    });
    const personWake = await services().issues.requestWakeup({
      issueId: p.issueId,
      companyId: p.companyId,
      reason: "Unassigned todo auto-routed",
      idempotencyKey: "auto-route-person",
      actorRunId: personRunId,
      actorAgentId: p.agentId,
    });
    expect(await causeAndClass(p.companyId, personWake.runId)).toEqual({
      cause: { type: "agent", agentId: p.agentId, runId: personRunId },
      kind: "person",
      userId: "member-no-grant",
      origin: null,
    });
  });

  it("the host-proven tool run is the cause when the plugin names none", async () => {
    const s = await seed();
    const runId = await actingRun(s.companyId, s.agentId);
    const context = { invocationScope: { companyId: s.companyId, toolRun: { agentId: s.agentId, runId } } } as WorkerHostCallContext;
    const result = await services().issues.requestWakeup({ issueId: s.issueId, companyId: s.companyId, reason: "Tool" }, context);
    expect((await causeAndClass(s.companyId, result.runId)).cause).toEqual({ type: "agent", agentId: s.agentId, runId });
  });

  it("no actor: the plugin's own job, agent service with origin plugin_job", async () => {
    const s = await seed();
    const result = await services().issues.requestWakeup({ issueId: s.issueId, companyId: s.companyId, reason: "Nightly" });
    expect(await causeAndClass(s.companyId, result.runId)).toEqual({
      cause: { type: "system", origin: "plugin_job" }, kind: "agent_service", userId: null, origin: "plugin_job",
    });
  });

  it("a named actor core cannot verify is refused (none), never a job", async () => {
    const s = await seed();
    const other = await seed();
    const otherRun = await actingRun(other.companyId, other.agentId);
    const ownRun = await actingRun(s.companyId, s.agentId);
    const cases = [
      { actorUserId: "not-a-member" },
      { actorRunId: otherRun, actorAgentId: other.agentId }, // a run of another company
      { actorRunId: ownRun, actorAgentId: other.agentId }, // the named agent is not the run's
      { actorAgentId: s.agentId }, // an agent with no run cannot be classed
    ];
    for (const [index, actor] of cases.entries()) {
      const result = await services().issues.requestWakeup({ issueId: s.issueId, companyId: s.companyId,
        reason: `case ${index}`, idempotencyKey: `case-${index}`, ...actor });
      const got = await causeAndClass(s.companyId, result.runId);
      expect(got).toMatchObject({ cause: { type: "system", origin: "plugin_request" }, kind: "none" });
      await drainHeartbeatRunsToQuiescence(db, heartbeat);
    }
  });
});

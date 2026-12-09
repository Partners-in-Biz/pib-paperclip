// PAR-17088 (plan PAR-16697 rev 11b59a5d, "Verification" stage 1; census
// PAR-16710 1a): a wake a member causes through a real route starts a run whose
// plugin caller is that member (`person`), never `agent_service`. An agent-key
// actor whose run works for the member copies that run's class.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, agentWakeupRequests, agents, approvals, authUsers, companies, companyMemberships,
  connectionIntentDeliveries, createDb, issueApprovals, issueThreadInteractions, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";
import { approvalRoutes } from "../routes/approvals.js";
import { connectionIntentBoardRoutes } from "../routes/connection-intents.js";
import { issueRoutes } from "../routes/issues.js";
import { runningProcesses } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { loadActorMemberships } from "../services/member-restriction/actor-memberships.js";
import { buildHostServices } from "../services/plugin-host-services.ts";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { listRunIdentityContexts } from "../services/run-identity.ts";

const mockAdapterExecute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null,
  summary: "Person-caused wake class test run.", provider: "test", model: "test-model",
})));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

type Actor = Express.Request["actor"];

// Route wakes are queued asynchronously and each case polls for its run.
vi.setConfig({ testTimeout: 60_000 });

const support = await getEmbeddedPostgresTestSupport();

describe("person-caused wake classes database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("person-caused wake classes (PAR-17088)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let app: express.Express;
  let actor: Actor;

  const as = (who: Actor) => {
    actor = who;
    return request(app);
  };
  const boardFor = async (userId: string): Promise<Actor> => {
    const memberships = await loadActorMemberships(db, { userId, activeOnly: true });
    return {
      type: "board", userId, source: "session", isInstanceAdmin: false, memberships,
      companyIds: memberships.map((row: { companyId: string }) => row.companyId),
    } as Actor;
  };
  const eventBusStub = {
    forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }),
  } as unknown as Parameters<typeof buildHostServices>[3];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-person-caused-wake-classes-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", issueRoutes(db, {} as never));
    app.use("/api", approvalRoutes(db));
    app.use("/api", agentRoutes(db));
    app.use("/api", connectionIntentBoardRoutes(db, heartbeat));
    app.use(errorHandler);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 60_000);

  /**
   * Company `off` (rule H does not bind), owner O, a plain `member` M with only
   * the role's default grants, and two agents: X (works for nobody in particular)
   * and Y (the agent the cases wake).
   */
  async function seed() {
    const companyId = randomUUID();
    const ownerId = `owner-${randomUUID()}`;
    const memberId = `member-${randomUUID()}`;
    await db.insert(companies).values({
      id: companyId, name: "Person wake classes", issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      memberRestrictionMode: "off", requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: ownerId,
    });
    const now = new Date();
    await db.insert(authUsers).values([ownerId, memberId].map((id) => ({
      id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now,
    })));
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerId, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: memberId, status: "active", membershipRole: "member" },
    ]);
    for (const [principalId, membershipRole] of [[ownerId, "owner"], [memberId, "member"]] as const) {
      await ensureHumanRoleDefaultGrants(db, { companyId, principalId, membershipRole, grantedByUserId: null });
    }
    const [x, y] = await db.insert(agents).values(["X", "Y"].map((name) => ({
      companyId, name, role: "engineer", status: "idle", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    }))).returning();
    const memberships = await loadActorMemberships(db, { userId: memberId, activeOnly: true });
    return { companyId, ownerId, memberId, memberships, agentX: x!.id, agentY: y!.id };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  async function issue(s: Seed, assigneeAgentId: string | null, status = "todo", extra: Partial<typeof issues.$inferInsert> = {}) {
    const [row] = await db.insert(issues).values({
      companyId: s.companyId, title: "Task", status, assigneeAgentId,
      createdByUserId: s.ownerId, responsibleUserId: s.ownerId, ...extra,
    }).returning();
    return row!.id;
  }

  /**
   * The run the wake from `requestedById` started. Route wakes are queued
   * asynchronously, so poll for the wake request's run; other wakes of the agent
   * (disposition repairs) are system wakes and are not matched.
   */
  async function runOfWake(agentId: string, requestedById: string): Promise<string> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await drainHeartbeatRunsToQuiescence(db, heartbeat);
      const wakes = await db.select({ runId: agentWakeupRequests.runId }).from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, agentId), eq(agentWakeupRequests.requestedByActorId, requestedById)));
      const runId = wakes.find((wake) => wake.runId)?.runId;
      if (runId) return runId;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const seen = await db.select({ reason: agentWakeupRequests.reason, status: agentWakeupRequests.status,
      by: agentWakeupRequests.requestedByActorId, runId: agentWakeupRequests.runId }).from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    throw new Error(`no run of agent ${agentId} was started by ${requestedById}; wakes: ${JSON.stringify(seen)}`);
  }

  /** The stored plugin-caller class of the run a wake started (its last identity revision). */
  async function wokenClass(companyId: string, agentId: string, requestedById: string) {
    const runId = await runOfWake(agentId, requestedById);
    const contexts = await listRunIdentityContexts(db, companyId, runId);
    expect(contexts.length).toBeGreaterThan(0);
    return contexts.at(-1)!;
  }

  /**
   * Never agent service: a person's run. Which person is rule 1's: core's run
   * person when it names one (with rule H off that can be the task's person,
   * see member-restriction-h1-run-person), else the member who caused it.
   */
  function expectPerson(context: { pluginCallerKind: string | null; pluginCallerUserId: string | null }, userId: string, s?: Seed) {
    expect(context.pluginCallerKind).not.toBe("agent_service");
    expect(context.pluginCallerKind).toBe("person");
    expect(s ? [userId, s.ownerId] : [userId]).toContain(context.pluginCallerUserId);
  }

  const agentActor = (s: Seed, agentId: string, runId: string, source: "agent_jwt" | "agent_key"): Actor => ({
    type: "agent", companyId: s.companyId, agentId, runId, source,
    onBehalfOfUserId: s.memberId, onBehalfOfMemberships: s.memberships,
  }) as unknown as Actor;

  const memberWakeBody = { source: "on_demand", triggerDetail: "manual", reason: "Please look" };

  it("1 assignment: M assigns an unassigned task to Y (PATCH /issues/:id)", async () => {
    const s = await seed();
    const issueId = await issue(s, null);
    const res = await as(await boardFor(s.memberId)).patch(`/api/issues/${issueId}`).send({ assigneeAgentId: s.agentY });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectPerson(await wokenClass(s.companyId, s.agentY, s.memberId), s.memberId, s);
  });

  it("2 comment: M comments on Y's task (POST /issues/:id/comments)", async () => {
    const s = await seed();
    const issueId = await issue(s, s.agentY);
    const res = await as(await boardFor(s.memberId)).post(`/api/issues/${issueId}/comments`).send({ body: "Please continue." });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expectPerson(await wokenClass(s.companyId, s.agentY, s.memberId), s.memberId, s);
  });

  // 3 mention: an issue comment's agent link wakes no agent in core today; the
  // mention wake is the Planning Canvas comment route, covered in
  // planning-canvas-comments-wakes.test.ts ("mention create").

  it("4 interaction answer: M answers a question Y asked (POST /issues/:id/interactions/:id/respond)", async () => {
    const s = await seed();
    const issueId = await issue(s, s.agentY, "in_review");
    const ask = await issueThreadInteractionService(db).create({ id: issueId, companyId: s.companyId }, {
      kind: "ask_user_questions", continuationPolicy: "wake_assignee", payload: { version: 1, questions: [
        { id: "scope", prompt: "Scope?", required: true, selectionMode: "single", options: [{ id: "all", label: "All" }] },
      ] },
    }, { agentId: s.agentY });
    const res = await as(await boardFor(s.memberId)).post(`/api/issues/${issueId}/interactions/${ask.id}/respond`)
      .send({ answers: [{ questionId: "scope", optionIds: ["all"] }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectPerson(await wokenClass(s.companyId, s.agentY, s.memberId), s.memberId, s);
  });

  it("5 approval: M approves an approval Y requested (POST /approvals/:id/approve)", async () => {
    const s = await seed();
    const issueId = await issue(s, s.agentY, "in_review");
    const [approval] = await db.insert(approvals).values({
      companyId: s.companyId, type: "request_board_approval", payload: { title: "Y's request" },
      requestedByAgentId: s.agentY, status: "pending",
    }).returning();
    await db.insert(issueApprovals).values({ companyId: s.companyId, issueId, approvalId: approval!.id });
    const res = await as(await boardFor(s.memberId)).post(`/api/approvals/${approval!.id}/approve`).send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectPerson(await wokenClass(s.companyId, s.agentY, s.memberId), s.memberId, s);
  });

  it("6 manual wake: M wakes Y by hand (POST /agents/:id/wakeup)", async () => {
    const s = await seed();
    const res = await as(await boardFor(s.memberId)).post(`/api/agents/${s.agentY}/wakeup`).send(memberWakeBody);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expectPerson(await wokenClass(s.companyId, s.agentY, s.memberId), s.memberId, s);
  });

  /** X's run, started by M's manual wake, so it carries M's class; and a task of Y's that names nobody. */
  async function memberRunOfX(s: Seed) {
    const wake = await as(await boardFor(s.memberId)).post(`/api/agents/${s.agentX}/wakeup`).send(memberWakeBody);
    expect(wake.status, JSON.stringify(wake.body)).toBe(202);
    const xRunId = await runOfWake(s.agentX, s.memberId);
    const issueId = await issue(s, s.agentY, "todo", { createdByUserId: null, responsibleUserId: null });
    return { xRunId, issueId };
  }

  it("7 run token: X's run that works for M comments on Y's task; Y's run copies M's class", async () => {
    const s = await seed();
    const { xRunId, issueId } = await memberRunOfX(s);
    const res = await as(agentActor(s, s.agentX, xRunId, "agent_jwt")).post(`/api/issues/${issueId}/comments`).send({ body: "Over to Y." });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const yClass = await wokenClass(s.companyId, s.agentY, s.agentX);
    expect(yClass.pluginCallerKind).not.toBe("agent_service");
    expectPerson(yClass, s.memberId, s);
  });

  it("7 agent key with a run header: the header proves no run (PAR-17662 rule 2); Y's run is none, never agent service", async () => {
    const s = await seed();
    const { xRunId, issueId } = await memberRunOfX(s);
    const res = await as(agentActor(s, s.agentX, xRunId, "agent_key")).post(`/api/issues/${issueId}/comments`).send({ body: "Over to Y." });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const yClass = await wokenClass(s.companyId, s.agentY, s.agentX);
    expect(yClass.pluginCallerKind).toBe("none");
  });

  it("8 connection intent: M declines the connection Y asked for (POST /connection-intents/:id/decline)", async () => {
    const s = await seed();
    const issueId = await issue(s, s.agentY, "in_progress");
    const [intent] = await db.insert(issueThreadInteractions).values({
      companyId: s.companyId, issueId, kind: "connection_intent", status: "pending", continuationPolicy: "wake_assignee",
      addresseeUserId: s.memberId, createdByAgentId: s.agentY,
      payload: { version: 1, requestingAgentId: s.agentY, requestingAgentName: "Y", serviceSlug: "notion", serviceName: "Notion", phase: "requested" },
    } as typeof issueThreadInteractions.$inferInsert).returning();
    await db.insert(connectionIntentDeliveries).values({ interactionId: intent!.id, companyId: s.companyId, nextAttemptAt: new Date() });
    const res = await as(await boardFor(s.memberId)).post(`/api/connection-intents/${intent!.id}/decline`).send({ reason: "Not now" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectPerson(await wokenClass(s.companyId, s.agentY, s.memberId), s.memberId, s);
  });

  it("9 plugin-made task: a plugin creates Y's task for M and wakes it with M as the actor", async () => {
    const s = await seed();
    const services = buildHostServices(db, randomUUID(), "paperclip.person-wake-classes", eventBusStub);
    const created = await services.issues.create({
      companyId: s.companyId, title: "Plugin task", assigneeAgentId: s.agentY, status: "todo", actorUserId: s.memberId,
    });
    const result = await services.issues.requestWakeup({ issueId: created.id, companyId: s.companyId,
      reason: "Member asked for this", actorUserId: s.memberId });
    expect(result.runId).toBeTruthy();
    expectPerson(await wokenClass(s.companyId, s.agentY, s.memberId), s.memberId, s);
  });

  it("10 plugin wake with an actor: a plugin wakes Y on Owner's task for M", async () => {
    const s = await seed();
    const issueId = await issue(s, s.agentY);
    const services = buildHostServices(db, randomUUID(), "paperclip.person-wake-classes", eventBusStub);
    const result = await services.issues.requestWakeup({ issueId, companyId: s.companyId,
      reason: "A person gave feedback", actorUserId: s.memberId });
    expect(result.runId).toBeTruthy();
    expectPerson(await wokenClass(s.companyId, s.agentY, s.memberId), s.memberId, s);
  });
});

// PAR-17662 (plan PAR-16697 rev 4; spec acceptance 1-3): an assignment an
// agent makes through a real route wakes the assignee with the assigning run as
// its cause, but only when the agent's own run token proved that run. The woken
// run is classed as the causing run, the reader keeps that class at call time,
// and under rule H the restricted member the causing run works for becomes the
// woken run's person.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, agentWakeupRequests, agents, authUsers, companies, companyMemberships,
  createDb, heartbeatRuns, principalPermissionGrants,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { runningProcesses } from "../adapters/index.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import {
  WAKE_CAUSE_CONTEXT_KEY, WAKE_CAUSING_ACTOR_CONTEXT_KEY, causingPersonFor, type WakeCausingActor,
} from "../services/heartbeat/causing-actor.js";
import { loadActorMemberships } from "../services/member-restriction/actor-memberships.js";
import { pluginCallerForRun } from "../services/member-restriction/plugin-acting-person.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { initializeRunIdentity, listRunIdentityContexts } from "../services/run-identity.ts";

const mockAdapterExecute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null,
  summary: "Agent assignment wake cause test run.", provider: "test", model: "test-model",
})));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

type Actor = Express.Request["actor"];

// Route wakes are queued asynchronously and each case polls for its run.
vi.setConfig({ testTimeout: 60_000 });

const support = await getEmbeddedPostgresTestSupport();

describe("agent assignment wake cause database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("agent-caused assignment wakes carry the causing run (PAR-17662)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let app: express.Express;
  let actor: Actor;

  const as = (who: Actor) => {
    actor = who;
    return request(app);
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-assignment-wake-cause-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", issueRoutes(db, {} as never));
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
   * Owner O, member M (restricted when `mode` is not `off`, and then allowed to
   * instruct X and Y), agents X (assigns) and Y (is assigned). Without a
   * company default person (`defaultPerson: false`) a run with no person names
   * nobody, so its task names nobody and rule 5 classes the woken run.
   */
  async function seed(mode: "off" | "enforce" = "off", options: { defaultPerson?: boolean } = {}) {
    const companyId = randomUUID();
    const ownerId = `owner-${randomUUID()}`;
    const memberId = `member-${randomUUID()}`;
    await db.insert(companies).values({
      id: companyId, name: "Agent assignment wake cause", issuePrefix: `A${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      memberRestrictionMode: mode, requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: options.defaultPerson === false ? null : ownerId,
    });
    const [x, y] = await db.insert(agents).values(["X", "Y"].map((name) => ({
      companyId, name, role: "engineer", status: "idle", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    }))).returning();
    const now = new Date();
    await db.insert(authUsers).values([ownerId, memberId].map((id) => ({
      id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now,
    })));
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerId, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: memberId, status: "active", membershipRole: "operator",
        restricted: mode !== "off", restrictedAgentIds: [x!.id, y!.id] },
    ]);
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: ownerId, membershipRole: "owner", grantedByUserId: null });
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: memberId, membershipRole: "operator", grantedByUserId: null });
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "user", principalId: memberId, permissionKey: "tasks:assign",
    }).onConflictDoNothing();
    const memberships = await loadActorMemberships(db, { userId: memberId, activeOnly: true });
    return {
      companyId, ownerId, memberId, memberships, agentX: x!.id, agentY: y!.id,
      defaultPerson: options.defaultPerson === false ? null : ownerId,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  /**
   * X's running run, classed as the heartbeat classes it. Without `person` it is
   * system work of a listed origin (`agent_service`); with `person` it works
   * for that person (`person`).
   */
  async function xRun(s: Seed, person?: string) {
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: s.companyId, agentId: s.agentX, invocationSource: "assignment", status: "running", startedAt: new Date(),
      responsibleUserId: person ?? null,
      contextSnapshot: { [WAKE_CAUSE_CONTEXT_KEY]: person ? { type: "user", userId: person } : { type: "system", origin: "routine_schedule" } },
    }).returning();
    await initializeRunIdentity(db, {
      companyId: s.companyId, runId: run!.id, responsibleUserId: person ?? s.defaultPerson, cause: person ? "dispatch" : "company_default",
    });
    const [context] = (await listRunIdentityContexts(db, s.companyId, run!.id)).slice(-1);
    return { runId: run!.id, kind: context!.pluginCallerKind, userId: context!.pluginCallerUserId, origin: context!.pluginCallerOrigin };
  }

  const xActor = (s: Seed, runId: string, source: "agent_jwt" | "agent_key", person: string | null = null): Actor => ({
    type: "agent", companyId: s.companyId, agentId: s.agentX, runId, source,
    onBehalfOfUserId: person, ...(person ? { onBehalfOfMemberships: s.memberships } : {}),
  }) as unknown as Actor;

  /** POST /companies/:id/issues as X, assigning the new task to Y. */
  async function assignToY(s: Seed, who: Actor) {
    const res = await as(who).post(`/api/companies/${s.companyId}/issues`)
      .send({ title: "Over to Y", status: "todo", assigneeAgentId: s.agentY });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  }

  /** Y's run the assignment wake started, with its wake cause and stored class. */
  async function yRun(s: Seed, issueId: string) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await drainHeartbeatRunsToQuiescence(db, heartbeat);
      const wakes = await db.select({ runId: agentWakeupRequests.runId, payload: agentWakeupRequests.payload })
        .from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, s.agentY), eq(agentWakeupRequests.reason, "issue_assigned")));
      const runId = wakes.find((wake) => wake.runId && (wake.payload as { issueId?: string } | null)?.issueId === issueId)?.runId;
      if (runId) {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
        const context = (run!.contextSnapshot ?? {}) as Record<string, unknown>;
        const [identity] = (await listRunIdentityContexts(db, s.companyId, runId)).slice(-1);
        return {
          runId, responsibleUserId: run!.responsibleUserId,
          wakeCause: context[WAKE_CAUSE_CONTEXT_KEY] as { type: string; runId?: string | null } | undefined,
          stamped: context[WAKE_CAUSING_ACTOR_CONTEXT_KEY] as WakeCausingActor | undefined,
          kind: identity!.pluginCallerKind, userId: identity!.pluginCallerUserId, origin: identity!.pluginCallerOrigin,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`no assignment run of Y for task ${issueId}`);
  }

  /** The reader at call time, as Y's own run token would call while Y runs. */
  async function readerKind(s: Seed, runId: string) {
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runId));
    try {
      return await pluginCallerForRun(db, { companyId: s.companyId, runId, proven: true });
    } finally {
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    }
  }

  it("1 run token: X's agent_service run assigns a task to Y; Y's wake names X's run and Y is agent_service", async () => {
    const s = await seed("off", { defaultPerson: false });
    const x = await xRun(s);
    expect(x.kind).toBe("agent_service");
    const y = await yRun(s, await assignToY(s, xActor(s, x.runId, "agent_jwt")));
    expect(y.wakeCause).toMatchObject({ type: "agent", agentId: s.agentX, runId: x.runId });
    expect(y.kind).toBe("agent_service");
    expect(y.origin).toBe(x.origin);
    expect((await readerKind(s, y.runId)).kind).toBe("agent_service");
  });

  it("1 run token: X's person run assigns a task to Y; Y is the same person", async () => {
    const s = await seed();
    const x = await xRun(s, s.ownerId);
    expect(x).toMatchObject({ kind: "person", userId: s.ownerId });
    const y = await yRun(s, await assignToY(s, xActor(s, x.runId, "agent_jwt", s.ownerId)));
    expect(y.wakeCause).toMatchObject({ type: "agent", runId: x.runId });
    expect(y).toMatchObject({ kind: "person", userId: s.ownerId });
    expect((await readerKind(s, y.runId)).kind).toBe("person");
  });

  it("2 long-lived key with a run header: Y's wake names no run and Y is none", async () => {
    const s = await seed("off", { defaultPerson: false });
    const x = await xRun(s);
    const y = await yRun(s, await assignToY(s, xActor(s, x.runId, "agent_key")));
    expect(y.wakeCause).toMatchObject({ type: "agent", agentId: s.agentX, runId: null });
    expect(y.kind).toBe("none");
    expect((await readerKind(s, y.runId)).kind).toBe("none");
  });

  it("3 rule H: a restricted member's run assigns a task; Y's run works for the member and carries him", async () => {
    const s = await seed("enforce");
    const x = await xRun(s, s.memberId);
    const y = await yRun(s, await assignToY(s, xActor(s, x.runId, "agent_jwt", s.memberId)));
    expect(y.wakeCause).toMatchObject({ type: "agent", runId: x.runId });
    // H1: the stamped cause now names the member's run, so rule H binds the member as its causing person.
    expect(y.stamped).toMatchObject({ type: "agent", agentId: s.agentX, runId: x.runId });
    expect(await causingPersonFor(db, s.companyId, y.stamped)).toEqual({ personId: s.memberId, mode: "enforce" });
    expect(y.responsibleUserId).toBe(s.memberId);
    expect((await readerKind(s, y.runId)).people).toContain(s.memberId);
  });
});

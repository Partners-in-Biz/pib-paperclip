import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, activityLog, agentRuntimeState, agentTaskSessions, agentWakeupRequests, agents,
  authUsers, companies, companyMemberships, companySkills, costEvents, createDb, heartbeatRunEvents, heartbeatRuns,
  issueComments, issues, runIdentityContexts, type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import { createHeartbeatRunPreparation, type WakeupOptions } from "../services/heartbeat/run-preparation.js";
import { restrictedTaskPersonFor, taskSessionPersonChanged } from "../services/heartbeat/task-person.js";
import { initializeRunIdentity, reserveSteeredIdentity } from "../services/run-identity.js";
import { systemCausingActor } from "../services/heartbeat/causing-actor.js";

/**
 * PAR-15255 3.2 (G3, G20, G21): under `enforce` a run on a task that a
 * restricted member R owns or created works for R, whoever caused the start.
 * One test per wake class, through the seed function and through claim;
 * controls (O's own task, ancestors, cycle, two restricted people, another
 * company); the agent list after every derive; a fresh session on a person
 * change; `off`, `report` and the kill switch keep today's person.
 */

const mockAdapterExecute = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null,
  summary: "Task person test run.", provider: "test", model: "test-model",
})));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

/**
 * Every caller of the walk (wake queue, claim, preparation, steering) sees it
 * fail while `walkFails.on`. With `walkAnswer.personId` set, calls after the
 * first `afterCalls` answer that person: the task changed between two derives.
 */
const walkFails = vi.hoisted(() => ({ on: false }));
const walkAnswer = vi.hoisted(() => ({ calls: 0, afterCalls: 0, personId: null as string | null }));
vi.mock("../services/heartbeat/task-person.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat/task-person.js")>();
  const { memberRestrictionUnavailable } = await import("../services/member-restriction/resolver.js");
  return {
    ...actual,
    restrictedTaskPersonFor: (...args: Parameters<typeof actual.restrictedTaskPersonFor>) => {
      walkAnswer.calls += 1;
      if (walkFails.on) return Promise.reject(memberRestrictionUnavailable(new Error("fixture: walk failed")));
      if (walkAnswer.personId && walkAnswer.calls > walkAnswer.afterCalls) return Promise.resolve(walkAnswer.personId);
      return actual.restrictedTaskPersonFor(...args);
    },
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  walkFails.on = false;
  Object.assign(walkAnswer, { calls: 0, afterCalls: 0, personId: null });
});

describe("task person without a database", () => {
  it("answers 503 MEMBER_RESTRICTION_UNAVAILABLE when the read fails", async () => {
    const failing = { select: vi.fn(() => { throw new Error("connection lost"); }), execute: vi.fn() } as unknown as Db;
    await expect(restrictedTaskPersonFor(failing, "company-1", "issue-1"))
      .rejects.toMatchObject({ status: 503, details: { code: "MEMBER_RESTRICTION_UNAVAILABLE" } });
  });

  it.each(["off", "report", null] as const)("reads nothing when the caller knows the mode is %s", async (knownMode) => {
    const select = vi.fn();
    const execute = vi.fn();
    const db = { select, execute } as unknown as Db;
    await expect(restrictedTaskPersonFor(db, "company-1", "issue-1", knownMode)).resolves.toBeNull();
    await expect(taskSessionPersonChanged(db, { companyId: "company-1", agentId: "agent-1", adapterType: "codex_local",
      taskKey: "issue-1", personId: "user-1", knownMode })).resolves.toBe(false);
    expect(select).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("a known mode the resolver would refuse is 503 MEMBER_RESTRICTION_UNAVAILABLE", async () => {
    const db = { select: vi.fn(), execute: vi.fn() } as unknown as Db;
    await expect(restrictedTaskPersonFor(db, "company-1", "issue-1", "broken"))
      .rejects.toMatchObject({ status: 503, details: { code: "MEMBER_RESTRICTION_UNAVAILABLE" } });
  });

  it("the kill switch wins over a known `enforce`", async () => {
    vi.stubEnv("PAPERCLIP_MEMBER_RESTRICTION", "off");
    const db = { select: vi.fn(), execute: vi.fn() } as unknown as Db;
    await expect(restrictedTaskPersonFor(db, "company-1", "issue-1", "enforce")).resolves.toBeNull();
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("reads nothing with the kill switch `off`", async () => {
    vi.stubEnv("PAPERCLIP_MEMBER_RESTRICTION", "off");
    const select = vi.fn();
    const execute = vi.fn();
    await expect(restrictedTaskPersonFor({ select, execute } as unknown as Db, "company-1", "issue-1")).resolves.toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe("task person database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

type Mode = "off" | "report" | "enforce";

(support.supported ? describe : describe.skip)("the task's restricted person wins (PAR-15255 3.2)", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-member-restriction-task-person-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    for (const table of [issueComments, activityLog, heartbeatRunEvents, costEvents, agentTaskSessions, runIdentityContexts,
      heartbeatRuns, agentWakeupRequests, agentRuntimeState, issues, agents, companySkills, companyMemberships, companies,
      authUsers]) await db.delete(table);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 60_000);

  async function company(mode: Mode) {
    const id = randomUUID();
    await db.insert(companies).values({
      id, name: `Task person ${mode}`, issuePrefix: `T${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      memberRestrictionMode: mode,
    });
    return id;
  }

  async function person(companyId: string, role: string, label: string, restrictedAgentIds?: string[]) {
    const id = `${label}-${randomUUID()}`;
    await db.insert(authUsers).values({ id, name: label, email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: id, membershipRole: role, status: "active",
      ...(restrictedAgentIds ? { restricted: true, restrictedAgentIds } : {}),
    });
    return id;
  }

  async function agent(companyId: string, name: string) {
    const [row] = await db.insert(agents).values({
      companyId, name, role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    }).returning();
    return row!.id;
  }

  async function task(companyId: string, values: Partial<typeof issues.$inferInsert> = {}) {
    const [row] = await db.insert(issues).values({ companyId, title: "Task", status: "todo", ...values }).returning();
    return row!.id;
  }

  /** Owner O; R restricted with X on his list (Y not); R's task assigned to X. */
  async function seed(mode: Mode = "enforce") {
    const companyId = await company(mode);
    const agentX = await agent(companyId, "X");
    const agentY = await agent(companyId, "Y");
    const ownerId = await person(companyId, "owner", "o");
    const restrictedId = await person(companyId, "operator", "r", [agentX]);
    const issueId = await task(companyId, { assigneeAgentId: agentX, responsibleUserId: restrictedId, createdByUserId: restrictedId });
    return { companyId, ownerId, restrictedId, agentX, agentY, issueId };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  async function priorRun(s: Seed, responsibleUserId: string, agentId = s.agentX) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: s.companyId, agentId, status: "failed",
      invocationSource: "on_demand", responsibleUserId, contextSnapshot: { issueId: s.issueId } }).returning();
    return run!.id;
  }

  /** X's running run for R on R's task, with its first identity context. */
  async function runningRunForR(s: Seed) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: s.companyId, agentId: s.agentX, issueId: s.issueId,
      scopeKind: "issue", status: "running", invocationSource: "assignment", responsibleUserId: s.restrictedId,
      contextSnapshot: { issueId: s.issueId } }).returning();
    const context = await initializeRunIdentity(db, { companyId: s.companyId, runId: run!.id,
      responsibleUserId: s.restrictedId, issueId: s.issueId, cause: "dispatch" });
    await db.update(heartbeatRuns).set({ activeIdentityContextId: context.id }).where(eq(heartbeatRuns.id, run!.id));
    return run!.id;
  }

  async function ownerComment(s: Seed) {
    const [comment] = await db.insert(issueComments).values({
      companyId: s.companyId, issueId: s.issueId, authorUserId: s.ownerId, body: "Please continue.",
    }).returning();
    return comment!.id;
  }

  /** One wake as its writer sends it, and whose run it is today (before 3.2). */
  interface WakeClass {
    today: "owner" | "restricted";
    contextSnapshot: Record<string, unknown>;
    requestedByActorType: "user" | "agent" | "system";
    requestedByActorId: string | null;
    source: NonNullable<WakeupOptions["source"]>;
    triggerDetail: NonNullable<WakeupOptions["triggerDetail"]>;
    routineResponsibleUserId?: string;
    existingRunResponsibleUserId?: string;
    payload?: Record<string, unknown>;
  }

  const byOwner = (s: Seed) => ({ requestedByActorType: "user" as const, requestedByActorId: s.ownerId });
  const bySystem = { requestedByActorType: "system" as const, requestedByActorId: null };
  const wakeClasses: Record<string, (s: Seed) => Promise<WakeClass>> = {
    "owner comment": async (s) => {
      const commentId = await ownerComment(s);
      return { today: "owner", ...byOwner(s), source: "automation", triggerDetail: "system",
        contextSnapshot: { issueId: s.issueId, wakeReason: "issue_commented", wakeCommentId: commentId, commentId } };
    },
    "owner assign": async (s) => ({ today: "restricted", ...byOwner(s), source: "assignment", triggerDetail: "system",
      contextSnapshot: { issueId: s.issueId, wakeReason: "issue_assigned" } }),
    "issue_blockers_resolved": async (s) => ({ today: "restricted", ...bySystem, source: "automation", triggerDetail: "system",
      contextSnapshot: { issueId: s.issueId, wakeReason: "issue_blockers_resolved" } }),
    "issue_children_completed (O completes a child)": async (s) => ({ today: "restricted", ...byOwner(s), source: "automation",
      triggerDetail: "system", contextSnapshot: { issueId: s.issueId, wakeReason: "issue_children_completed" } }),
    "issue_monitor_due": async (s) => ({ today: "restricted", ...bySystem, source: "automation", triggerDetail: "system",
      contextSnapshot: { issueId: s.issueId, wakeReason: "issue_monitor_due" } }),
    "review-stage handoff": async (s) => ({ today: "restricted", ...byOwner(s), source: "automation", triggerDetail: "system",
      contextSnapshot: { issueId: s.issueId, wakeReason: "execution_review_requested", source: "execution_stage" } }),
    "interaction resolved by O": async (s) => ({ today: "owner", ...byOwner(s), source: "automation", triggerDetail: "system",
      contextSnapshot: { issueId: s.issueId, wakeReason: "issue_thread_interaction_answered", responsibleUserId: s.ownerId } }),
    "recovery requeue": async (s) => ({ today: "owner", ...bySystem, source: "automation", triggerDetail: "system",
      contextSnapshot: { issueId: s.issueId, wakeReason: "process_lost_retry", retryOfRunId: await priorRun(s, s.ownerId) } }),
    "stranded requeue": async (s) => ({ today: "owner", ...bySystem, source: "automation", triggerDetail: "system",
      contextSnapshot: { issueId: s.issueId, wakeReason: "stranded_assigned_issue" }, existingRunResponsibleUserId: s.ownerId }),
    "plugin-initiated wake": async (s) => ({ today: "owner", ...bySystem, source: "automation", triggerDetail: "system",
      contextSnapshot: { issueId: s.issueId, wakeReason: "plugin_issue_wakeup_requested", responsibleUserId: s.ownerId } }),
    "timer": async (s) => ({ today: "restricted", ...bySystem, source: "timer", triggerDetail: "system",
      contextSnapshot: { issueId: s.issueId, wakeReason: "heartbeat_timer", wakeSource: "timer" } }),
    "routine whose env names O": async (s) => ({ today: "owner", ...bySystem, source: "automation", triggerDetail: "system",
      contextSnapshot: { issueId: s.issueId, wakeReason: "routine_run" }, routineResponsibleUserId: s.ownerId }),
    "wake coalesced into a run queued for O": async (s) => ({ today: "owner", ...bySystem, source: "automation",
      triggerDetail: "system", contextSnapshot: { issueId: s.issueId, wakeReason: "issue_commented" },
      existingRunResponsibleUserId: s.ownerId }),
  };
  const classNames = Object.keys(wakeClasses);

  async function seedPerson(s: Seed, wake: WakeClass) {
    const preparation = createHeartbeatRunPreparation(db);
    const issueContext = await preparation.getIssueExecutionContext(s.companyId, s.issueId);
    return preparation.resolveResponsibleUserIdForRunSeed({
      companyId: s.companyId, contextSnapshot: { ...wake.contextSnapshot }, issueContext,
      // A routine's env names its person; only a routine run carries one.
      routineEnvContext: wake.routineResponsibleUserId
        ? { routineId: "routine-of-o", env: null, responsibleUserId: wake.routineResponsibleUserId }
        : { routineId: null, env: null, responsibleUserId: null },
      requestedByActorType: wake.requestedByActorType, requestedByActorId: wake.requestedByActorId,
      source: wake.source, triggerDetail: wake.triggerDetail,
      existingRunResponsibleUserId: wake.existingRunResponsibleUserId ?? null,
    });
  }

  /** A run queued for `responsibleUserId` with the class's context, as the queue writes it. */
  async function queuedRun(s: Seed, wake: WakeClass, responsibleUserId: string, agentId = s.agentX) {
    await db.update(issues).set({ assigneeAgentId: agentId }).where(eq(issues.id, s.issueId));
    const [request] = await db.insert(agentWakeupRequests).values({
      companyId: s.companyId, agentId, source: wake.source, triggerDetail: wake.triggerDetail,
      reason: String(wake.contextSnapshot.wakeReason ?? "test"), payload: { issueId: s.issueId, ...wake.payload },
      status: "queued", requestedByActorType: wake.requestedByActorType, requestedByActorId: wake.requestedByActorId,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: s.companyId, agentId, scopeKind: "issue", issueId: s.issueId, invocationSource: wake.source,
      triggerDetail: wake.triggerDetail, status: "queued", responsibleUserId, wakeupRequestId: request!.id,
      contextSnapshot: wake.contextSnapshot,
    }).returning();
    await db.update(agentWakeupRequests).set({ runId: run!.id }).where(eq(agentWakeupRequests.id, request!.id));
    return run!;
  }

  async function finishedRun(runId: string) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      if (run && run.status !== "queued" && run.status !== "running") return run;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]!;
  }

  async function claimed(s: Seed, run: typeof heartbeatRuns.$inferSelect) {
    await heartbeat.resumeQueuedRunsForAgent(s.companyId, run.agentId);
    return finishedRun(run.id);
  }

  describe("one test per wake class", () => {
    it.each(classNames)("enforce, seed function: %s works for R", async (name) => {
      const s = await seed();
      expect(await seedPerson(s, await wakeClasses[name]!(s))).toBe(s.restrictedId);
    });

    it.each(classNames)("enforce, claim of a run queued for O: %s works for R", async (name) => {
      const s = await seed();
      const run = await claimed(s, await queuedRun(s, await wakeClasses[name]!(s), s.ownerId));
      expect(run.status, run.error ?? "").toBe("succeeded");
      expect(run.responsibleUserId).toBe(s.restrictedId);
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
    });

    it.each(classNames.flatMap((name) => (["off", "report", "kill switch"] as const).map((variant) => [variant, name] as const)))(
      "%s, seed function: %s keeps today's person",
      async (variant, name) => {
        const s = await seed(variant === "kill switch" ? "enforce" : variant);
        if (variant === "kill switch") vi.stubEnv("PAPERCLIP_MEMBER_RESTRICTION", "off");
        const wake = await wakeClasses[name]!(s);
        expect(await seedPerson(s, wake)).toBe(wake.today === "owner" ? s.ownerId : s.restrictedId);
      },
    );

    it("enforce: O's manual wake (operator click) on R's task works for R", async () => {
      const s = await seed();
      const wake: WakeClass = { today: "owner", ...byOwner(s), source: "on_demand", triggerDetail: "manual",
        contextSnapshot: { issueId: s.issueId, wakeReason: "manual" }, payload: { manualUserWake: true } };
      const run = await claimed(s, await queuedRun(s, wake, s.ownerId));
      expect(run.responsibleUserId).toBe(s.restrictedId);
    });

    it("off: O's comment through claim keeps O, as today", async () => {
      const s = await seed("off");
      const run = await claimed(s, await queuedRun(s, await wakeClasses["owner comment"]!(s), s.ownerId));
      expect(run.responsibleUserId).toBe(s.ownerId);
    });

    it("enforce: O's comment through the wake queue starts X's run for R", async () => {
      const s = await seed();
      const commentId = await ownerComment(s);
      const run = await heartbeat.wakeup(s.agentX, {
        causingActor: { type: "user", userId: s.ownerId }, ...byOwner(s), source: "automation", triggerDetail: "system",
        reason: "issue_commented", payload: { issueId: s.issueId, commentId },
        contextSnapshot: { issueId: s.issueId, wakeReason: "issue_commented", wakeCommentId: commentId, commentId },
      });
      expect(run).toBeTruthy();
      expect((await finishedRun(run!.id)).responsibleUserId).toBe(s.restrictedId);
    });
  });

  describe("which node's person", () => {
    it("O's own task works for O (control)", async () => {
      const s = await seed();
      const own = await task(s.companyId, { assigneeAgentId: s.agentX, responsibleUserId: s.ownerId, createdByUserId: s.ownerId });
      expect(await restrictedTaskPersonFor(db, s.companyId, own)).toBeNull();
    });

    it("a grandchild of R's task works for R", async () => {
      const s = await seed();
      const child = await task(s.companyId, { parentId: s.issueId, createdByUserId: s.ownerId, responsibleUserId: s.ownerId });
      const grandchild = await task(s.companyId, { parentId: child, createdByUserId: s.ownerId, responsibleUserId: s.ownerId });
      expect(await restrictedTaskPersonFor(db, s.companyId, grandchild)).toBe(s.restrictedId);
    });

    it("an ancestor cycle stops the walk, no hang", async () => {
      const s = await seed();
      const a = await task(s.companyId, { responsibleUserId: s.ownerId });
      const b = await task(s.companyId, { parentId: a, responsibleUserId: s.ownerId });
      await db.update(issues).set({ parentId: b }).where(eq(issues.id, a));
      expect(await restrictedTaskPersonFor(db, s.companyId, a)).toBeNull();
      await db.update(issues).set({ createdByUserId: s.restrictedId }).where(eq(issues.id, b));
      expect(await restrictedTaskPersonFor(db, s.companyId, a)).toBe(s.restrictedId);
    });

    it("the walk stops after 12 rows", async () => {
      const s = await seed();
      let parentId: string = s.issueId;
      for (let depth = 0; depth < 12; depth += 1) parentId = await task(s.companyId, { parentId, responsibleUserId: s.ownerId });
      expect(await restrictedTaskPersonFor(db, s.companyId, parentId)).toBeNull();
    });

    it("a node with responsible R and creator R2 works for R", async () => {
      const s = await seed();
      const r2 = await person(s.companyId, "operator", "r2", [s.agentX]);
      const both = await task(s.companyId, { responsibleUserId: s.restrictedId, createdByUserId: r2 });
      expect(await restrictedTaskPersonFor(db, s.companyId, both)).toBe(s.restrictedId);
      const nearer = await task(s.companyId, { parentId: both, createdByUserId: r2 });
      expect(await restrictedTaskPersonFor(db, s.companyId, nearer)).toBe(r2);
    });

    it("a creator restricted only in another company is not the task person", async () => {
      const s = await seed();
      const other = await company("enforce");
      const elsewhere = await person(other, "operator", "elsewhere", []);
      await db.insert(companyMemberships).values({ companyId: s.companyId, principalType: "user", principalId: elsewhere,
        membershipRole: "operator", status: "active" });
      const theirs = await task(s.companyId, { createdByUserId: elsewhere, responsibleUserId: elsewhere });
      expect(await restrictedTaskPersonFor(db, s.companyId, theirs)).toBeNull();
    });

    it("the walk's own query failing is 503 MEMBER_RESTRICTION_UNAVAILABLE", async () => {
      const s = await seed();
      vi.spyOn(db, "execute").mockRejectedValueOnce(new Error("connection lost"));
      await expect(restrictedTaskPersonFor(db, s.companyId, s.issueId))
        .rejects.toMatchObject({ status: 503, details: { code: "MEMBER_RESTRICTION_UNAVAILABLE" } });
    });
  });

  describe("a failed read starts no run, at every caller", () => {
    it("wake queue: the wake is refused with 503 and no run is created", async () => {
      const s = await seed();
      walkFails.on = true;
      await expect(heartbeat.wakeup(s.agentX, {
        causingActor: systemCausingActor("unattributed"), ...bySystem, source: "automation", triggerDetail: "system",
        payload: { issueId: s.issueId }, contextSnapshot: { issueId: s.issueId },
      })).rejects.toMatchObject({ status: 503, details: { code: "MEMBER_RESTRICTION_UNAVAILABLE" } });
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, s.companyId))).toEqual([]);
    });

    it("claim: the queued run stays queued and no adapter starts", async () => {
      const s = await seed();
      const run = await queuedRun(s, await wakeClasses["owner comment"]!(s), s.ownerId);
      walkFails.on = true;
      await heartbeat.resumeQueuedRunsForAgent(s.companyId, s.agentX);
      const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
      expect(after!.status).toBe("queued");
      expect(after!.responsibleUserId).toBe(s.ownerId);
      expect(mockAdapterExecute).not.toHaveBeenCalled();
      await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, run.id));
    });

    it("steering: O's message is refused with 503 and the run keeps R", async () => {
      const s = await seed();
      const runId = await runningRunForR(s);
      const messageId = await ownerComment(s);
      walkFails.on = true;
      await expect(reserveSteeredIdentity(db, { companyId: s.companyId, runId, messageId, issueId: s.issueId }))
        .rejects.toMatchObject({ status: 503 });
      expect(await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.messageId, messageId))).toEqual([]);
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    });
  });

  describe("agent list after every derive (G20)", () => {
    it("claim re-derives to R whose list lacks Y: the run is cancelled and no adapter starts", async () => {
      const s = await seed();
      const run = await claimed(s, await queuedRun(s, await wakeClasses["owner comment"]!(s), s.ownerId, s.agentY));
      expect(run).toMatchObject({ status: "cancelled", errorCode: "member_restricted_agent_not_listed" });
      expect(mockAdapterExecute).not.toHaveBeenCalled();
      const [request] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, run.wakeupRequestId!));
      expect(request!.status).toBe("skipped");
    });

    it("the task moves under R's task between claim and preparation; R's list lacks Y: cancelled, no adapter start", async () => {
      const s = await seed();
      await db.update(issues).set({ responsibleUserId: s.ownerId, createdByUserId: s.ownerId }).where(eq(issues.id, s.issueId));
      const run = await queuedRun(s, await wakeClasses["issue_monitor_due"]!(s), s.ownerId, s.agentY);
      // The claim's derive reads O's task as it is; every later read sees R.
      walkAnswer.afterCalls = 1;
      walkAnswer.personId = s.restrictedId;
      const finished = await claimed(s, run);
      expect(walkAnswer.calls).toBeGreaterThan(1);
      expect(finished).toMatchObject({ status: "cancelled", errorCode: "member_restricted_agent_not_listed" });
      expect(mockAdapterExecute).not.toHaveBeenCalled();
    });

    it("kill switch: the same queued run starts for O, as today", async () => {
      const s = await seed();
      vi.stubEnv("PAPERCLIP_MEMBER_RESTRICTION", "off");
      const run = await claimed(s, await queuedRun(s, await wakeClasses["owner comment"]!(s), s.ownerId, s.agentY));
      expect(run.status).toBe("succeeded");
      expect(run.responsibleUserId).toBe(s.ownerId);
    });
  });

  describe("fresh session on a person change", () => {
    async function savedSession(s: Seed, lastRunPerson: string) {
      await db.insert(agentTaskSessions).values({ companyId: s.companyId, agentId: s.agentX, adapterType: "codex_local",
        taskKey: s.issueId, sessionParamsJson: { sessionId: "session-1" }, sessionDisplayId: "session-1",
        lastRunId: await priorRun(s, lastRunPerson) });
    }
    const contextOfStart = () => (mockAdapterExecute.mock.calls[0]?.[0] as { context?: Record<string, unknown> })?.context;

    it("the session was last used for O: R's run starts a fresh session", async () => {
      const s = await seed();
      await savedSession(s, s.ownerId);
      await claimed(s, await queuedRun(s, await wakeClasses["issue_monitor_due"]!(s), s.restrictedId));
      expect(contextOfStart()?.forceFreshSession).toBe(true);
    });

    it("the session was last used for R: it is not reset for that reason", async () => {
      const s = await seed();
      await savedSession(s, s.restrictedId);
      await claimed(s, await queuedRun(s, await wakeClasses["issue_monitor_due"]!(s), s.restrictedId));
      expect(contextOfStart()?.forceFreshSession).not.toBe(true);
    });

    it("off: a session last used for another person is not reset for that reason", async () => {
      const s = await seed("off");
      await savedSession(s, s.ownerId);
      await claimed(s, await queuedRun(s, await wakeClasses["issue_monitor_due"]!(s), s.restrictedId));
      expect(contextOfStart()?.forceFreshSession).not.toBe(true);
    });
  });

  describe("a comment steered into R's running run", () => {
    async function steer(mode: Mode) {
      const s = await seed(mode);
      const runId = await runningRunForR(s);
      const messageId = await ownerComment(s);
      const steered = await reserveSteeredIdentity(db, { companyId: s.companyId, runId, messageId, issueId: s.issueId });
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(and(eq(heartbeatRuns.id, runId)));
      return { s, steered };
    }

    it("enforce: O's steered comment keeps the run on R", async () => {
      const { s, steered } = await steer("enforce");
      expect(steered?.responsibleUserId).toBe(s.restrictedId);
    });

    it("off: O's steered comment moves the run to O, as today", async () => {
      const { s, steered } = await steer("off");
      expect(steered?.responsibleUserId).toBe(s.ownerId);
    });
  });
});

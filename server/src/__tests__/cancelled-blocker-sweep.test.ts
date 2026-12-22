import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb,
  heartbeatRuns, issueRelations, issues, issueTreeHolds,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";
import {
  CANCELLED_BLOCKER_SWEEP_REFUSED_RETRY_MS, CANCELLED_BLOCKER_SWEEP_RETRY_MS, CANCELLED_BLOCKERS_NOTICE_ACTION,
  cancelledBlockerSweep, cancelledBlockersWakeKey,
} from "../services/cancelled-blocker-sweep.js";
import { systemCausingActor } from "../services/heartbeat/causing-actor.js";
import { heartbeatService } from "../services/heartbeat.js";
import { CANCELLED_BLOCKERS_WAKE_ACTOR_ID, CANCELLED_BLOCKERS_WAKE_REASON } from "../services/issue-wake-guards.js";
import { issueService } from "../services/issues.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../adapters/index.ts", async () => ({
  ...(await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts")),
  getServerAdapter: vi.fn(() => ({
    supportsLocalAgentJwt: false,
    execute: vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "ok" })),
  })),
}));

const support = await getEmbeddedPostgresTestSupport();
if (process.env.CI && !support.supported) throw new Error("embedded Postgres required on CI");

(support.supported ? describe : describe.skip)("cancelled blocker sweep (PAR-22607)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const longAgo = new Date(Date.now() - 45 * 60 * 1000);

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-cancelled-blocker-sweep-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    await db.insert(authUsers).values({
      id: "owner", name: "Owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date(),
    });
  }, 60_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  /** A todo task with one blocker per status; each test has its own company. */
  async function seed(blockerStatuses: string[], closedAt = longAgo) {
    const companyId = randomUUID(), agentId = randomUUID(), taskId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Co", issuePrefix: `C${companyId.replace(/-/g, "").slice(0, 7).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "owner",
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "owner", status: "active", membershipRole: "owner",
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Worker", role: "engineer", status: "active", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    const base = { companyId, responsibleUserId: "owner" };
    await db.insert(issues).values({ ...base, id: taskId, title: "Held", status: "todo", assigneeAgentId: agentId });
    const blockerIds: string[] = [];
    for (const status of blockerStatuses) {
      const id = randomUUID();
      blockerIds.push(id);
      await db.insert(issues).values({
        ...base, id, title: `Blocker ${status}`, status, cancelledAt: status === "cancelled" ? closedAt : null,
      });
      await db.insert(issueRelations).values({
        companyId, issueId: id, relatedIssueId: taskId, type: "blocks", createdAt: longAgo,
      });
    }
    const runs = () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    const wakes = () => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    return { companyId, agentId, taskId, blockerIds, runs, wakes };
  }

  /** A new sweep object each time: nothing may depend on process memory. */
  const sweep = async (now?: Date) => {
    const result = await cancelledBlockerSweep(db, heartbeat).sweep(now);
    await heartbeat.drainActiveRunExecutions();
    return result;
  };

  it("wakes the assignee once into a limited run, and the task runs normally after the link is removed", async () => {
    const t = await seed(["cancelled", "cancelled"]);
    expect(await sweep()).toMatchObject({ woken: 1 });
    const [run, ...others] = await t.runs();
    expect(others).toEqual([]);
    expect(run).toMatchObject({ agentId: t.agentId, status: "succeeded" });
    expect(run!.contextSnapshot).toMatchObject({
      wakeReason: CANCELLED_BLOCKERS_WAKE_REASON, dependencyBlockedInteraction: true, unresolvedBlockerCount: 2,
    });
    const notices = () => db.select().from(activityLog)
      .where(and(eq(activityLog.entityId, t.taskId), eq(activityLog.action, CANCELLED_BLOCKERS_NOTICE_ACTION)));
    expect((await notices()).map((row) => row.details)).toEqual([
      expect.objectContaining({ assigneeAgentId: t.agentId, cancelledBlockerIssueIds: [...t.blockerIds].sort() }),
    ]);
    // The sweep leaves the links alone, and never wakes again for the same blockers.
    expect(await db.select().from(issueRelations).where(eq(issueRelations.relatedIssueId, t.taskId))).toHaveLength(2);
    await sweep(new Date(Date.now() + 48 * 60 * 60 * 1000));
    expect((await t.wakes()).filter((row) => row.requestedByActorId === CANCELLED_BLOCKERS_WAKE_ACTOR_ID)).toHaveLength(1);
    expect(await notices()).toHaveLength(1);

    const assign = () => heartbeat.wakeup(t.agentId, {
      causingActor: systemCausingActor("unattributed"), source: "assignment", triggerDetail: "system",
      reason: "issue_assigned", payload: { issueId: t.taskId },
      contextSnapshot: { issueId: t.taskId, wakeReason: "issue_assigned" },
    });
    expect(await assign()).toBeNull();
    await issueService(db).update(t.taskId, { blockedByIssueIds: [], companyGuard: t.companyId });
    const normal = await assign();
    await heartbeat.drainActiveRunExecutions();
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, normal!.id));
    expect(after!.status).toBe("succeeded");
    expect(after!.contextSnapshot).not.toHaveProperty("dependencyBlockedInteraction");
  }, 60_000);

  it("leaves a task alone while a blocker is open or the hold is younger than 30 minutes", async () => {
    const open = await seed(["cancelled", "todo"]);
    const young = await seed(["cancelled"], new Date(Date.now() - 5 * 60 * 1000));
    await sweep();
    expect([...(await open.wakes()), ...(await young.wakes())]).toEqual([]);
    const dueAt = await cancelledBlockerSweep(db, heartbeat).nextDueAt();
    expect(Math.round((dueAt! - Date.now()) / 60_000)).toBe(25);
    // The queue refuses the sweep's own wake too when a blocker is open.
    expect(await heartbeat.wakeup(open.agentId, {
      causingActor: systemCausingActor("blocked_issue_sweeper"), source: "automation", triggerDetail: "system",
      reason: CANCELLED_BLOCKERS_WAKE_REASON, payload: { issueId: open.taskId },
      requestedByActorType: "system", requestedByActorId: CANCELLED_BLOCKERS_WAKE_ACTOR_ID,
      contextSnapshot: { issueId: open.taskId, wakeReason: CANCELLED_BLOCKERS_WAKE_REASON },
    })).toBeNull();
    expect(await open.runs()).toEqual([]);
  }, 60_000);

  it("refuses an agent that sends the same reason through the wakeup route", async () => {
    const t = await seed(["cancelled"], new Date());
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = {
        type: "agent", agentId: t.agentId, companyId: t.companyId, source: "agent_key", onBehalfOfUserId: "owner",
        onBehalfOfMemberships: [{ companyId: t.companyId, membershipRole: "owner", status: "active" }],
      } as typeof req.actor;
      next();
    });
    app.use("/api", agentRoutes(db));
    app.use(errorHandler);
    const res = await request(app).post(`/api/agents/${t.agentId}/wakeup`).send({
      source: "automation", triggerDetail: "system", reason: CANCELLED_BLOCKERS_WAKE_REASON,
      payload: { issueId: t.taskId, requestedByActorType: "system", requestedByActorId: CANCELLED_BLOCKERS_WAKE_ACTOR_ID },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body.status).toBe("skipped");
    expect(await t.runs()).toEqual([]);
    expect(await t.wakes()).toEqual([
      expect.objectContaining({ status: "skipped", reason: "issue_dependencies_blocked", requestedByActorType: "agent" }),
    ]);
  }, 60_000);

  it("tries a refused wake again a day later, not on every sweep", async () => {
    const t = await seed(["cancelled"]);
    const refuse = vi.fn(async (_agentId: string, opts: { idempotencyKey?: string | null }) => {
      await db.insert(agentWakeupRequests).values({
        companyId: t.companyId, agentId: t.agentId, source: "automation", status: "skipped", reason: "refused",
        requestedByActorType: "system", requestedByActorId: CANCELLED_BLOCKERS_WAKE_ACTOR_ID,
        idempotencyKey: opts.idempotencyKey, payload: { issueId: t.taskId },
      });
      return null;
    });
    const refusing = cancelledBlockerSweep(db, { wakeup: refuse as never });
    const sent = () => refuse.mock.calls.filter(([agentId]) => agentId === t.agentId).length;
    await refusing.sweep();
    await refusing.sweep();
    expect(sent()).toBe(1);
    await refusing.sweep(new Date(Date.now() + CANCELLED_BLOCKER_SWEEP_REFUSED_RETRY_MS + 60_000));
    expect(sent()).toBe(2);
  }, 60_000);

  it("asks the real queue once a day while a pause hold refuses the wake", async () => {
    const t = await seed(["cancelled"]);
    const [hold] = await db.insert(issueTreeHolds)
      .values({ companyId: t.companyId, rootIssueId: t.taskId, mode: "pause", status: "active" }).returning();
    const wakeup = vi.spyOn(heartbeat, "wakeup");
    const attempts = () => wakeup.mock.calls.filter(([agentId]) => agentId === t.agentId).length;
    try {
      await sweep();
      await sweep();
      expect(attempts()).toBe(1);
      expect(await t.runs()).toEqual([]);
      expect(await t.wakes()).toEqual([expect.objectContaining({
        status: "skipped", reason: "issue_tree_hold_active", coalescedCount: 0,
        idempotencyKey: cancelledBlockersWakeKey(t.taskId, t.blockerIds),
      })]);
      // A released hold does not wake the task early; the daily retry does.
      await db.update(issueTreeHolds).set({ status: "released", releasedAt: new Date() }).where(eq(issueTreeHolds.id, hold!.id));
      await sweep();
      expect(attempts()).toBe(1);
      await sweep(new Date(Date.now() + CANCELLED_BLOCKER_SWEEP_REFUSED_RETRY_MS + 60_000));
      expect(attempts()).toBe(2);
      expect(await t.runs()).toEqual([expect.objectContaining({ status: "succeeded" })]);
    } finally {
      wakeup.mockRestore();
    }
  }, 60_000);

  it("looks again soon at a task whose blocker was cancelled during a run", async () => {
    const t = await seed(["cancelled"]);
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: t.companyId, agentId: t.agentId, status: "running", contextSnapshot: { issueId: t.taskId },
    }).returning();
    await db.update(issues).set({ executionRunId: run!.id }).where(eq(issues.id, t.taskId));
    const wakeup = vi.fn(async (_agentId: string) => null);
    const busy = cancelledBlockerSweep(db, { wakeup: wakeup as never });
    const now = new Date();
    const calls = () => wakeup.mock.calls.filter(([agentId]) => agentId === t.agentId);
    await busy.sweep(now);
    expect(calls()).toEqual([]);
    expect(await busy.nextDueAt(now)).toBe(now.getTime() + CANCELLED_BLOCKER_SWEEP_RETRY_MS);
    // A finished run that still holds the task's execution lock counts as busy too.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: now }).where(eq(heartbeatRuns.id, run!.id));
    await busy.sweep(now);
    expect(calls()).toEqual([]);
    await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, t.taskId));
    await sweep();
    expect((await t.runs()).filter((row) => row.id !== run!.id)).toEqual([expect.objectContaining({ status: "succeeded" })]);
  }, 60_000);
});

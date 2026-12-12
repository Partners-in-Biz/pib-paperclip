import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentTaskSessions,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { initializeRunIdentity, listRunIdentityContexts } from "../services/run-identity.js";
import { classifyPluginCaller } from "../services/run-plugin-caller.js";
import { pluginCallerForRun } from "../services/member-restriction/plugin-acting-person.js";
import { WAKE_CAUSE_CONTEXT_KEY, stampWakeCausingActor, type WakeCausingActor } from "../services/heartbeat/causing-actor.js";
import { mergeCoalescedContextSnapshot } from "../services/heartbeat/run-preparation.js";

// PAR-16711 (plan PAR-16697 rev 11b59a5d, "Target design" 1 and 2,
// "Verification" stage 1): core classes each run's plugin caller once per
// identity context revision, and one reader hands it out.

const support = await getEmbeddedPostgresTestSupport();

describe("run plugin caller database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("run plugin caller classification (PAR-16697 stage 1)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-plugin-caller-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 60_000);

  async function company() {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Caller", issuePrefix: `C${companyId.slice(0, 6).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", adapterType: "codex_local" });
    return { companyId, agentId };
  }

  async function task(companyId: string, input: { createdByUserId?: string | null; parentId?: string | null } = {}) {
    const [row] = await db.insert(issues).values({
      companyId, title: "Task", createdByUserId: input.createdByUserId ?? null, parentId: input.parentId ?? null,
    }).returning();
    return row!.id;
  }

  /** Start a run the way run preparation does: the wake cause is in the run context. */
  async function startRun(input: {
    companyId: string;
    agentId: string;
    issueId?: string | null;
    cause?: WakeCausingActor | null;
    identityCause?: string;
    responsibleUserId?: string | null;
    retryOfRunId?: string | null;
    requestedByUser?: string;
    messageIds?: string[];
  }) {
    const runId = randomUUID();
    const contextSnapshot: Record<string, unknown> = {};
    if (input.issueId) contextSnapshot.issueId = input.issueId;
    if (input.cause) contextSnapshot[WAKE_CAUSE_CONTEXT_KEY] = input.cause;
    let wakeupRequestId: string | null = null;
    if (input.requestedByUser) {
      wakeupRequestId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id: wakeupRequestId, companyId: input.companyId, agentId: input.agentId, source: "on_demand", status: "claimed",
        requestedByActorType: "user", requestedByActorId: input.requestedByUser,
      });
    }
    await db.insert(heartbeatRuns).values({
      id: runId, companyId: input.companyId, agentId: input.agentId, status: "running", contextSnapshot,
      retryOfRunId: input.retryOfRunId ?? null, wakeupRequestId,
    });
    const context = await initializeRunIdentity(db, {
      companyId: input.companyId, runId, issueId: input.issueId ?? null,
      responsibleUserId: input.responsibleUserId === undefined ? "owner" : input.responsibleUserId,
      cause: input.identityCause ?? "company_default",
      parentRunId: input.retryOfRunId ?? null,
      messageIds: input.messageIds,
    });
    return { runId, context };
  }

  const sweeper = { type: "system", origin: "blocked_issue_sweeper" } as const;
  const routine = { type: "system", origin: "routine_schedule" } as const;
  const caller = (context: { pluginCallerKind: string | null; pluginCallerUserId: string | null; pluginCallerOrigin: string | null }) => ({
    kind: context.pluginCallerKind, userId: context.pluginCallerUserId, origin: context.pluginCallerOrigin,
  });

  describe("the six rules, in plan order", () => {
    it("rule 1: a context that names a person is that person's run, whatever the wake", async () => {
      const c = await company();
      const { context } = await startRun({ ...c, cause: routine, identityCause: "issue_assigned", responsibleUserId: "member-1" });
      expect(caller(context)).toEqual({ kind: "person", userId: "member-1", origin: null });
    });

    it("rule 2: a user caused the wake, though the context fell back to the company default", async () => {
      const c = await company();
      const { context } = await startRun({ ...c, cause: { type: "user", userId: "member-2" } });
      expect(caller(context)).toEqual({ kind: "person", userId: "member-2", origin: null });
      // The run's wake request names the user even when the stamp says system.
      const merged = await startRun({ ...c, cause: routine, requestedByUser: "member-3" });
      expect(caller(merged.context)).toEqual({ kind: "person", userId: "member-3", origin: null });
      // Core's person stays as it was: the class never rewrites the run.
      expect(merged.context.responsibleUserId).toBe("owner");
    });

    it("rule 3: a system wake on a member's task, or on a subtask of one, is that member's", async () => {
      const c = await company();
      const own = await task(c.companyId, { createdByUserId: "member-4" });
      expect(caller((await startRun({ ...c, issueId: own, cause: sweeper })).context))
        .toEqual({ kind: "person", userId: "member-4", origin: null });
      // A subtask made by an agent under the member's task: the nearest user creator wins.
      const sub = await task(c.companyId, { parentId: own });
      expect(caller((await startRun({ ...c, issueId: sub, cause: routine })).context))
        .toEqual({ kind: "person", userId: "member-4", origin: null });
    });

    it("rule 4: a sweeper wake after a member's comment on a routine task stays the member's", async () => {
      const c = await company();
      const routineTask = await task(c.companyId); // made by a routine: no user creator
      const comment = randomUUID();
      await db.insert(issueComments).values({ id: comment, companyId: c.companyId, issueId: routineTask, authorUserId: "member-5", body: "Please" });
      // The member's comment wakes the agent: the run is the member's (an instruction context).
      const commented = await startRun({ ...c, issueId: routineTask, cause: { type: "user", userId: "member-5" }, messageIds: [comment] });
      expect(caller(commented.context)).toEqual({ kind: "person", userId: "member-5", origin: null });
      await db.insert(agentTaskSessions).values({
        companyId: c.companyId, agentId: c.agentId, adapterType: "codex_local", taskKey: routineTask, lastRunId: commented.runId,
      });
      const swept = await startRun({ ...c, issueId: routineTask, cause: sweeper });
      expect(caller(swept.context)).toEqual({ kind: "person", userId: "member-5", origin: null });
    });

    it("rule 5: an agent's wake copies the causing run; no run id or no such run is none", async () => {
      const c = await company();
      const personRun = await startRun({ ...c, cause: { type: "user", userId: "member-6" } });
      const serviceRun = await startRun({ ...c, cause: routine });
      // A subtask made by a person run: no user creator, woken by that run.
      const sub = await task(c.companyId);
      expect(caller((await startRun({ ...c, issueId: sub, cause: { type: "agent", agentId: c.agentId, runId: personRun.runId } })).context))
        .toEqual({ kind: "person", userId: "member-6", origin: null });
      expect(caller((await startRun({ ...c, cause: { type: "agent", agentId: c.agentId, runId: serviceRun.runId } })).context))
        .toEqual({ kind: "agent_service", userId: null, origin: "routine_schedule" });
      expect(caller((await startRun({ ...c, cause: { type: "agent", agentId: c.agentId, runId: null } })).context).kind).toBe("none");
      expect(caller((await startRun({ ...c, cause: { type: "agent", agentId: c.agentId, runId: randomUUID() } })).context).kind).toBe("none");
      // The causing run must belong to the named agent (as causingPersonFor checks).
      expect(caller((await startRun({ ...c, cause: { type: "agent", agentId: randomUUID(), runId: personRun.runId } })).context).kind)
        .toBe("none");
    });

    it("rule 6: a system wake is agent service only for a listed origin", async () => {
      const c = await company();
      for (const origin of ["routine_schedule", "blocked_issue_sweeper", "sla_watchdog_timer", "recovery_liveness", "plugin_job"] as const) {
        expect(caller((await startRun({ ...c, cause: { type: "system", origin } })).context))
          .toEqual({ kind: "agent_service", userId: null, origin });
      }
      for (const origin of ["unattributed", "approval_decided", "plugin_request", "interaction_resolved", "mail_channel"] as const) {
        expect(caller((await startRun({ ...c, cause: { type: "system", origin } })).context))
          .toEqual({ kind: "none", userId: null, origin });
      }
      // A wake without any recorded cause (an older wake) is unattributed: none.
      expect(caller((await startRun({ ...c, cause: null })).context)).toEqual({ kind: "none", userId: null, origin: "unattributed" });
    });
  });

  it("a coalesced system wake never turns a person's wake into agent service (system, user, system)", async () => {
    const c = await company();
    // Each wake's context is stamped by the server, then coalesced into the
    // queued run's context the way the wake queue does it.
    const wake = async (cause: WakeCausingActor) => {
      const context: Record<string, unknown> = {};
      await stampWakeCausingActor(db, c.companyId, [context], cause);
      return context;
    };
    let context = await wake(routine);
    context = mergeCoalescedContextSnapshot(context, await wake({ type: "user", userId: "member-9" }));
    context = mergeCoalescedContextSnapshot(context, await wake(sweeper));
    expect(context[WAKE_CAUSE_CONTEXT_KEY]).toEqual({ type: "user", userId: "member-9" });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: c.companyId, agentId: c.agentId, status: "running", contextSnapshot: context });
    expect(await classifyPluginCaller(db, { companyId: c.companyId, runId, cause: "company_default", responsibleUserId: "owner" }))
      .toEqual({ kind: "person", userId: "member-9", origin: null });
  });

  it("classes every later context revision of the run again", async () => {
    const c = await company();
    const issueId = await task(c.companyId);
    const comment = randomUUID();
    await db.insert(issueComments).values({ id: comment, companyId: c.companyId, issueId, authorUserId: "member-7", body: "Do it" });
    const { runId } = await startRun({ ...c, issueId, cause: routine, messageIds: [comment] });
    const history = await listRunIdentityContexts(db, c.companyId, runId);
    expect(history.map(caller)).toEqual([
      { kind: "agent_service", userId: null, origin: "routine_schedule" },
      { kind: "person", userId: "member-7", origin: null },
    ]);
  });

  it("a retry copies the retried run's class; a retried run without one is none", async () => {
    const c = await company();
    const service = await startRun({ ...c, cause: routine });
    const person = await startRun({ ...c, cause: { type: "user", userId: "member-8" } });
    const retryCause = { type: "system", origin: "recovery_liveness" } as const;
    expect(caller((await startRun({ ...c, cause: retryCause, retryOfRunId: service.runId })).context))
      .toEqual({ kind: "agent_service", userId: null, origin: "routine_schedule" });
    expect(caller((await startRun({ ...c, cause: retryCause, retryOfRunId: person.runId })).context))
      .toEqual({ kind: "person", userId: "member-8", origin: null });
    const bare = randomUUID();
    await db.insert(heartbeatRuns).values({ id: bare, companyId: c.companyId, agentId: c.agentId, status: "failed" });
    const run = randomUUID();
    await db.insert(heartbeatRuns).values({ id: run, companyId: c.companyId, agentId: c.agentId, status: "running", retryOfRunId: bare,
      contextSnapshot: { [WAKE_CAUSE_CONTEXT_KEY]: retryCause } });
    expect(await classifyPluginCaller(db, { companyId: c.companyId, runId: run, cause: "company_default", responsibleUserId: "owner" }))
      .toEqual({ kind: "none", userId: null, origin: null });
  });

  describe("tenant", () => {
    it("a run of company A classed or read with company B's id is none", async () => {
      const a = await company();
      const b = await company();
      const { runId } = await startRun({ ...a, cause: routine });
      expect(await classifyPluginCaller(db, { companyId: b.companyId, runId, cause: "company_default", responsibleUserId: "owner" }))
        .toEqual({ kind: "none", userId: null, origin: null });
      // PAR-16697 stage 1c: only a call proven to be the run keeps its class.
      expect(await pluginCallerForRun(db, { companyId: a.companyId, runId, proven: true }))
        .toEqual({ kind: "agent_service", userId: null, agentId: a.agentId, origin: "routine_schedule", people: [] });
      expect(await pluginCallerForRun(db, { companyId: b.companyId, runId, proven: true }))
        .toEqual({ kind: "none", userId: null, agentId: null, origin: null, people: [] });
      // The agent comes from the run row: another agent naming the run gets none.
      expect((await pluginCallerForRun(db, { companyId: a.companyId, runId, agentId: b.agentId, proven: true })).kind).toBe("none");
    });

    it("a causing run of another company is not copied (rule 5)", async () => {
      const a = await company();
      const b = await company();
      const foreign = await startRun({ ...b, cause: routine });
      const { context } = await startRun({ ...a, cause: { type: "agent", agentId: b.agentId, runId: foreign.runId } });
      expect(caller(context).kind).toBe("none");
    });
  });

  describe("one reader", () => {
    it("a run without an identity context, or with a row from before the class, is none", async () => {
      const c = await company();
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId: c.companyId, agentId: c.agentId, status: "running" });
      expect(await pluginCallerForRun(db, { companyId: c.companyId, runId, proven: true }))
        .toEqual({ kind: "none", userId: null, agentId: c.agentId, origin: null, people: [] });
      const started = await startRun({ ...c, cause: routine });
      const { runIdentityContexts } = await import("@paperclipai/db");
      await db.update(runIdentityContexts).set({ pluginCallerKind: null, pluginCallerOrigin: null })
        .where(eq(runIdentityContexts.id, started.context.id));
      expect((await pluginCallerForRun(db, { companyId: c.companyId, runId: started.runId, proven: true })).kind).toBe("none");
      expect((await pluginCallerForRun(db, { companyId: c.companyId, runId: "not-a-uuid" })).kind).toBe("none");
      expect((await pluginCallerForRun(db, { companyId: c.companyId, runId: null })).kind).toBe("none");
    });

    it("fails closed: a failed read is 503 MEMBER_RESTRICTION_UNAVAILABLE, never `none` or a class", async () => {
      const failing = { select: () => { throw new Error("connection lost"); } } as unknown as typeof db;
      await expect(pluginCallerForRun(failing, { companyId: randomUUID(), runId: randomUUID() }))
        .rejects.toMatchObject({ status: 503, details: { code: "MEMBER_RESTRICTION_UNAVAILABLE" } });
    });
  });
});

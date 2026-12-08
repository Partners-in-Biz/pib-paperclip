// PAR-17367 (plan PAR-16697 rev 4, "Target design" 2, "Verification" stage 1;
// census PAR-17364 sections 2d, 2e and 5): runs reached through the plugin host,
// the kit helpers and the chats are linked to their tasks and carry the member.
// The host proves a run only for a tool call made with that run's token
// (`invocationScope.toolRun`); a run the plugin names is an unproven write.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  runAccessTasks,
} from "@paperclipai/db";
import type { PluginContext, WorkerHostCallContext } from "@paperclipai/plugin-sdk";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import { buildHostServices } from "../services/plugin-host-services.ts";
import { listTaskPeople, runPeople } from "../services/issue-access-people.ts";
import { initializeRunIdentity } from "../services/run-identity.ts";
import { createWorkIssue, wakeIssue } from "../../../packages/plugins/pib-plugin-kit/src/issues.js";

const mockAdapterExecute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null,
  summary: "Run links test run.", provider: "test", model: "test-model",
})));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

const support = await getEmbeddedPostgresTestSupport();
const UNPROVEN = "<unproven_write>";

describe("run access tasks plugin database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

const eventBusStub = {
  forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }),
} as unknown as Parameters<typeof buildHostServices>[3];

(support.supported ? describe : describe.skip)("plugin, kit and chat paths link runs to tasks (PAR-16697 stage 1b)", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const OWNER = "owner-user";
  const MEMBER = "member-limited";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-links-plugin-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    for (const id of [OWNER, MEMBER]) {
      await db.insert(authUsers).values({ id, name: id, email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    }
  }, 30_000);

  afterEach(async () => {
    runningProcesses.clear();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Run links",
      issuePrefix: `L${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: OWNER });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: MEMBER, status: "active", membershipRole: "member" },
    ]);
    await db.insert(agents).values({ id: agentId, companyId, name: "Builder", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    return { companyId, agentId };
  }

  async function task(companyId: string, values: Partial<typeof issues.$inferInsert> = {}) {
    const [row] = await db.insert(issues).values({ companyId, title: "Task", status: "todo", priority: "medium",
      createdByUserId: OWNER, ...values }).returning();
    return row!;
  }

  async function people(companyId: string, issueId: string) {
    return (await listTaskPeople(db, { companyId, issueId })).map((row) => row.userId ?? `<${row.kind}>`).sort();
  }

  async function linked(runId: string) {
    return (await db.select({ issueId: runAccessTasks.issueId }).from(runAccessTasks)
      .where(eq(runAccessTasks.runId, runId))).map((row) => row.issueId).sort();
  }

  /** A run the member's click started, classed as the heartbeat classes it; it stays running. */
  async function limitedRun(s: { companyId: string; agentId: string }) {
    const wakeTask = await task(s.companyId);
    const [wake] = await db.insert(agentWakeupRequests).values({
      companyId: s.companyId, agentId: s.agentId, source: "on_demand", reason: "The member asked", status: "claimed",
      requestedByActorType: "user", requestedByActorId: MEMBER, payload: { issueId: wakeTask.id },
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: s.companyId, agentId: s.agentId, invocationSource: "on_demand", status: "running",
      wakeupRequestId: wake!.id, startedAt: new Date(), contextSnapshot: { issueId: wakeTask.id },
    }).returning();
    await initializeRunIdentity(db, { companyId: s.companyId, runId: run!.id, responsibleUserId: OWNER, cause: "company_default" });
    return run!.id;
  }

  const services = () => buildHostServices(db, randomUUID(), "paperclip.run-links-test", eventBusStub);
  const toolCall = (companyId: string, agentId: string, runId: string) =>
    ({ invocationScope: { companyId, toolRun: { agentId, runId } } }) as WorkerHostCallContext;

  /** The plugin context the kit helpers see, backed by the real host services. */
  function kitCtx(context?: WorkerHostCallContext) {
    const host = services();
    return {
      issues: {
        create: (input: Record<string, unknown> & { actor?: Record<string, string | undefined> }) => {
          const { actor, ...rest } = input;
          return host.issues.create({ ...rest, ...(actor ?? {}) } as never, context);
        },
        requestWakeup: (issueId: string, companyId: string, options: Record<string, unknown> = {}) =>
          host.issues.requestWakeup({ issueId, companyId, ...options } as never, context),
      },
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    } as unknown as PluginContext;
  }

  /** The first classed run the wake started for the task (a finished run can be followed by a continuation). */
  async function wokenRun(companyId: string, issueId: string) {
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))
      .orderBy(heartbeatRuns.createdAt);
    return runs.find((run) => run.activeIdentityContextId
      && (run.contextSnapshot as Record<string, unknown> | null)?.issueId === issueId) ?? null;
  }

  describe("kit helpers", () => {
    it("createWorkIssue with actingUserId: the member is on the task, and the woken run is linked to it", async () => {
      const s = await seed();
      const created = await createWorkIssue(kitCtx(), { companyId: s.companyId, title: "Clicked", assigneeAgentId: s.agentId,
        actingUserId: MEMBER });
      expect(created.woke).toBe(true);
      expect(await people(s.companyId, created.id)).toEqual([MEMBER]);
      const run = await wokenRun(s.companyId, created.id);
      expect(run).toBeTruthy();
      expect(await linked(run!.id)).toEqual([created.id]);
      expect((await runPeople(db, { companyId: s.companyId, runId: run!.id })).userIds).toEqual([MEMBER]);
    });

    it("createWorkIssue without actingUserId in a limited run's tool call: the run's member reaches the new task", async () => {
      const s = await seed();
      const runId = await limitedRun(s);
      const created = await createWorkIssue(kitCtx(toolCall(s.companyId, s.agentId, runId)), {
        companyId: s.companyId, title: "From the tool call", wake: false });
      expect(await people(s.companyId, created.id)).toEqual([MEMBER]);
      expect(await linked(runId)).toContain(created.id);
    });

    it("createWorkIssue without actingUserId and no tool run (the plugin's own job) adds nobody and no unproven row", async () => {
      const s = await seed();
      const created = await createWorkIssue(kitCtx(), { companyId: s.companyId, title: "Nightly", wake: false });
      expect(await people(s.companyId, created.id)).toEqual([]);
    });

    it("wakeIssue with an actor (a plugin job after a member's click): the run is linked and the member is on the task", async () => {
      const s = await seed();
      const row = await task(s.companyId, { assigneeAgentId: s.agentId });
      expect(await wakeIssue(kitCtx(), row.id, s.companyId, "The member clicked", { actorUserId: MEMBER })).toBe(true);
      const run = await wokenRun(s.companyId, row.id);
      expect(await linked(run!.id)).toEqual([row.id]);
      expect(await people(s.companyId, row.id)).toEqual([MEMBER]);
    });

    it("wakeIssue without an actor: the run is linked to its task and carries only its class (the task's creator), not the member", async () => {
      const s = await seed();
      const row = await task(s.companyId, { assigneeAgentId: s.agentId });
      expect(await wakeIssue(kitCtx(), row.id, s.companyId, "Nightly")).toBe(true);
      const run = await wokenRun(s.companyId, row.id);
      expect(await linked(run!.id)).toEqual([row.id]);
      expect(await people(s.companyId, row.id)).toEqual([OWNER]);
    });
  });

  describe("plugin host", () => {
    it("a limited run's tool call: update, comment, interaction, document write and delete, blockers put the member on the task", async () => {
      const s = await seed();
      const runId = await limitedRun(s);
      const context = toolCall(s.companyId, s.agentId, runId);
      const host = services();
      const updated = await task(s.companyId);
      await host.issues.update({ issueId: updated.id, companyId: s.companyId, patch: { description: "Plugin edit" } }, context);
      const commented = await task(s.companyId);
      await host.issues.createComment({ issueId: commented.id, companyId: s.companyId, body: "Plugin note", authorAgentId: s.agentId }, context);
      const asked = await task(s.companyId, { assigneeAgentId: s.agentId });
      await host.issues.createInteraction({ issueId: asked.id, companyId: s.companyId, authorAgentId: s.agentId,
        interaction: { kind: "request_confirmation", idempotencyKey: `c-${randomUUID()}`, continuationPolicy: "none",
          payload: { version: 1, prompt: "Proceed?" } } } as never, context);
      const documented = await task(s.companyId);
      await host.issueDocuments.upsert({ issueId: documented.id, companyId: s.companyId, key: "notes", body: "Kept" }, context);
      const removed = await task(s.companyId);
      await host.issueDocuments.upsert({ issueId: removed.id, companyId: s.companyId, key: "notes", body: "Gone" });
      await host.issueDocuments.delete({ issueId: removed.id, companyId: s.companyId, key: "notes" }, context);
      const blocked = await task(s.companyId);
      const blocker = await task(s.companyId);
      await host.issues.setBlockedBy({ issueId: blocked.id, companyId: s.companyId, blockedByIssueIds: [blocker.id] }, context);
      for (const row of [updated, commented, asked, documented, removed, blocked]) {
        expect(await people(s.companyId, row.id)).toEqual([MEMBER]);
        expect(await linked(runId)).toContain(row.id);
      }
    });

    it("a run the plugin names, without a tool run, is an unproven write", async () => {
      const s = await seed();
      const runId = await limitedRun(s);
      const host = services();
      const created = await host.issues.create({ companyId: s.companyId, title: "Named run", actorAgentId: s.agentId, actorRunId: runId });
      expect(await people(s.companyId, created.id)).toEqual([UNPROVEN]);
      const commented = await task(s.companyId);
      await host.issues.createComment({ issueId: commented.id, companyId: s.companyId, body: "Named", authorAgentId: s.agentId });
      expect(await people(s.companyId, commented.id)).toEqual([UNPROVEN]);
      expect(await linked(runId)).not.toContain(created.id);
    });

    it("sendMessage: the run has no task, links nothing and carries nobody", async () => {
      const s = await seed();
      const host = services();
      const session = await host.agentSessions.create({ companyId: s.companyId, agentId: s.agentId });
      const { runId } = await host.agentSessions.sendMessage({ sessionId: session.sessionId, companyId: s.companyId, prompt: "Hi" });
      await drainHeartbeatRunsToQuiescence(db, heartbeat);
      expect(await linked(runId)).toEqual([]);
      expect(await runPeople(db, { companyId: s.companyId, runId })).toEqual({ userIds: [], taskIds: [] });
    });
  });

  describe("chat: each run carries the member", () => {
    /** Classes a run bound to `issueId` the way the heartbeat does, with the wake the chat makes. */
    async function chatRun(s: { companyId: string; agentId: string }, issueId: string, wake: { byUser?: string; source: string }) {
      const [request] = await db.insert(agentWakeupRequests).values({
        companyId: s.companyId, agentId: s.agentId, source: wake.source, reason: wake.source, status: "claimed",
        requestedByActorType: wake.byUser ? "user" : "system", requestedByActorId: wake.byUser ?? "system",
        payload: { issueId },
      }).returning();
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: s.companyId, agentId: s.agentId, invocationSource: "on_demand", status: "running",
        wakeupRequestId: request!.id, startedAt: new Date(), contextSnapshot: { issueId },
      }).returning();
      await initializeRunIdentity(db, { companyId: s.companyId, runId: run!.id, responsibleUserId: OWNER, cause: "company_default" });
      return run!.id;
    }

    async function expectCarriesMember(companyId: string, runId: string, issueId: string) {
      expect(await linked(runId)).toEqual([issueId]);
      expect((await runPeople(db, { companyId, runId })).userIds).toContain(MEMBER);
      expect(await people(companyId, issueId)).toContain(MEMBER);
    }

    it("Agent Chat: the chat's person (the comment author's wake)", async () => {
      const s = await seed();
      const chat = await task(s.companyId, { conversationAgentId: s.agentId, conversationUserId: MEMBER, conversationState: "waiting",
        createdByUserId: MEMBER, visibility: "private", status: "in_review", assigneeAgentId: s.agentId });
      await db.insert(issueComments).values({ companyId: s.companyId, issueId: chat.id, authorUserId: MEMBER, body: "Hello" });
      await expectCarriesMember(s.companyId, await chatRun(s, chat.id, { byUser: MEMBER, source: "issue_comment" }), chat.id);
    });

    it("voice: the chat's person, with no person on the wake", async () => {
      const s = await seed();
      const chat = await task(s.companyId, { conversationAgentId: s.agentId, conversationUserId: MEMBER, conversationState: "waiting",
        createdByUserId: MEMBER, visibility: "private", status: "in_review", assigneeAgentId: s.agentId });
      await expectCarriesMember(s.companyId, await chatRun(s, chat.id, { source: "voice_turn" }), chat.id);
    });

    it("board chat and the planning canvas chat: the task the person created and wrote on", async () => {
      for (const source of ["board_chat", "planning_canvas_chat"]) {
        const s = await seed();
        const row = await task(s.companyId, { createdByUserId: MEMBER, assigneeAgentId: s.agentId });
        await expectCarriesMember(s.companyId, await chatRun(s, row.id, { byUser: MEMBER, source }), row.id);
      }
    });

    it("Studio chat: the plugin creates and comments with no actor; only its wake names the member", async () => {
      const s = await seed();
      const host = services();
      const created = await host.issues.create({ companyId: s.companyId, title: "Studio chat", status: "todo", assigneeAgentId: s.agentId });
      await host.issues.createComment({ issueId: created.id, companyId: s.companyId, body: "Make the video" });
      expect(await people(s.companyId, created.id)).toEqual([]);
      await host.issues.requestWakeup({ issueId: created.id, companyId: s.companyId, reason: "Studio chat", actorUserId: MEMBER });
      const run = await wokenRun(s.companyId, created.id);
      await expectCarriesMember(s.companyId, run!.id, created.id);
    });

    it("tenant: a chat run of one company carries nobody into another company's read", async () => {
      const s = await seed();
      const other = await seed();
      const chat = await task(s.companyId, { conversationAgentId: s.agentId, conversationUserId: MEMBER, conversationState: "waiting",
        createdByUserId: MEMBER, visibility: "private", status: "in_review", assigneeAgentId: s.agentId });
      const runId = await chatRun(s, chat.id, { byUser: MEMBER, source: "issue_comment" });
      expect(await runPeople(db, { companyId: other.companyId, runId })).toEqual({ userIds: [], taskIds: [] });
      expect(await db.select().from(runAccessTasks).where(and(
        eq(runAccessTasks.runId, runId), eq(runAccessTasks.companyId, other.companyId)))).toEqual([]);
    });
  });
});

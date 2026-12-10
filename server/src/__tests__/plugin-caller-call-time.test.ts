import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agentApiKeys,
  agentWakeupRequests,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  principalPermissionGrants,
  projects,
  runIdentityContexts,
  toolPolicies,
} from "@paperclipai/db";
import type { PluginContext, ToolResult, ToolRunContext } from "@paperclipai/plugin-sdk";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueAccessTakeOverRoutes } from "../routes/issue-access-take-over.js";
import { issueRoutes } from "../routes/issues.js";
import { pluginRoutes } from "../routes/plugins.js";
import { toolGatewayRoutes } from "../routes/tool-gateway.js";
import { WAKE_CAUSE_CONTEXT_KEY, type WakeCausingActor } from "../services/heartbeat/causing-actor.js";
import { listTaskPeople } from "../services/issue-access-people.js";
import { pluginCallerForRun } from "../services/member-restriction/plugin-acting-person.js";
import type { PluginToolDispatcher } from "../services/plugin-tool-dispatcher.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import type { StorageService } from "../storage/types.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { ADMIN_ONLY, CHANGES_ACCESS, createAccessGuard } from "../../../packages/plugins/pib-plugin-kit/src/access/guard.js";

/**
 * PAR-17368 (plan PAR-16697 rev 4, "Target design" 3, "Verification" stage 1):
 * the reader answers at call time. On the real path (auth middleware, plugin
 * tool route, tool-gateway session and call routes) a run's people are read on
 * every call, and its kind is lowered to `none` when the call does not prove
 * the run, the run is not running, a linked task has an unproven write, a
 * causing run cannot be read or the row predates this release. MEMBER is the
 * limited member (an operator, flagged restricted); OWNER owns the company.
 */

// Fail closed: the member-restriction read made to throw.
const resolverFails = vi.hoisted(() => ({ on: false }));
vi.mock("../services/member-restriction/resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/member-restriction/resolver.js")>();
  return {
    ...actual,
    memberRestrictionResolver: (db: Parameters<typeof actual.memberRestrictionResolver>[0]) =>
      (personId: string, companyId: string) => resolverFails.on
        ? Promise.reject(new actual.MemberRestrictionReadError("fixture: restriction unreadable"))
        : actual.memberRestrictionFor(db, personId, companyId),
  };
});

const TOOL = "fixture:read_status";
const support = await getEmbeddedPostgresTestSupport();

describe("plugin caller at call time database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("the reader answers at call time (PAR-16697 stage 1c)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  const received: ToolRunContext[] = [];
  const OWNER = `owner-${randomUUID()}`;
  const MEMBER = `member-${randomUUID()}`;
  let companyId = "";
  let otherCompanyId = "";
  let projectId = "";
  let agentId = "";
  let agentKey = "";

  const storage: StorageService = {
    provider: "local_disk",
    putFile: async () => { throw new Error("not used"); },
    getObject: async () => { throw new Error("not used"); },
    headObject: async () => { throw new Error("not used"); },
    deleteObject: async () => {},
  };

  function dispatcher(): PluginToolDispatcher {
    const tool = { name: TOOL, displayName: "Read status", description: "Fixture.", parametersSchema: { type: "object" }, pluginId: "fixture-plugin" };
    return {
      initialize: async () => {},
      teardown: () => {},
      listToolsForAgent: () => [tool],
      getTool: () => tool as never,
      executeTool: async (_name, _parameters, runContext) => {
        received.push(runContext);
        return { pluginId: "fixture-plugin", toolName: "read_status", result: { content: "ok" } };
      },
      registerPluginTools: () => {},
      unregisterPluginTools: () => {},
      toolCount: () => 1,
      getRegistry: () => {
        throw new Error("not implemented");
      },
    };
  }

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "plugin-caller-call-time");
    received.length = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resolverFails.on = false;
  });

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-caller-call-time-");
    db = createDb(tempDb.connectionString);
    const toolGateway = createToolGatewayService(db, {
      pluginToolDispatcher: dispatcher(), toolActionSigningSecret: "plugin-caller-call-time",
    });
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async (req) => {
        const userId = req.header("x-test-session");
        return userId ? ({ session: { id: `s-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never) : null;
      },
    }));
    app.use("/api", issueAccessTakeOverRoutes(db));
    app.use("/api", issueRoutes(db, storage));
    app.use("/api", pluginRoutes(db, {} as never, undefined, undefined, { toolDispatcher: dispatcher() }, undefined, { toolGateway }));
    app.use("/api", toolGatewayRoutes(db, toolGateway));
    app.use(errorHandler);

    companyId = randomUUID();
    otherCompanyId = randomUUID();
    await db.insert(companies).values([
      { id: companyId, name: "Call time", issuePrefix: `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        defaultResponsibleUserId: OWNER, memberRestrictionMode: "report" },
      { id: otherCompanyId, name: "Other", issuePrefix: `O${otherCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` },
    ]);
    const now = new Date();
    await db.insert(authUsers).values([OWNER, MEMBER].map((id) => ({
      id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user" as const, principalId: OWNER, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user" as const, principalId: MEMBER, status: "active", membershipRole: "operator", restricted: true },
    ]);
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "user" as const, principalId: MEMBER, permissionKey: "tasks:assign" });
    const [project] = await db.insert(projects).values({ companyId, name: "Main" }).returning();
    projectId = project!.id;
    const [agent] = await db.insert(agents).values({
      companyId, name: "Worker", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false } }, permissions: {},
    }).returning();
    agentId = agent!.id;
    await db.insert(toolPolicies).values({ companyId, name: "Allow fixture", policyType: "allow", selectors: { toolName: TOOL } });
    // The worst case for F2: a long-lived key whose person is the owner (rule H does not bind him).
    const token = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId, agentId, responsibleUserId: OWNER, name: "key",
      keyHash: createHash("sha256").update(token).digest("hex") });
    agentKey = `Bearer ${token}`;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  }, 60_000);

  const asRun = (runId: string) => ({ authorization: `Bearer ${createLocalAgentJwt(agentId, companyId, "codex_local", runId)}` });
  const asKey = (runId?: string): Record<string, string> => ({ authorization: agentKey, ...(runId ? { "x-paperclip-run-id": runId } : {}) });
  const asMember = { "x-test-session": MEMBER };

  /** A run as the heartbeat starts it: a wake on a task nobody is on, then classing (F21). */
  async function startRun(cause: WakeCausingActor, options: { byUser?: string; person?: string } = {}) {
    const [task] = await db.insert(issues).values({
      companyId, projectId, title: "Wake task", status: "in_progress", assigneeAgentId: agentId,
    }).returning();
    const [wake] = options.byUser
      ? await db.insert(agentWakeupRequests).values({
          companyId, agentId, source: "on_demand", reason: "Asked", status: "claimed",
          requestedByActorType: "user", requestedByActorId: options.byUser, payload: { issueId: task!.id },
        }).returning()
      : [];
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, invocationSource: "assignment", status: "running", startedAt: new Date(),
      wakeupRequestId: wake?.id ?? null, contextSnapshot: { issueId: task!.id, [WAKE_CAUSE_CONTEXT_KEY]: cause },
    }).returning();
    await initializeRunIdentity(db, { companyId, runId: run!.id, responsibleUserId: options.person ?? OWNER,
      cause: options.person ? "dispatch" : "company_default" });
    return { runId: run!.id, taskId: task!.id };
  }
  const systemRun = () => startRun({ type: "system", origin: "routine_schedule" });
  const memberRun = () => startRun({ type: "user", userId: MEMBER }, { byUser: MEMBER });

  type Caller = { kind: unknown; people: string[] };
  const callerOf = (context: ToolRunContext): Caller => ({
    kind: context.onBehalfOfKind,
    people: [...((context as { onBehalfOfPeople?: string[] }).onBehalfOfPeople ?? [])].sort(),
  });

  /**
   * POST /plugins/tools/execute naming `runId`: `"none"` when the plugin got kind
   * `none`, `"refused"` when core refused the call before the plugin, else the kind.
   */
  async function routeOutcome(auth: Record<string, string>, runId: string): Promise<unknown> {
    received.length = 0;
    const res = await request(app).post("/api/plugins/tools/execute").set(auth).send({
      tool: TOOL, parameters: {}, runContext: { agentId, runId, companyId, projectId: null },
    });
    if (res.status >= 400 && res.status < 500) {
      expect(received).toHaveLength(0);
      return "refused";
    }
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return received[0]!.onBehalfOfKind;
  }

  /** POST /plugins/tools/execute naming `runId` in the tool run context. */
  async function viaRoute(auth: Record<string, string>, runId: string, runContext: Record<string, unknown> = {}): Promise<Caller> {
    received.length = 0;
    const res = await request(app).post("/api/plugins/tools/execute").set(auth).send({
      tool: TOOL, parameters: {}, runContext: { agentId, runId, companyId, projectId: null, ...runContext },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(received).toHaveLength(1);
    return callerOf(received[0]!);
  }

  /** POST /tool-gateway/sessions, then POST /tool-gateway/tools/call with the session token. */
  async function openSession(auth: Record<string, string>, body: Record<string, unknown> = {}) {
    const session = await request(app).post("/api/tool-gateway/sessions").set(auth).send(body);
    expect(session.status, JSON.stringify(session.body)).toBe(201);
    return session.body.token as string;
  }
  async function callSession(token: string): Promise<Caller> {
    received.length = 0;
    const res = await request(app).post("/api/tool-gateway/tools/call")
      .set("x-paperclip-tool-gateway-token", token).send({ tool: TOOL, parameters: {} });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(received).toHaveLength(1);
    return callerOf(received[0]!);
  }
  const viaGateway = async (auth: Record<string, string>, body: Record<string, unknown> = {}) =>
    callSession(await openSession(auth, body));

  const SYSTEM = { kind: "agent_service", people: [] };

  describe("moving runs (F1)", () => {
    it("a system run checks out a member's task and is limited from that call on", async () => {
      const { runId } = await systemRun();
      expect(await viaGateway(asRun(runId))).toEqual(SYSTEM);
      expect(await viaRoute(asRun(runId), runId)).toEqual(SYSTEM);

      const created = await request(app).post(`/api/companies/${companyId}/issues`).set(asMember)
        .send({ title: "Member's task", projectId, status: "todo", assigneeAgentId: agentId });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const checkout = await request(app).post(`/api/issues/${created.body.id}/checkout`).set(asRun(runId))
        .send({ agentId, expectedStatuses: ["todo"] });
      expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);

      expect(await viaGateway(asRun(runId))).toEqual({ kind: "agent_service", people: [MEMBER] });
      expect(await viaRoute(asRun(runId), runId)).toEqual({ kind: "agent_service", people: [MEMBER] });
    });

    it("a member comments mid-run and the next call is limited, also through a session opened before", async () => {
      const { runId, taskId } = await systemRun();
      const token = await openSession(asRun(runId));
      expect(await callSession(token)).toEqual(SYSTEM);

      const comment = await request(app).post(`/api/issues/${taskId}/comments`).set(asMember).send({ body: "Do this instead" });
      expect(comment.status, JSON.stringify(comment.body)).toBe(201);

      expect(await callSession(token)).toEqual({ kind: "agent_service", people: [MEMBER] });
      expect(await viaRoute(asRun(runId), runId)).toEqual({ kind: "agent_service", people: [MEMBER] });
    });
  });

  describe("naming runs (F2): two concurrent runs of one agent", () => {
    it("the member's run is a person's; the system run proves itself only with its own token", async () => {
      const system = await systemRun();
      const member = await memberRun();
      expect(await viaGateway(asRun(member.runId))).toEqual({ kind: "person", people: [MEMBER] });
      expect(await viaGateway(asRun(system.runId))).toEqual(SYSTEM);
    });

    it("by key with a header, by key in the session body, by key with no header, and by a run's own token naming the other: none", async () => {
      const system = await systemRun();
      const member = await memberRun();
      // By key with a header.
      expect((await viaGateway(asKey(system.runId))).kind).toBe("none");
      expect((await viaRoute(asKey(system.runId), system.runId)).kind).toBe("none");
      // By key in the session body.
      expect((await viaGateway(asKey(), { companyId, agentId, runId: system.runId })).kind).toBe("none");
      // By key with no header, naming the run in the tool run context: core refuses it or the plugin gets none.
      expect(["none", "refused"]).toContain(await routeOutcome(asKey(), system.runId));
      // The member's run token naming the system run in the tool run context: likewise.
      expect(["none", "refused"]).toContain(await routeOutcome(asRun(member.runId), system.runId));
    });

    it("by a finished run: its own token gives none; a session opened while it ran is refused", async () => {
      const { runId } = await systemRun();
      const token = await openSession(asRun(runId));
      expect(await callSession(token)).toEqual(SYSTEM);
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
      expect(["none", "refused"]).toContain(await routeOutcome(asRun(runId), runId));
      expect(["none", "refused"]).toContain(await routeOutcome(asKey(runId), runId));
      const late = await request(app).post("/api/tool-gateway/tools/call")
        .set("x-paperclip-tool-gateway-token", token).send({ tool: TOOL, parameters: {} });
      expect(late.status, JSON.stringify(late.body)).toBe(401);
      expect(received).toHaveLength(0);
    });
  });

  describe("the kind is lowered to none", () => {
    it("when a linked task has an unproven write row", async () => {
      const { runId, taskId } = await systemRun();
      expect(await viaGateway(asRun(runId))).toEqual(SYSTEM);
      const byKey = await request(app).post(`/api/issues/${taskId}/comments`).set(asKey(runId)).send({ body: "By key" });
      expect(byKey.status, JSON.stringify(byKey.body)).toBe(201);
      expect((await viaGateway(asRun(runId))).kind).toBe("none");
    });

    it("when the identity row predates this release", async () => {
      const { runId } = await systemRun();
      expect(await viaGateway(asRun(runId))).toEqual(SYSTEM);
      await db.update(runIdentityContexts).set({ pluginCallerVersion: null }).where(eq(runIdentityContexts.runId, runId));
      expect((await viaGateway(asRun(runId))).kind).toBe("none");
    });
  });

  it("ignores people named in the request body", async () => {
    const { runId } = await systemRun();
    const forged = { onBehalfOfKind: "agent_service", onBehalfOfPeople: [OWNER] };
    expect(await viaRoute(asRun(runId), runId, forged)).toEqual(SYSTEM);
  });

  describe("tenant", () => {
    it("a run of company A read with company B's id gives none and no people", async () => {
      const { runId } = await memberRun();
      expect(await pluginCallerForRun(db, { companyId, runId, proven: true }))
        .toMatchObject({ kind: "person", people: [MEMBER] });
      expect(await pluginCallerForRun(db, { companyId: otherCompanyId, runId, proven: true }))
        .toMatchObject({ kind: "none", people: [] });
    });
  });

  describe("fail closed", () => {
    it("an unreadable causing run gives none", async () => {
      const cause = await systemRun();
      const helper = await startRun({ type: "agent", agentId, runId: cause.runId });
      expect(await viaGateway(asRun(helper.runId))).toEqual(SYSTEM);
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.id, cause.runId));
      expect((await viaGateway(asRun(helper.runId))).kind).toBe("none");
    });

    it("a throwing member-restriction read refuses the call (503) on the gateway and the route", async () => {
      // Core named the member as the run's person, so both paths read his restriction.
      const { runId } = await startRun({ type: "user", userId: MEMBER }, { byUser: MEMBER, person: MEMBER });
      const token = await openSession(asRun(runId));
      resolverFails.on = true;
      const gateway = await request(app).post("/api/tool-gateway/tools/call")
        .set("x-paperclip-tool-gateway-token", token).send({ tool: TOOL, parameters: {} });
      expect(gateway.status, JSON.stringify(gateway.body)).toBe(503);
      const route = await request(app).post("/api/plugins/tools/execute").set(asRun(runId)).send({
        tool: TOOL, parameters: {}, runContext: { agentId, runId, companyId, projectId: null },
      });
      expect(route.status, JSON.stringify(route.body)).toBe(503);
      expect(received).toHaveLength(0);
    });
  });

  /**
   * PAR-16713 (PAR-16697 stage 3a): what core really hands a plugin on the gateway and the tool route goes into
   * the real kit guard under `enforce`. The plugin side is a stub context: OWNER owns the company, MEMBER is an
   * operator with no grant.
   */
  describe("the kit guard judges what core sends (stage 3a)", () => {
    function guarded() {
      const state = new Map<string, unknown>([["company", { mode: "enforce", rev: 1, userIds: [], receivedAt: new Date().toISOString() }]]);
      const members = [
        { principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner" },
        { principalType: "user", principalId: MEMBER, status: "active", membershipRole: "operator" },
      ];
      const tools = new Map<string, (p: unknown, r: ToolRunContext) => Promise<ToolResult>>();
      const ctx = {
        state: { get: async (scope: { stateKey: string }) => state.get(scope.stateKey) ?? null },
        access: { members: { list: async () => members } },
        db: { query: async () => [] },
        events: { on: () => undefined, emit: async () => undefined },
        actions: { register: () => undefined },
        tools: { register: (name: string, _d: unknown, h: (p: unknown, r: ToolRunContext) => Promise<ToolResult>) => void tools.set(name, h) },
        logger: { info: () => undefined },
      } as unknown as PluginContext;
      const guard = createAccessGuard(ctx, {
        pluginKey: "partnersinbiz.ads",
        table: { "tool:view": { resource: "ads.work", action: "view" }, "tool:admin": ADMIN_ONLY, "tool:grant": CHANGES_ACCESS(ADMIN_ONLY) },
      });
      for (const name of ["view", "admin", "grant"]) {
        guard.tool(name, { displayName: name, description: name, parametersSchema: { type: "object" } }, async () => ({ content: "reached" }));
      }
      /** "pass" when the guarded handler ran, else "refused", for the context core sent on the last call. */
      return async (name: "view" | "admin" | "grant") => {
        expect(received).toHaveLength(1);
        const out = await tools.get(name)!({}, received[0]!);
        return out.content === "reached" ? "pass" : "refused";
      };
    }
    const judge = guarded();
    const verdicts = async () => ({ view: await judge("view"), admin: await judge("admin"), grant: await judge("grant") });

    it("proven system work passes, ADMIN_ONLY too; the flagged entry is refused; on the gateway and the route", async () => {
      const { runId } = await systemRun();
      await viaGateway(asRun(runId));
      expect(await verdicts()).toEqual({ view: "pass", admin: "pass", grant: "refused" });
      await viaRoute(asRun(runId), runId);
      expect(await verdicts()).toEqual({ view: "pass", admin: "pass", grant: "refused" });
    });

    it("the member's run, and a system run once it checks out the member's task, are judged as the member", async () => {
      const member = await memberRun();
      await viaGateway(asRun(member.runId));
      expect(await verdicts()).toEqual({ view: "refused", admin: "refused", grant: "refused" });

      const { runId } = await systemRun();
      const created = await request(app).post(`/api/companies/${companyId}/issues`).set(asMember)
        .send({ title: "Member's task for the guard", projectId, status: "todo", assigneeAgentId: agentId });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const checkout = await request(app).post(`/api/issues/${created.body.id}/checkout`).set(asRun(runId))
        .send({ agentId, expectedStatuses: ["todo"] });
      expect(checkout.status, JSON.stringify(checkout.body)).toBe(200);
      await viaRoute(asRun(runId), runId);
      expect(await verdicts()).toEqual({ view: "refused", admin: "refused", grant: "refused" });
    });

    it("a long-lived key naming the system run gets none and is refused, though its person is the owner", async () => {
      const { runId } = await systemRun();
      await viaGateway(asKey(runId));
      expect(await verdicts()).toEqual({ view: "refused", admin: "refused", grant: "refused" });
    });

    /**
     * PAR-18224 (PAR-16718 check 5): the owner's take-over holds on the next wake of the task. The next run
     * inherits the task's identity context (continuation, else origin) as the heartbeat dispatches it; that
     * context was the member's, so classing it put him back though he did nothing.
     */
    describe("owner take-over holds on the next wake (PAR-18224)", () => {
      const asOwner = { "x-test-session": OWNER };
      const people = async (issueId: string) =>
        (await listTaskPeople(db, { companyId, issueId })).map((row) => row.userId ?? `<${row.kind}>`).sort();
      const identityOf = async (issueId: string) => (await db.select({
        continuation: issues.continuationIdentityContextId, origin: issues.originIdentityContextId,
      }).from(issues).where(eq(issues.id, issueId)))[0]!;

      /** A wake on `taskId` as the heartbeat dispatches it (`heartbeat.ts`, run identity). */
      async function wakeOn(
        taskId: string, by: string | null, options: { commentId?: string; cause: string; parentContextId?: string },
      ) {
        const inherited = await identityOf(taskId);
        const [wake] = by
          ? await db.insert(agentWakeupRequests).values({
              companyId, agentId, source: "on_demand", reason: options.cause, status: "claimed",
              requestedByActorType: "user", requestedByActorId: by, payload: { issueId: taskId },
            }).returning()
          : [];
        const [run] = await db.insert(heartbeatRuns).values({
          companyId, agentId, invocationSource: by ? "on_demand" : "timer", status: "running", startedAt: new Date(),
          wakeupRequestId: wake?.id ?? null,
          contextSnapshot: {
            issueId: taskId, ...(options.commentId ? { wakeCommentId: options.commentId } : {}),
            [WAKE_CAUSE_CONTEXT_KEY]: by ? { type: "user", userId: by } : { type: "system", origin: "routine_schedule" },
          },
        }).returning();
        await initializeRunIdentity(db, {
          companyId, runId: run!.id, issueId: taskId, responsibleUserId: by ?? OWNER, cause: options.cause,
          messageIds: options.commentId ? [options.commentId] : [],
          parentContextId: options.parentContextId ?? inherited.continuation ?? inherited.origin,
        });
        return run!.id;
      }

      /** The member creates a task for the agent, and the agent's run on it works for him. */
      async function membersTask() {
        const created = await request(app).post(`/api/companies/${companyId}/issues`).set(asMember)
          .send({ title: `Member's task ${randomUUID()}`, projectId, status: "todo", assigneeAgentId: agentId });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const taskId = created.body.id as string;
        const runId = await wakeOn(taskId, MEMBER, { cause: "issue_assigned" });
        await viaGateway(asRun(runId));
        expect(await verdicts()).toMatchObject({ view: "refused" });
        await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
        expect(await people(taskId)).toEqual([MEMBER]);
        return taskId;
      }

      async function ownerComments(taskId: string) {
        const comment = await request(app).post(`/api/issues/${taskId}/comments`).set(asOwner).send({ body: "I take this over" });
        expect(comment.status, JSON.stringify(comment.body)).toBe(201);
        return comment.body.id as string;
      }

      it("the owner takes over and comments: the woken run passes and the member is not back on the task", async () => {
        const taskId = await membersTask();
        const takeOver = await request(app).post(`/api/issues/${taskId}/access-people/take-over`).set(asOwner).send({});
        expect(takeOver.status, JSON.stringify(takeOver.body)).toBe(200);
        expect(await people(taskId)).toEqual([]);

        const runId = await wakeOn(taskId, OWNER, { commentId: await ownerComments(taskId), cause: "issue_commented" });
        expect(await people(taskId)).toEqual([OWNER]);
        expect(await viaGateway(asRun(runId))).toEqual({ kind: "person", people: [OWNER] });
        expect(await verdicts()).toMatchObject({ view: "pass" });
      });

      it("a wake with no message after the take-over does not inherit the member's context", async () => {
        const taskId = await membersTask();
        const memberContext = (await identityOf(taskId)).continuation;
        expect(memberContext).toBeTruthy();
        expect((await request(app).post(`/api/issues/${taskId}/access-people/take-over`).set(asOwner).send({})).status).toBe(200);
        expect(await identityOf(taskId)).toEqual({ continuation: null, origin: null });
        const [entry] = await db.select().from(activityLog).where(and(
          eq(activityLog.entityId, taskId), eq(activityLog.action, "issue.access_taken_over")));
        expect(entry!.details).toMatchObject({ clearedIdentityContexts: { continuation: memberContext, origin: null } });

        const runId = await wakeOn(taskId, null, { cause: "heartbeat_timer" });
        expect(await people(taskId)).toEqual([OWNER]);
        await viaGateway(asRun(runId));
        expect(await verdicts()).toMatchObject({ view: "pass" });

        // The owner's own context is not a removed person's: a second take-over keeps it.
        const ownerContext = (await identityOf(taskId)).continuation;
        expect(ownerContext).toBeTruthy();
        expect((await request(app).post(`/api/issues/${taskId}/access-people/take-over`).set(asOwner).send({})).status).toBe(200);
        expect((await identityOf(taskId)).continuation).toBe(ownerContext);
      });

      it("an inherited member context that the owner's comment replaces does not put the member on the task", async () => {
        // The member's context reaches the run from another source than the task (a parent run, a wake context).
        const memberContext = (await identityOf(await membersTask())).continuation!;
        const created = await request(app).post(`/api/companies/${companyId}/issues`).set(asOwner)
          .send({ title: `Owner's task ${randomUUID()}`, projectId, status: "todo", assigneeAgentId: agentId });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const taskId = created.body.id as string;
        const runId = await wakeOn(taskId, OWNER, {
          commentId: await ownerComments(taskId), cause: "issue_commented", parentContextId: memberContext,
        });
        expect(await people(taskId)).toEqual([OWNER]);
        await viaGateway(asRun(runId));
        expect(await verdicts()).toMatchObject({ view: "pass" });
      });

      it("without a take-over the same owner comment keeps the member on the task (no loosening)", async () => {
        const taskId = await membersTask();
        const runId = await wakeOn(taskId, OWNER, { commentId: await ownerComments(taskId), cause: "issue_commented" });
        expect(await people(taskId)).toEqual([MEMBER, OWNER].sort());
        await viaGateway(asRun(runId));
        expect(await verdicts()).toMatchObject({ view: "refused" });
      });
    });
  });
});

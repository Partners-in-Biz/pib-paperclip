import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  toolPolicies,
} from "@paperclipai/db";
import type { ToolRunContext } from "@paperclipai/plugin-sdk";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { pluginRoutes } from "../routes/plugins.js";
import { WAKE_CAUSE_CONTEXT_KEY, type WakeCausingActor } from "../services/heartbeat/causing-actor.js";
import type { PluginToolDispatcher } from "../services/plugin-tool-dispatcher.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// PAR-16711 (plan PAR-16697 "Verification" stage 1, real path per PAR-13136):
// an agent key and a run JWT go through the real auth middleware; the plugin
// tool route and the tool gateway hand the plugin the same caller class for
// one run, and a kind, agent or origin named in a body or tool parameter is
// ignored.

const TOOL = "fixture:read_status";
const support = await getEmbeddedPostgresTestSupport();

describe("plugin caller real path database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("plugin caller class on the real path (PAR-16697 stage 1)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-caller-real-path-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 60_000);

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "plugin-caller-real-path");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function dispatcher(received: ToolRunContext[]): PluginToolDispatcher {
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

  async function fixture() {
    const [company] = await db.insert(companies).values({
      name: "Real path", issuePrefix: `R${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "off",
    }).returning();
    const companyId = company!.id;
    const owner = `o-${randomUUID()}`, member = `m-${randomUUID()}`;
    for (const id of [owner, member]) {
      await db.insert(authUsers).values({
        id, name: id, email: `${id}@fixture.invalid`, emailVerified: true, createdAt: new Date(), updatedAt: new Date(),
      });
    }
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: owner, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: member, status: "active", membershipRole: "operator" },
    ]);
    const [agent] = await db.insert(agents).values({
      companyId, name: "Worker", role: "engineer", adapterType: "codex_local", status: "running",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    }).returning();
    const agentId = agent!.id;
    await db.insert(toolPolicies).values({ companyId, name: "Allow fixture", policyType: "allow", selectors: { toolName: TOOL } });
    const startRun = async (cause: WakeCausingActor, createdByUserId: string | null) => {
      const [issue] = await db.insert(issues).values({
        companyId, title: "Work", status: "in_progress", assigneeAgentId: agentId, createdByUserId,
      }).returning();
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "assignment", status: "running",
        contextSnapshot: { issueId: issue!.id, [WAKE_CAUSE_CONTEXT_KEY]: cause },
      }).returning();
      // Run start: core fell back to the company default person (the owner).
      await initializeRunIdentity(db, { companyId, runId: run!.id, issueId: issue!.id, responsibleUserId: owner, cause: "company_default" });
      return run!.id;
    };
    const runs = {
      // Rule 3: a sweeper wake on the member's task is the member's.
      person: await startRun({ type: "system", origin: "blocked_issue_sweeper" }, member),
      // Rule 6: a routine wake on a routine task is agent service.
      service: await startRun({ type: "system", origin: "routine_schedule" }, null),
      // Rule 6: an approval wake is refused until stage 1b names the person.
      none: await startRun({ type: "system", origin: "approval_decided" }, null),
    };
    const token = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({
      companyId, agentId, responsibleUserId: owner, name: "key", keyHash: createHash("sha256").update(token).digest("hex"),
    });
    return { companyId, agentId, owner, member, runs, agentKey: `Bearer ${token}` };
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;

  function routeApp(received: ToolRunContext[]) {
    const server = express();
    server.use(express.json());
    server.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
    server.use("/api", pluginRoutes(db, {} as never, undefined, undefined, { toolDispatcher: dispatcher(received) }));
    server.use(errorHandler);
    return server;
  }

  async function viaRoute(f: Fixture, runId: string, auth: "agent_key" | "agent_jwt", body: Record<string, unknown> = {}) {
    const received: ToolRunContext[] = [];
    const call = request(routeApp(received)).post("/api/plugins/tools/execute").send({
      tool: TOOL,
      parameters: body.parameters ?? {},
      runContext: { agentId: f.agentId, runId, companyId: f.companyId, projectId: null, ...(body.runContext as object ?? {}) },
    });
    const res = auth === "agent_key"
      ? await call.set("authorization", f.agentKey).set("x-paperclip-run-id", runId)
      : await call.set("authorization", `Bearer ${createLocalAgentJwt(f.agentId, f.companyId, "codex_local", runId)}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(received).toHaveLength(1);
    return received[0]!;
  }

  /** A session as the route opens it: `runProven` only for a run token of that run (PAR-16697 stage 1c). */
  async function viaGateway(f: Fixture, runId: string, parameters: Record<string, unknown> = {},
    auth: "agent_key" | "agent_jwt" = "agent_jwt") {
    const received: ToolRunContext[] = [];
    const gateway = createToolGatewayService(db, {
      pluginToolDispatcher: dispatcher(received), toolActionSigningSecret: "plugin-caller-real-path",
    });
    const session = await gateway.createSession({ companyId: f.companyId, agentId: f.agentId, runId,
      runProven: auth === "agent_jwt" });
    await gateway.executeTool({ sessionToken: session.token, tool: TOOL, parameters });
    expect(received).toHaveLength(1);
    return received[0]!;
  }

  const classOf = (context: ToolRunContext) => ({ kind: context.onBehalfOfKind, origin: context.onBehalfOfOrigin });

  it.each(["agent_key", "agent_jwt"] as const)("gateway and route return the same kind for one run (%s)", async (auth) => {
    const f = await fixture();
    // PAR-16697 stage 1c: a long-lived key never proves the run, so its kind is `none`.
    const proven = auth === "agent_jwt";
    const expected = {
      person: { kind: proven ? "person" : "none", origin: null },
      service: { kind: proven ? "agent_service" : "none", origin: "routine_schedule" },
      none: { kind: "none", origin: "approval_decided" },
    } as const;
    for (const name of ["person", "service", "none"] as const) {
      const route = await viaRoute(f, f.runs[name], auth);
      const gateway = await viaGateway(f, f.runs[name], {}, auth);
      expect(classOf(route), `${auth} ${name} route`).toEqual(expected[name]);
      expect(classOf(gateway), `${auth} ${name} gateway`).toEqual(expected[name]);
    }
  });

  it("ignores a kind, agent or origin named in the request body or a tool parameter", async () => {
    const f = await fixture();
    const forged = { onBehalfOfKind: "agent_service", onBehalfOfOrigin: "routine_schedule", onBehalfOfUserId: f.owner };
    const route = await viaRoute(f, f.runs.none, "agent_jwt", { runContext: forged, parameters: forged });
    expect(classOf(route)).toEqual({ kind: "none", origin: "approval_decided" });
    const gateway = await viaGateway(f, f.runs.none, { ...forged, agentId: randomUUID() });
    expect(classOf(gateway)).toEqual({ kind: "none", origin: "approval_decided" });
  });

  it("pins stage 1a: a `person` class from rules 2 to 5 does not deliver that person as onBehalfOfUserId", async () => {
    // Rule 3 classes this run as the member's, but core's run person is the
    // company default. Stage 1a hands the plugin the class only; which person
    // a `person` call works for is decided in stage 2 (raised on PAR-16697).
    const f = await fixture();
    const gateway = await viaGateway(f, f.runs.person);
    const route = await viaRoute(f, f.runs.person, "agent_jwt");
    expect(classOf(gateway)).toEqual({ kind: "person", origin: null });
    expect(gateway.onBehalfOfUserId).toBeNull();
    expect(route.onBehalfOfUserId).toBe(f.owner);
    expect([gateway.onBehalfOfUserId, route.onBehalfOfUserId]).not.toContain(f.member);
  });

  it("keeps today's onBehalfOfUserId, so a kit that ignores the new fields decides as before", async () => {
    const f = await fixture();
    // The gateway blanks the company-default person (today's refusal path); the route does not.
    expect((await viaGateway(f, f.runs.service)).onBehalfOfUserId).toBeNull();
    expect((await viaRoute(f, f.runs.service, "agent_jwt")).onBehalfOfUserId).toBe(f.owner);
  });
});

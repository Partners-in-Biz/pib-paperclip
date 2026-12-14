import { createHash, randomUUID } from "node:crypto";
import express, { Router } from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  instanceUserRoles,
  issues,
  projects,
  toolPolicies,
  type Db,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { agentRoutes } from "../routes/agents.js";
import { pluginRoutes } from "../routes/plugins.js";
import { prepareHeartbeatExecutionConfiguration } from "../services/heartbeat/execution-configuration.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import * as ruleGroupH from "../services/member-restriction/rule-group-h.js";
import { pluginToolGate } from "../services/member-restriction/tool-gate.js";
import {
  buildMcpPluginToolNameMap,
  MAX_MCP_TOOL_NAME_LEN,
  MCP_TOOL_NAME_PATTERN,
} from "../services/plugin-mcp-tool-names.js";
import { createPluginToolDispatcher } from "../services/plugin-tool-dispatcher.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("buildMcpPluginToolNameMap (Rev 5 bijective naming contract)", () => {
  it("encodes partnersinbiz.* tools with stripped prefix and fits within 64-char combined agy budget", () => {
    const names = [
      "partnersinbiz.cockpit:access-check",
      "partnersinbiz.campaigns:create-campaign-from-template",
    ];
    const { canonicalToMcp, mcpToCanonical } = buildMcpPluginToolNameMap(names);

    expect(canonicalToMcp.get("partnersinbiz.cockpit:access-check")).toBe("cockpit__access-check");
    const longest = canonicalToMcp.get("partnersinbiz.campaigns:create-campaign-from-template")!;
    expect(longest).toBe("campaigns__create-campaign-from-template");
    expect(longest.length).toBe(40);
    expect(`mcp_pcp-p-a1b2c3d4_${longest}`.length).toBe(59);
    expect(`mcp_pcp-p-a1b2c3d4_${longest}`.length).toBeLessThanOrEqual(64);
    expect(mcpToCanonical.size).toBe(names.length);
  });

  it("encodes non-partnersinbiz plugins under x_ prefix and never renames partnersinbiz.* tools", () => {
    const base = buildMcpPluginToolNameMap(["partnersinbiz.cockpit:access-check"]);
    const withThirdParty = buildMcpPluginToolNameMap([
      "acme.cockpit:access-check",
      "cockpit:access-check",
      "acme.crm:get-lead",
      "bare-tool",
      "partnersinbiz.cockpit:access-check",
    ]);

    expect(withThirdParty.canonicalToMcp.get("partnersinbiz.cockpit:access-check")).toBe(
      base.canonicalToMcp.get("partnersinbiz.cockpit:access-check"),
    );
    expect(withThirdParty.canonicalToMcp.get("acme.crm:get-lead")).toBe("x_acme_crm__get-lead");
    expect(withThirdParty.canonicalToMcp.get("acme.cockpit:access-check")).toBe("x_acme_cockpit__access-check");
    expect(withThirdParty.canonicalToMcp.get("cockpit:access-check")).toBe("x_cockpit__access-check");
    expect(withThirdParty.canonicalToMcp.get("bare-tool")).toBe("x__bare-tool");
    expect(withThirdParty.mcpToCanonical.size).toBe(5);
  });

  it("truncates tools > 45 chars deterministically to 36 + _ + 8-hex-sha256 = 45 chars", () => {
    const longPib = "partnersinbiz.accounting:reconcile-monthly-bank-statement-transactions-v2";
    const longOther = "acme.enterprise-erp:synchronize-general-ledger-journal-entries";
    const { canonicalToMcp, mcpToCanonical } = buildMcpPluginToolNameMap([longPib, longOther]);

    const pibHash = createHash("sha256").update(longPib).digest("hex").slice(0, 8);
    const otherHash = createHash("sha256").update(longOther).digest("hex").slice(0, 8);

    const encodedPib = canonicalToMcp.get(longPib)!;
    const encodedOther = canonicalToMcp.get(longOther)!;

    expect(encodedPib).toBe(`${"accounting__reconcile-monthly-bank-statement-transactions-v2".slice(0, 36)}_${pibHash}`);
    expect(encodedPib.length).toBe(MAX_MCP_TOOL_NAME_LEN);
    expect(encodedOther).toBe(`${"x_acme_enterprise-erp__synchronize-general-ledger-journal-entries".slice(0, 36)}_${otherHash}`);
    expect(encodedOther.length).toBe(MAX_MCP_TOOL_NAME_LEN);
    expect(MCP_TOOL_NAME_PATTERN.test(encodedPib)).toBe(true);
    expect(MCP_TOOL_NAME_PATTERN.test(encodedOther)).toBe(true);
    expect(mcpToCanonical.get(encodedPib)).toBe(longPib);
    expect(mcpToCanonical.get(encodedOther)).toBe(longOther);
  });

  it("resolves sanitization collisions deterministically and bijectively", () => {
    const names = ["partnersinbiz.a_b:c", "partnersinbiz.a.b:c", "partnersinbiz.a/b:c"];
    const first = buildMcpPluginToolNameMap(names);
    const reversed = buildMcpPluginToolNameMap([...names].reverse());

    expect(first.mcpToCanonical.size).toBe(names.length);
    for (const canonical of names) {
      const encoded = first.canonicalToMcp.get(canonical)!;
      expect(encoded).toBe(reversed.canonicalToMcp.get(canonical));
      expect(MCP_TOOL_NAME_PATTERN.test(encoded)).toBe(true);
      expect(first.mcpToCanonical.get(encoded)).toBe(canonical);
    }
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe("POST /api/mcp/plugin-tools database support", () => {
  it.runIf(Boolean(process.env.CI))("runs database-backed MCP tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

const COCKPIT_KEY = "partnersinbiz.cockpit";
const BILLING_KEY = "partnersinbiz.billing";
const PROJECT_KEY = "partnersinbiz.proj";

function makeManifest(
  id: string,
  tools: Array<{ name: string; description: string; parametersSchema?: Record<string, unknown> }>,
): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: `${id} test plugin`,
    author: "Paperclip",
    categories: ["automation"],
    capabilities: [],
    entrypoints: { worker: "dist/worker.js" },
    tools: tools.map((t) => ({
      name: t.name,
      displayName: t.name,
      description: t.description,
      parametersSchema: t.parametersSchema ?? { type: "object", properties: {} },
    })),
  } as unknown as PaperclipPluginManifestV1;
}

(support.supported ? describe : describe.skip)("POST /api/mcp/plugin-tools (real actorMiddleware)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  const workerCalls: Array<{ pluginId: string; method: string; params: Record<string, unknown> }> = [];
  const workerCall = vi.fn(async (pluginId: string, method: string, params: Record<string, unknown>) => {
    workerCalls.push({ pluginId, method, params });
    const toolName = String(params.toolName ?? params.name ?? "");
    const runContext = params.runContext as { projectId?: string } | undefined;
    if (toolName === "project-only" && !runContext?.projectId) {
      return { error: "projectId is required for project-scoped tools" };
    }
    return { content: `ok:${toolName}`, data: { echoed: params.parameters } };
  });
  const workerManager = { isRunning: () => true, call: workerCall } as unknown as PluginWorkerManager;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-tools-mcp-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "plugin-tools-mcp-test-secret");
    workerCalls.length = 0;
    workerCall.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function seedFixture(opts?: { memberRestrictionMode?: "off" | "enforce" }) {
    const [company] = await db
      .insert(companies)
      .values({
        name: `MCP Test ${randomUUID().slice(0, 6)}`,
        issuePrefix: `M${randomUUID().slice(0, 5).toUpperCase()}`,
        memberRestrictionMode: opts?.memberRestrictionMode ?? "enforce",
      })
      .returning();
    const companyId = company!.id;

    const ownerId = `owner-${randomUUID()}`;
    const restrictedId = `restricted-${randomUUID()}`;
    for (const id of [ownerId, restrictedId]) {
      await db.insert(authUsers).values({
        id,
        name: id,
        email: `${id}@fixture.invalid`,
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }

    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "MCP Agent",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })
      .returning();
    const agentId = agent!.id;

    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerId, status: "active", membershipRole: "owner" },
      {
        companyId,
        principalType: "user",
        principalId: restrictedId,
        status: "active",
        membershipRole: "operator",
        restricted: true,
        restrictedPluginKeys: [COCKPIT_KEY],
        restrictedAgentIds: [agentId],
      },
    ]);

    // Grant cockpit:access-check and proj:project-only; require_approval on billing:charge;
    // leave billing:secret-op ungranted (no allow policy).
    await db.insert(toolPolicies).values([
      {
        companyId,
        name: "Allow cockpit",
        policyType: "allow",
        selectors: { agentId, toolName: `${COCKPIT_KEY}:access-check` },
      },
      {
        companyId,
        name: "Allow proj",
        policyType: "allow",
        selectors: { agentId, toolName: `${PROJECT_KEY}:project-only` },
      },
      {
        companyId,
        name: "Require approval billing charge",
        policyType: "require_approval",
        priority: 10,
        selectors: { agentId, toolName: `${BILLING_KEY}:charge` },
      },
    ]);

    const [project] = await db
      .insert(projects)
      .values({ companyId, name: "Project Alpha" })
      .returning();
    const projectId = project!.id;

    const [issue] = await db
      .insert(issues)
      .values({
        companyId,
        projectId,
        title: "MCP Issue",
        status: "in_progress",
        assigneeAgentId: agentId,
        createdByUserId: ownerId,
        responsibleUserId: ownerId,
      })
      .returning();
    const issueId = issue!.id;

    const createRun = async (overrides?: Partial<typeof heartbeatRuns.$inferInsert>) => {
      const [run] = await db
        .insert(heartbeatRuns)
        .values({
          companyId,
          agentId,
          invocationSource: "assignment",
          status: "running",
          responsibleUserId: ownerId,
          contextSnapshot: { issueId, projectId },
          ...overrides,
        })
        .returning();
      return run!.id;
    };

    const runId = await createRun();
    const jwt = (rId = runId, userId: string | null = ownerId, aId = agentId, cId = companyId) =>
      `Bearer ${createLocalAgentJwt(aId, cId, "process", rId, userId)}`;

    return { companyId, agentId, ownerId, restrictedId, projectId, issueId, runId, createRun, jwt };
  }

  function buildApp(opts?: { deploymentMode?: "authenticated" | "local_trusted"; dbOverride?: Db }) {
    const activeDb = opts?.dbOverride ?? db;
    const dispatcher = createPluginToolDispatcher({ workerManager, toolGate: pluginToolGate(activeDb) });
    dispatcher.registerPluginTools(
      COCKPIT_KEY,
      makeManifest(COCKPIT_KEY, [{ name: "access-check", description: "Check access" }]),
      randomUUID(),
    );
    dispatcher.registerPluginTools(
      BILLING_KEY,
      makeManifest(BILLING_KEY, [
        { name: "charge", description: "Charge customer" },
        { name: "secret-op", description: "Ungranted secret op" },
      ]),
      randomUUID(),
    );
    dispatcher.registerPluginTools(
      PROJECT_KEY,
      makeManifest(PROJECT_KEY, [{ name: "project-only", description: "Project-scoped tool" }]),
      randomUUID(),
    );
    const toolGateway = createToolGatewayService(activeDb, {
      pluginToolDispatcher: dispatcher,
      toolActionSigningSecret: "plugin-tools-mcp-signing-secret",
    });
    const executeSpy = vi.spyOn(toolGateway, "executePluginTool");

    const server = express();
    server.use(express.json());
    server.use(
      actorMiddleware(activeDb, {
        deploymentMode: opts?.deploymentMode ?? "authenticated",
        resolveSession: async (req) => {
          const userId = req.header("x-test-user");
          return userId
            ? ({ session: { id: `sess-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never)
            : null;
        },
      }),
    );
    const api = Router();
    api.use(memberRestrictionRouteGuard(activeDb));
    api.use(agentRoutes(activeDb));
    api.use(pluginRoutes(activeDb, {} as never, undefined, undefined, { toolDispatcher: dispatcher }, undefined, { toolGateway }));
    server.use("/api", api);
    server.use(errorHandler);
    return { server, executeSpy };
  }

  it("handles GET 405, initialize, notifications/initialized 202, unknown method, tools/list, and tools/call (encoded + canonical)", async () => {
    const f = await seedFixture();
    const { server, executeSpy } = buildApp();

    const getRes = await request(server).get("/api/mcp/plugin-tools").set("authorization", f.jwt());
    expect(getRes.status).toBe(405);
    expect(getRes.headers.allow).toBe("POST");

    const init = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(init.status).toBe(200);
    expect(init.body.result).toEqual({
      protocolVersion: "2025-03-26",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "paperclip-plugin-tools", version: "1" },
    });

    const notif = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notif.status).toBe(202);

    const unknown = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({ jsonrpc: "2.0", id: 2, method: "resources/list" });
    expect(unknown.status).toBe(200);
    expect(unknown.body.error).toEqual({ code: -32601, message: "Method not found" });

    const list = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(list.status).toBe(200);
    const listedNames = list.body.result.tools.map((t: { name: string }) => t.name);
    expect(listedNames).toContain("cockpit__access-check");
    expect(listedNames).not.toContain("billing__secret-op");
    expect(listedNames).not.toContain(`${BILLING_KEY}:secret-op`);

    // Call by encoded name
    const callEncoded = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "cockpit__access-check", arguments: { ping: 1 } } });
    expect(callEncoded.status).toBe(200);
    expect(callEncoded.body.result.isError).toBeUndefined();
    expect(callEncoded.body.result.structuredContent).toBeUndefined();
    expect(callEncoded.body.result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({
          pluginId: COCKPIT_KEY,
          toolName: "access-check",
          result: { content: "ok:access-check", data: { echoed: { ping: 1 } } },
        }),
      },
    ]);
    expect(executeSpy.mock.calls[0]![0]).toMatchObject({
      tool: `${COCKPIT_KEY}:access-check`,
      runProven: true,
    });

    // Call by canonical name fallback
    const callCanonical = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: `${COCKPIT_KEY}:access-check`, arguments: { ping: 2 } },
      });
    expect(callCanonical.status).toBe(200);
    expect(callCanonical.body.result.isError).toBeUndefined();
    expect(callCanonical.body.result.structuredContent).toBeUndefined();
    expect(executeSpy.mock.calls[1]![0]).toMatchObject({
      tool: `${COCKPIT_KEY}:access-check`,
      runProven: true,
    });
  });

  it("refuses ungranted tools under both encoded (tool_not_found, no oracle) and canonical (policy reasonCode) names, and matches require_approval details", async () => {
    const f = await seedFixture();
    const { server } = buildApp();

    // Ungranted encoded name -> tool_not_found (zero existence oracle)
    const deniedEncoded = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "billing__secret-op", arguments: {} } });
    expect(deniedEncoded.status).toBe(200);
    expect(deniedEncoded.body.result.isError).toBe(true);
    const encodedPayload = JSON.parse(deniedEncoded.body.result.content[0].text);
    expect(encodedPayload.reasonCode).toBe("tool_not_found");

    // Ungranted canonical name -> policy refusal with exact reasonCode + refusal text
    const httpDenied = await request(server)
      .post("/api/plugins/tools/execute")
      .set("authorization", f.jwt())
      .send({
        tool: `${BILLING_KEY}:secret-op`,
        parameters: {},
        runContext: { agentId: f.agentId, runId: f.runId, companyId: f.companyId, projectId: f.projectId },
      });
    const mcpDenied = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: `${BILLING_KEY}:secret-op`, arguments: {} } });
    expect(mcpDenied.status).toBe(200);
    expect(mcpDenied.body.result.isError).toBe(true);
    const mcpDeniedPayload = JSON.parse(mcpDenied.body.result.content[0].text);
    expect(mcpDeniedPayload.reasonCode).toBe(httpDenied.body.reasonCode);
    expect(mcpDeniedPayload.error).toBe(httpDenied.body.error);

    // require_approval tool -> matches /api/plugins/tools/execute reasonCode + approval details
    const httpApproval = await request(server)
      .post("/api/plugins/tools/execute")
      .set("authorization", f.jwt())
      .send({
        tool: `${BILLING_KEY}:charge`,
        parameters: { amount: 100 },
        runContext: { agentId: f.agentId, runId: f.runId, companyId: f.companyId, projectId: f.projectId },
      });
    const mcpApproval = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "billing__charge", arguments: { amount: 100 } } });
    expect(mcpApproval.status).toBe(200);
    expect(mcpApproval.body.result.isError).toBe(true);
    const mcpApprovalPayload = JSON.parse(mcpApproval.body.result.content[0].text);
    expect(mcpApprovalPayload.reasonCode).toBe(httpApproval.body.reasonCode);
    expect(mcpApprovalPayload.error).toBe(httpApproval.body.error);
    expect(Object.keys(mcpApprovalPayload).sort()).toEqual(Object.keys(httpApproval.body).sort());
    expect(mcpApprovalPayload.actionRequestId ?? mcpApprovalPayload.approvalId ?? mcpApprovalPayload.interactionId).toBeTruthy();
  });

  it("rejects real agent_key, board session, and browser session; propagates actingPerson; maps toolRouteCallerError throw to 503 MEMBER_RESTRICTION_UNAVAILABLE", async () => {
    const f = await seedFixture();
    const { server } = buildApp();

    // Real agent_key in DB
    const rawKey = `pcp_test_${randomUUID().replace(/-/g, "")}`;
    await db.insert(agentApiKeys).values({
      companyId: f.companyId,
      agentId: f.agentId,
      name: "Test key",
      keyHash: createHash("sha256").update(rawKey).digest("hex"),
    });
    const agentKeyRes = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", `Bearer ${rawKey}`)
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(agentKeyRes.status).toBe(403);

    // Authenticated browser session (owner)
    const browserRes = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("x-test-user", f.ownerId)
      .send({ jsonrpc: "2.0", id: 2, method: "initialize" });
    expect(browserRes.status).toBe(403);

    // Unauthenticated request
    const unauthRes = await request(server)
      .post("/api/mcp/plugin-tools")
      .send({ jsonrpc: "2.0", id: 3, method: "initialize" });
    expect(unauthRes.status).toBe(401);

    // Local trusted board session
    const { server: localBoardServer } = buildApp({ deploymentMode: "local_trusted" });
    const boardRes = await request(localBoardServer)
      .post("/api/mcp/plugin-tools")
      .send({ jsonrpc: "2.0", id: 4, method: "initialize" });
    expect(boardRes.status).toBe(403);

    // Restricted-member run propagates actingPerson into runContext
    const restrictedRunId = await f.createRun({ responsibleUserId: f.restrictedId });
    const restrictedCall = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt(restrictedRunId, f.restrictedId))
      .send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "cockpit__access-check", arguments: {} } });
    expect(restrictedCall.status).toBe(200);
    expect(restrictedCall.body.result.isError).toBeUndefined();
    const lastRunContext = workerCalls.at(-1)?.params.runContext as Record<string, unknown>;
    expect(lastRunContext).toMatchObject({
      onBehalfOfUserId: f.restrictedId,
      onBehalfOfRestricted: true,
    });

    // toolRouteCallerError throw -> 503 MEMBER_RESTRICTION_UNAVAILABLE
    vi.spyOn(ruleGroupH, "toolRouteCallerError").mockRejectedValueOnce(new Error("restriction db down"));
    const unavailableRes = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({ jsonrpc: "2.0", id: 6, method: "initialize" });
    expect(unavailableRes.status).toBe(503);
    expect(unavailableRes.body.code ?? unavailableRes.body.details?.code).toBe("MEMBER_RESTRICTION_UNAVAILABLE");
    expect(unavailableRes.body.error).toBe("Member restriction could not be read");
  });

  it("enforces fail-closed heartbeatRuns lookup (DB throw 503, missing/mismatched 403, finished runs 403 run_not_active, valid near-expiry JWT succeeds)", async () => {
    const f = await seedFixture();
    const { server } = buildApp();

    // Missing run -> 403
    const missingRunRes = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt(randomUUID()))
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(missingRunRes.status).toBe(403);

    // Mismatched agentId -> 403
    const [otherAgent] = await db
      .insert(agents)
      .values({
        companyId: f.companyId,
        name: "Other Agent",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })
      .returning();
    const mismatchedRes = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt(f.runId, f.ownerId, otherAgent!.id))
      .send({ jsonrpc: "2.0", id: 2, method: "initialize" });
    expect(mismatchedRes.status).toBe(403);

    // Finished runs (succeeded, failed, cancelled) -> 403 even with unexpired 48h JWT
    // (succeeded/failed hit route's run_not_active; cancelled is also rejected 403 by actorMiddleware)
    for (const status of ["succeeded", "failed", "cancelled"] as const) {
      const finishedRunId = await f.createRun({ status });
      const res = await request(server)
        .post("/api/mcp/plugin-tools")
        .set("authorization", f.jwt(finishedRunId))
        .send({ jsonrpc: "2.0", id: 3, method: "initialize" });
      expect(res.status, `status=${status}`).toBe(403);
      if (status !== "cancelled") {
        expect(res.body.reasonCode, `status=${status}`).toBe("run_not_active");
      } else {
        expect(
          res.body.reasonCode === "run_not_active" || typeof res.body.error === "string",
          `status=${status} body=${JSON.stringify(res.body)}`,
        ).toBe(true);
      }
    }

    // Valid near-expiry JWT on active run succeeds
    vi.stubEnv("PAPERCLIP_AGENT_JWT_TTL_SECONDS", "5");
    const nearExpiryJwt = `Bearer ${createLocalAgentJwt(f.agentId, f.companyId, "process", f.runId, f.ownerId)}`;
    const activeRes = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", nearExpiryJwt)
      .send({ jsonrpc: "2.0", id: 4, method: "initialize" });
    expect(activeRes.status).toBe(200);

    // DB throw on heartbeatRuns lookup inside POST /api/mcp/plugin-tools -> 503
    // (let actorMiddleware's initial heartbeatRuns query pass so we exercise the route's own fail-closed catch)
    const originalSelect = db.select.bind(db);
    let heartbeatRunsQueryCount = 0;
    vi.spyOn(db, "select").mockImplementation(((...args: unknown[]) => {
      const builder = (originalSelect as (...a: unknown[]) => { from: (table: unknown) => unknown })(...args);
      const originalFrom = builder.from.bind(builder);
      builder.from = (table: unknown) => {
        if (table === heartbeatRuns) {
          heartbeatRunsQueryCount += 1;
          if (heartbeatRunsQueryCount >= 2) {
            return {
              where: () => ({
                limit: () => Promise.reject(new Error("simulated db outage")),
              }),
            };
          }
        }
        return originalFrom(table);
      };
      return builder;
    }) as typeof db.select);
    const dbThrowRes = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({ jsonrpc: "2.0", id: 5, method: "initialize" });
    expect(dbThrowRes.status).toBe(503);
  });

  it("runContext parity: POST /api/plugins/tools/execute and POST /api/mcp/plugin-tools produce deeply identical runContext across projectId sources", async () => {
    const f = await seedFixture();
    const { server } = buildApp();

    // Case 1: projectId from contextSnapshot.projectId
    await request(server)
      .post("/api/plugins/tools/execute")
      .set("authorization", f.jwt())
      .send({
        tool: `${PROJECT_KEY}:project-only`,
        parameters: { case: 1 },
        runContext: { agentId: f.agentId, runId: f.runId, companyId: f.companyId, projectId: f.projectId },
      });
    const httpCtx1 = workerCalls.at(-1)?.params.runContext;

    await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt())
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "proj__project-only", arguments: { case: 1 } } });
    const mcpCtx1 = workerCalls.at(-1)?.params.runContext;
    expect(mcpCtx1).toEqual(httpCtx1);
    expect((mcpCtx1 as Record<string, unknown>).projectId).toBe(f.projectId);

    // Case 2: projectId derived from issues.projectId when contextSnapshot has only issueId
    const issueOnlyRunId = await f.createRun({ contextSnapshot: { issueId: f.issueId } });
    await request(server)
      .post("/api/plugins/tools/execute")
      .set("authorization", f.jwt(issueOnlyRunId))
      .send({
        tool: `${PROJECT_KEY}:project-only`,
        parameters: { case: 2 },
        runContext: { agentId: f.agentId, runId: issueOnlyRunId, companyId: f.companyId, projectId: f.projectId },
      });
    const httpCtx2 = workerCalls.at(-1)?.params.runContext;

    await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt(issueOnlyRunId))
      .send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "proj__project-only", arguments: { case: 2 } } });
    const mcpCtx2 = workerCalls.at(-1)?.params.runContext;
    expect(mcpCtx2).toEqual(httpCtx2);
    expect((mcpCtx2 as Record<string, unknown>).projectId).toBe(f.projectId);

    // Case 3: neither projectId nor issueId -> projectId === "", refused by project-scoped tool
    const noProjectRunId = await f.createRun({ contextSnapshot: {} });
    const httpNoProj = await request(server)
      .post("/api/plugins/tools/execute")
      .set("authorization", f.jwt(noProjectRunId))
      .send({
        tool: `${PROJECT_KEY}:project-only`,
        parameters: { case: 3 },
        runContext: { agentId: f.agentId, runId: noProjectRunId, companyId: f.companyId, projectId: null },
      });
    const httpCtx3 = workerCalls.at(-1)?.params.runContext;

    const mcpNoProj = await request(server)
      .post("/api/mcp/plugin-tools")
      .set("authorization", f.jwt(noProjectRunId))
      .send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "proj__project-only", arguments: { case: 3 } } });
    const mcpCtx3 = workerCalls.at(-1)?.params.runContext;
    expect(mcpCtx3).toEqual(httpCtx3);
    expect((mcpCtx3 as Record<string, unknown>).projectId).toBe("");
    expect(httpNoProj.body.result.error).toBe("projectId is required for project-scoped tools");
    expect(JSON.parse(mcpNoProj.body.result.content[0].text).result.error).toBe(
      "projectId is required for project-scoped tools",
    );
  });

  it("Quinn flag plumbing: adapterConfig.nativePluginToolsMcp survives agent PATCH validation and reaches runtimeConfig on next run", async () => {
    const f = await seedFixture();
    await db.insert(instanceUserRoles).values({ userId: f.ownerId, role: "instance_admin" });
    const { server } = buildApp();

    const patchRes = await request(server)
      .patch(`/api/agents/${f.agentId}`)
      .set("x-test-user", f.ownerId)
      .send({
        adapterConfig: { nativePluginToolsMcp: true },
      });
    expect(patchRes.status, JSON.stringify(patchRes.body)).toBe(200);
    expect(patchRes.body.adapterConfig).toMatchObject({ nativePluginToolsMcp: true });

    const [updatedAgent] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.id, f.agentId), eq(agents.companyId, f.companyId)))
      .limit(1);
    expect(updatedAgent?.adapterConfig).toMatchObject({ nativePluginToolsMcp: true });

    const [run] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, f.runId))
      .limit(1);

    const prepared = await prepareHeartbeatExecutionConfiguration(db, {
      run: run!,
      agent: updatedAgent!,
      task: {
        issueId: null,
        context: {},
        responsibleUserId: f.ownerId,
        acceptedPlanContinuationWake: false,
        acceptedPlanWakeRoutingDecision: null,
        taskProjectContext: null,
        routineEnvContext: { env: {}, source: null, routineId: null, routineRunId: null },
        pinnedSkillTest: null,
        light: null,
      },
      config: {
        sourceWorkspaceConfig: updatedAgent!.adapterConfig as Record<string, unknown>,
        aiBinding: undefined,
      },
      policy: {
        trustPreset: "standard",
        useIsolatedTaskDirectory: false,
        requestedExecutionWorkspaceMode: "shared_workspace",
        explicitTaskDirectory: false,
      },
      environment: {
        selectedEnvironmentId: null,
        selectedEnvironmentForConfig: null,
        resolvedInstanceSettings: {
          experimental: {
            enableWorkspaceBranchReconcileForward: false,
            enableWorkspaceDirtyQuarantineRepair: false,
          },
        } as never,
        persistedNativeExecutionInput: null,
      },
      services: {
        secretsSvc: {
          resolveAdapterConfigForRuntime: async (_companyId: string, config: Record<string, unknown>) => ({
            config,
            secretKeys: new Set<string>(),
            secretManifest: [],
          }),
        } as never,
        companySkills: {
          withRuntimeSkillEntries: async () => [],
          runtimeSkillReuseFingerprints: async () => new Map(),
        } as never,
        appendRunEvent: async () => {},
        finalizeAiConnectionBusyDeferral: async () => {},
      },
      onFailureSecretsResolved: () => {},
      onManagedAiRuntimeAcquired: () => {},
      onIdentityRedactorPrepared: () => {},
    });

    expect(prepared.prepared).toBe(true);
    if (prepared.prepared) {
      expect(prepared.runtimeConfig.nativePluginToolsMcp).toBe(true);
    }
  });
});

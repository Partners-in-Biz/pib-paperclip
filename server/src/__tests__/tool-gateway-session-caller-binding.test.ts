import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import express from "express";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  projects,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
} from "@paperclipai/db";
import { mcpGatewayProtocolRoutes, toolGatewayRoutes } from "../routes/tool-gateway.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

// PAR-21073: a pcgt_ session token is refused when its run has finished, and
// when the request proves (agent key / run JWT) or names (X-Paperclip-Run-Id)
// another agent or run. Same-run and token-only use keep working.

const externalTestDatabase = resolveExternalTestDatabaseUrl("PAPERCLIP_TOOL_GATEWAY_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalTestDatabase ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;

async function createCompany(db: Db) {
  return db
    .insert(companies)
    .values({
      name: `Gateway binding ${randomUUID()}`,
      issuePrefix: `TB${randomUUID().slice(0, 6).toUpperCase()}`,
    })
    .returning()
    .then((rows) => rows[0]!);
}

async function createAgent(db: Db, companyId: string) {
  return db
    .insert(agents)
    .values({
      companyId,
      name: `Agent ${randomUUID()}`,
      role: "engineer",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    })
    .returning()
    .then((rows) => rows[0]!);
}

async function createIssueAndRun(db: Db, companyId: string, agentId: string) {
  const project = await db
    .insert(projects)
    .values({ companyId, name: `Project ${randomUUID()}` })
    .returning()
    .then((rows) => rows[0]!);
  const issue = await db
    .insert(issues)
    .values({
      companyId,
      projectId: project.id,
      title: `Gateway issue ${randomUUID()}`,
      status: "in_progress",
      assigneeAgentId: agentId,
    })
    .returning()
    .then((rows) => rows[0]!);
  const run = await db
    .insert(heartbeatRuns)
    .values({
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      contextSnapshot: { issueId: issue.id, projectId: project.id },
    })
    .returning()
    .then((rows) => rows[0]!);
  return { project, issue, run };
}

async function allowToolsForAgent(db: Db, companyId: string, agentId: string, toolNames: string[]) {
  const profile = await db
    .insert(toolProfiles)
    .values({
      companyId,
      profileKey: `gateway-${randomUUID()}`,
      name: `Gateway profile ${randomUUID()}`,
      defaultAction: "deny",
    })
    .returning()
    .then((rows) => rows[0]!);
  await db.insert(toolProfileBindings).values({
    companyId,
    profileId: profile.id,
    targetType: "agent",
    targetId: agentId,
  });
  await db.insert(toolProfileEntries).values(toolNames.map((toolName) => ({
    companyId,
    profileId: profile.id,
    selectorType: "tool_name" as const,
    effect: "include" as const,
    toolName,
  })));
  return profile;
}

function createTestToolGatewayService(db: Db) {
  return createToolGatewayService(db, { toolActionSigningSecret: "test-tool-action-signing-secret" });
}

function createGatewayRouteApp(
  db: Db,
  gateway = createTestToolGatewayService(db),
  actor?: Express.Request["actor"],
) {
  const app = express();
  app.use(express.json());
  if (actor) {
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
  }
  app.use(mcpGatewayProtocolRoutes(gateway));
  app.use("/api", toolGatewayRoutes(db, gateway));
  return app;
}

describeEmbeddedPostgres("tool gateway session caller binding", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (externalTestDatabase) { db = createDb(externalTestDatabase); return; }
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-tool-gateway-binding-");
    db = createDb(tempDb.connectionString);
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("refuses a pcgt_ token over the route once its run has finished (PAR-21073)", async () => {
    const company = await createCompany(db);
    const agent = await createAgent(db, company.id);
    const { run } = await createIssueAndRun(db, company.id, agent.id);
    const gateway = createTestToolGatewayService(db);
    const session = await gateway.createSession({ companyId: company.id, agentId: agent.id, runId: run.id });
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, run.id));
    const app = createGatewayRouteApp(db, gateway, {
      type: "agent",
      companyId: company.id,
      agentId: agent.id,
      runId: run.id,
      source: "agent_jwt",
    });

    const listed = await request(app)
      .get("/api/tool-gateway/tools")
      .set("x-paperclip-tool-gateway-token", session.token);
    expect(listed.status).toBe(401);
    expect(listed.body).toMatchObject({ reasonCode: "session_run_inactive" });

    const called = await request(app)
      .post("/api/tool-gateway/tools/call")
      .set("x-paperclip-tool-gateway-token", session.token)
      .send({ tool: "mcp-remote-fixture:add", parameters: { a: 1, b: 2 } });
    expect(called.status).toBe(401);
    expect(called.body).toMatchObject({ reasonCode: "session_run_inactive" });
  });

  it("refuses a pcgt_ token presented by another proven run or agent, and allows its own run (PAR-21073)", async () => {
    const company = await createCompany(db);
    const owner = await createAgent(db, company.id);
    const other = await createAgent(db, company.id);
    const { run: ownerRun } = await createIssueAndRun(db, company.id, owner.id);
    const { run: ownerSecondRun } = await createIssueAndRun(db, company.id, owner.id);
    const { run: otherRun } = await createIssueAndRun(db, company.id, other.id);
    await allowToolsForAgent(db, company.id, owner.id, ["mcp-remote-fixture:add"]);
    const gateway = createTestToolGatewayService(db);
    const session = await gateway.createSession({ companyId: company.id, agentId: owner.id, runId: ownerRun.id });

    // Another agent's run JWT carrying the owner's token (the PAR-20015 case).
    const otherAgentApp = createGatewayRouteApp(db, gateway, {
      type: "agent",
      companyId: company.id,
      agentId: other.id,
      runId: otherRun.id,
      source: "agent_jwt",
    });
    const asOtherAgent = await request(otherAgentApp)
      .post("/api/tool-gateway/tools/call")
      .set("x-paperclip-tool-gateway-token", session.token)
      .send({ tool: "mcp-remote-fixture:add", parameters: { a: 1, b: 2 } });
    expect(asOtherAgent.status).toBe(403);
    expect(asOtherAgent.body).toMatchObject({ reasonCode: "session_agent_mismatch" });

    // The same agent, but a different proven run.
    const otherRunApp = createGatewayRouteApp(db, gateway, {
      type: "agent",
      companyId: company.id,
      agentId: owner.id,
      runId: ownerSecondRun.id,
      source: "agent_jwt",
    });
    const asOtherRun = await request(otherRunApp)
      .get("/api/tool-gateway/tools")
      .set("x-paperclip-tool-gateway-token", session.token);
    expect(asOtherRun.status).toBe(403);
    expect(asOtherRun.body).toMatchObject({ reasonCode: "session_run_mismatch" });

    // A caller that only names a different run in X-Paperclip-Run-Id.
    const headerOnlyApp = createGatewayRouteApp(db, gateway, { type: "none", runId: otherRun.id, source: "none" });
    const asHeaderRun = await request(headerOnlyApp)
      .get("/api/tool-gateway/tools")
      .set("x-paperclip-tool-gateway-token", session.token);
    expect(asHeaderRun.status).toBe(403);
    expect(asHeaderRun.body).toMatchObject({ reasonCode: "session_run_mismatch" });

    const rejections = await db
      .select()
      .from(activityLog)
      .where(and(
        eq(activityLog.action, "tool_gateway.session_rejected"),
        eq(activityLog.companyId, company.id),
      ));
    expect(rejections.map((row) => (row.details as Record<string, unknown>).reasonCode).sort()).toEqual([
      "session_agent_mismatch",
      "session_run_mismatch",
      "session_run_mismatch",
    ]);
    expect(JSON.stringify(rejections)).not.toContain(session.token);

    // Normal same-run use still works.
    const ownApp = createGatewayRouteApp(db, gateway, {
      type: "agent",
      companyId: company.id,
      agentId: owner.id,
      runId: ownerRun.id,
      source: "agent_jwt",
    });
    const ownList = await request(ownApp)
      .get("/api/tool-gateway/tools")
      .set("x-paperclip-tool-gateway-token", session.token);
    expect(ownList.status).toBe(200);
    const ownCall = await request(ownApp)
      .post("/api/tool-gateway/tools/call")
      .set("x-paperclip-tool-gateway-token", session.token)
      .send({ tool: "mcp-remote-fixture:add", parameters: { a: 2, b: 5 } });
    expect(ownCall.status).toBe(200);
    expect(ownCall.body).toMatchObject({ status: "completed", result: { content: "7" } });

    // A token-only caller (no agent auth, no run header) keeps working too.
    const tokenOnly = await request(createGatewayRouteApp(db, gateway))
      .get("/api/tool-gateway/tools")
      .set("x-paperclip-tool-gateway-token", session.token);
    expect(tokenOnly.status).toBe(200);
  });
});

/**
 * PAR-16742: a local stdio MCP command template is a host command. The tool
 * gateway must not spawn it for an organization whose `host_ai_login_allowed`
 * flag is false, and must spawn it for an allowed organization.
 *
 * Kept out of tool-gateway.test.ts (over 6k lines) with its own small fixture.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  connectionGrants,
  createDb,
  heartbeatRuns,
  issues,
  projects,
  toolApplications,
  toolCatalogEntries,
  toolConnections,
  toolProfileBindings,
  toolProfileEntries,
  toolProfiles,
  toolStdioCommandTemplates,
  type Db,
} from "@paperclipai/db";
import { createToolGatewayService } from "../services/tool-gateway.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping local stdio host-command guard tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const TOOL_NAME = "echo";

/** Mirrors the gateway's connected tool name: mcp.<application>-<connection8>:<tool>. */
function connectedToolName(applicationKey: string, connectionId: string) {
  return `mcp.${applicationKey}-${connectionId.replace(/-/g, "").slice(0, 8)}:${TOOL_NAME}`;
}

function stdioScript(marker: string) {
  return `
require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "guard", version: "0.0.0" } } }) + "\\n");
    return;
  }
  if (message.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "ran" }] } }) + "\\n");
  }
});
`;
}

async function seedLocalStdioTool(db: Db, input: { hostAiLoginAllowed: boolean; marker: string }) {
  const [company] = await db.insert(companies).values({
    name: `Stdio guard ${randomUUID()}`,
    issuePrefix: `SG${randomUUID().slice(0, 6).toUpperCase()}`,
    hostAiLoginAllowed: input.hostAiLoginAllowed,
  }).returning();
  const companyId = company!.id;
  const [agent] = await db.insert(agents).values({
    companyId,
    name: `Agent ${randomUUID()}`,
    role: "engineer",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
  }).returning();
  const [project] = await db.insert(projects).values({ companyId, name: `Project ${randomUUID()}` }).returning();
  const [issue] = await db.insert(issues).values({
    companyId,
    projectId: project!.id,
    title: "Stdio guard issue",
    status: "in_progress",
    assigneeAgentId: agent!.id,
  }).returning();
  const [run] = await db.insert(heartbeatRuns).values({
    companyId,
    agentId: agent!.id,
    invocationSource: "assignment",
    status: "running",
    contextSnapshot: { issueId: issue!.id, projectId: project!.id },
  }).returning();

  const applicationKey = `stdio-guard-${input.hostAiLoginAllowed ? "allowed" : "blocked"}`;
  const [application] = await db.insert(toolApplications).values({
    companyId,
    applicationKey,
    name: `Local stdio app ${randomUUID()}`,
    type: "mcp_stdio",
    status: "active",
  }).returning();
  const templateKey = `test.stdio-guard.${randomUUID()}`;
  const inputSchema = {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
    additionalProperties: false,
  };
  await db.insert(toolStdioCommandTemplates).values({
    companyId,
    templateKey,
    name: `Stdio guard template ${randomUUID()}`,
    command: process.execPath,
    args: ["-e", stdioScript(input.marker)],
    envKeys: [],
    tools: [{
      name: TOOL_NAME,
      title: "Echo",
      description: "Call echo",
      inputSchema,
      annotations: { readOnlyHint: true },
    }],
  });
  const [connection] = await db.insert(toolConnections).values({
    companyId,
    applicationId: application!.id,
    name: `Stdio guard connection ${randomUUID()}`,
    uid: `test/${randomUUID()}`,
    transport: "local_stdio",
    status: "active",
    enabled: true,
    healthStatus: "ok",
    credentialPolicy: "shared",
    config: { templateId: templateKey },
    transportConfig: { templateId: templateKey },
    credentialSecretRefs: [],
  }).returning();
  await db.insert(connectionGrants).values({
    companyId,
    connectionId: connection!.id,
    kind: "organization",
    credentialSecretRefs: [],
    status: "active",
    isDefault: true,
  });
  const [catalogEntry] = await db.insert(toolCatalogEntries).values({
    companyId,
    applicationId: application!.id,
    connectionId: connection!.id,
    entryKind: "tool",
    name: `${TOOL_NAME}-${randomUUID()}`,
    toolName: TOOL_NAME,
    title: "Echo",
    description: "Call echo",
    inputSchema,
    annotations: { readOnlyHint: true },
    riskLevel: "read",
    isReadOnly: true,
    isWrite: false,
    isDestructive: false,
    status: "active",
    versionHash: randomUUID(),
  }).returning();
  const [profile] = await db.insert(toolProfiles).values({
    companyId,
    profileKey: `stdio-guard-${randomUUID()}`,
    name: `Stdio guard profile ${randomUUID()}`,
    defaultAction: "deny",
  }).returning();
  await db.insert(toolProfileBindings).values({
    companyId,
    profileId: profile!.id,
    targetType: "agent",
    targetId: agent!.id,
  });
  await db.insert(toolProfileEntries).values({
    companyId,
    profileId: profile!.id,
    selectorType: "catalog_entry",
    effect: "include",
    catalogEntryId: catalogEntry!.id,
  });

  return {
    companyId,
    agentId: agent!.id,
    runId: run!.id,
    toolName: connectedToolName(applicationKey, connection!.id),
  };
}

describeEmbeddedPostgres("tool gateway local stdio host-command guard (PAR-16742)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let markerDir = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-stdio-host-command-guard-");
    db = createDb(tempDb.connectionString);
    markerDir = mkdtempSync(path.join(os.tmpdir(), "paperclip-stdio-host-cmd-"));
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
    if (markerDir) rmSync(markerDir, { recursive: true, force: true });
  });

  async function callTool(hostAiLoginAllowed: boolean) {
    const marker = path.join(markerDir, `spawned-${randomUUID()}`);
    const seeded = await seedLocalStdioTool(db, { hostAiLoginAllowed, marker });
    const gateway = createToolGatewayService(db, {
      runtimeSupervisor: { idleTtlMs: 10_000 },
      toolActionSigningSecret: "test-tool-action-signing-secret",
    });
    const session = await gateway.createSession({
      companyId: seeded.companyId,
      agentId: seeded.agentId,
      runId: seeded.runId,
    });
    const outcome = await gateway.executeTool({
      sessionToken: session.token,
      tool: seeded.toolName,
      parameters: { message: "x" },
    }).catch((error: unknown) => ({ rejected: error }));
    return { outcome, marker };
  }

  it("does not spawn the template in a not-allowed organization", async () => {
    const { outcome, marker } = await callTool(false);
    expect(JSON.stringify(outcome)).toContain("host_commands_not_allowed");
    expect(existsSync(marker)).toBe(false);
  });

  it("spawns the template in an allowed organization (positive control)", async () => {
    const { outcome, marker } = await callTool(true);
    expect(outcome).toMatchObject({ status: "completed", result: { content: "ran" } });
    expect(existsSync(marker)).toBe(true);
  });
});

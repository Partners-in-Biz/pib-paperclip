import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import express from "express";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { startVoiceTurnBridge } from "@paperclipai/hermes-paperclip-adapter/server";
import { toolGatewayRoutes } from "../routes/tool-gateway.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * Voice M4e (PAR-15339): the warm voice process's bridge forwards `x-paperclip-tool-gateway-token`, so plugin
 * tools work on a warm turn. Safe because the real gateway session check refuses a session whose run ended:
 * a token made in turn 1 is dead in turn 2 of the same process, a session made in turn 2 works.
 */

const externalTestDatabase = resolveExternalTestDatabaseUrl("PAPERCLIP_TOOL_GATEWAY_TEST_DATABASE_URL");
const support = externalTestDatabase ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("tool gateway session through the voice bridge", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (externalTestDatabase) { db = createDb(externalTestDatabase); return; }
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-tool-gateway-voice-");
    db = createDb(tempDb.connectionString);
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("a session token of an ended turn gets 401 through the bridge; the current turn's works", async () => {
    const [company] = await db.insert(companies).values({ name: `Voice ${randomUUID()}`, issuePrefix: `TV${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company!.id, name: `Agent ${randomUUID()}`, role: "engineer",
      adapterType: "hermes_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} }).returning();
    const run = async () => (await db.insert(heartbeatRuns).values({ companyId: company!.id, agentId: agent!.id,
      invocationSource: "on_demand", status: "running", contextSnapshot: {} }).returning())[0]!;
    const run1 = await run();
    const run2 = await run();
    const gateway = createToolGatewayService(db, { toolActionSigningSecret: "test-tool-action-signing-secret" });
    const app = express();
    app.use(express.json());
    app.use("/api", toolGatewayRoutes(db, gateway));
    const upstream = createServer(app);
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const bridge = await startVoiceTurnBridge({ upstreamUrl: `http://127.0.0.1:${(upstream.address() as { port: number }).port}` });
    const listTools = (token: string) => fetch(`${bridge.url}/api/tool-gateway/tools`, {
      headers: { authorization: `Bearer ${bridge.token}`, "x-paperclip-tool-gateway-token": token },
    });
    try {
      // Turn 1: the agent made a session for its run; the bridge forwards the token header.
      const turn1 = bridge.bind({ runId: run1.id, runToken: "run-token-1" });
      const session1 = await gateway.createSession({ companyId: company!.id, agentId: agent!.id, runId: run1.id });
      expect((await listTools(session1.token)).status).toBe(200);
      bridge.unbind(turn1.generation);
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, run1.id));

      // Turn 2 in the same warm process: turn 1's token is refused, a session made in turn 2 works.
      bridge.bind({ runId: run2.id, runToken: "run-token-2" });
      const stale = await listTools(session1.token);
      expect(stale.status).toBe(401);
      expect(await stale.json()).toMatchObject({ reasonCode: "session_run_inactive" });
      const session2 = await gateway.createSession({ companyId: company!.id, agentId: agent!.id, runId: run2.id });
      expect((await listTools(session2.token)).status).toBe(200);
    } finally {
      await bridge.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

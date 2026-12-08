import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues, runAccessTasks } from "@paperclipai/db";

/** The relay spawns the operator's `claude` CLI; a fake one exits at once with no output. */
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (command: string, ...rest: unknown[]) => {
      if (command !== "claude") return (actual.spawn as (...args: unknown[]) => unknown)(command, ...rest);
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null as number | null, killed: false,
        kill() { this.killed = true; return true; },
      });
      setTimeout(() => { proc.exitCode = 0; proc.stdout.end(); proc.stderr.end(); proc.emit("close", 0); }, 10);
      return proc;
    },
  };
});

const { createLocalAgentJwt } = await import("../agent-auth-jwt.js");
const { actorMiddleware } = await import("../middleware/auth.js");
const { errorHandler } = await import("../middleware/error-handler.js");
const { boardChatRoutes } = await import("../routes/board-chat.js");
const { listTaskPeople } = await import("../services/issue-access-people.js");
const { instanceSettingsService } = await import("../services/instance-settings.js");
const { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } = await import("./helpers/embedded-postgres.js");

/**
 * PAR-17491 (plan PAR-16697 rev 4, "Target design" 2): an agent that posts to
 * the board chat writes a comment on the Board Operations task. A run token
 * links the run to that task; a long-lived key leaves an unproven row.
 */

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("board chat: an agent's message is an agent write (PAR-17491)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let companyId = "";
  let agentId = "";
  let agentKey = "";

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "board-chat-agent-write");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-board-chat-agent-write-");
    db = createDb(tempDb.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableConferenceRoomChat: true });
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "local_trusted" }));
    app.use("/api", boardChatRoutes(db, { deploymentMode: "local_trusted" }));
    app.use(errorHandler);
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Board chat", issuePrefix: `B${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    const [agent] = await db.insert(agents).values({
      companyId, name: "Worker", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false } }, permissions: {},
    }).returning();
    agentId = agent!.id;
    const owner = `owner-${randomUUID()}`, now = new Date();
    await db.insert(authUsers).values({ id: owner, name: owner, email: `${owner}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, status: "active", membershipRole: "owner" });
    const token = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId, agentId, responsibleUserId: owner, name: "key",
      keyHash: createHash("sha256").update(token).digest("hex") });
    agentKey = `Bearer ${token}`;
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  }, 60_000);

  async function post(by: "run" | "key") {
    const [task] = await db.insert(issues).values({ companyId, title: "Board Operations", status: "todo" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "on_demand", status: "running", startedAt: new Date() })
      .returning();
    const res = await request(app).post("/api/board/chat/stream")
      .set(by === "run" ? { authorization: `Bearer ${createLocalAgentJwt(agentId, companyId, "codex_local", run!.id)}` }
        : { authorization: agentKey, "x-paperclip-run-id": run!.id })
      .send({ companyId, taskId: task!.id, message: "From the agent" });
    expect(res.status, res.text).toBe(200);
    const [comment] = await db.select().from(issueComments).where(eq(issueComments.issueId, task!.id));
    expect(comment).toMatchObject({ authorAgentId: agentId, body: "From the agent" });
    const linked = (await db.select().from(runAccessTasks).where(eq(runAccessTasks.runId, run!.id))).map((row) => row.issueId);
    const kinds = (await listTaskPeople(db, { companyId, issueId: task!.id })).map((row) => row.kind);
    return { taskId: task!.id, linked, kinds };
  }

  it("a run token links the run to the Board Operations task", async () => {
    const { taskId, linked, kinds } = await post("run");
    expect(linked).toEqual([taskId]);
    expect(kinds).not.toContain("unproven_write");
  });

  it("a key naming the run leaves an unproven row and no link", async () => {
    const { linked, kinds } = await post("key");
    expect(kinds).toContain("unproven_write");
    expect(linked).toEqual([]);
  });
});

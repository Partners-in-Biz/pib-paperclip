import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  planningCanvases,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import { runningProcesses } from "../adapters/index.ts";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { planningCanvasFlowRoutes } from "../routes/planning-canvas-flows.js";
import { planningCanvasRoutes } from "../routes/planning-canvases.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { planningCanvasOpsService } from "../services/planning-canvas-ops.js";
import { PLANNING_CANVAS_FLOWS_ENV } from "../services/planning-canvas-switches.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-20550 (E 6, the PAR-14378 pattern): the run a flow Run wakes works for
 * the runner, read as the run's acting person through the real
 * `actorMiddleware` with the run's own JWT. The runner cannot open project
 * board X and the agent can; during the runner's flow run the agent's call to
 * X is refused and the same call to the flow's board succeeds.
 */

type Seen = { person: string | null; flowBoard: number; boardX: number };
const seen = vi.hoisted(() => ({
  app: null as null | express.Express,
  runs: new Map<string, Seen>(),
  paths: { companyId: "", flowBoardId: "", boardXId: "" },
}));

const mockAdapterExecute = vi.hoisted(() => vi.fn(async (ctx: { runId: string; authToken?: string; context?: Record<string, unknown> }) => {
  const auth = { authorization: `Bearer ${ctx.authToken}` };
  const issueId = typeof ctx.context?.issueId === "string" ? ctx.context.issueId : null;
  const { companyId, flowBoardId, boardXId } = seen.paths;
  const probe = await request(seen.app!).get("/api/probe").set(auth);
  const flowBoard = await request(seen.app!).get(`/api/companies/${companyId}/planning-canvases/${flowBoardId}`).set(auth);
  const boardX = await request(seen.app!).get(`/api/companies/${companyId}/planning-canvases/${boardXId}`).set(auth);
  seen.runs.set(ctx.runId, { person: probe.status === 200 ? probe.body.onBehalfOfUserId : `status ${probe.status}`, flowBoard: flowBoard.status, boardX: boardX.status });
  if (issueId) {
    await request(seen.app!).patch(`/api/issues/${issueId}`).set({ ...auth, "x-paperclip-run-id": ctx.runId })
      .send({ status: "done", comment: "Flow done." });
  }
  return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Flow wake test run.", provider: "test", model: "test-model" };
}));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: true, execute: mockAdapterExecute })) };
});

const support = await getEmbeddedPostgresTestSupport();

describe("planning canvas flow wake database support", () => {
  it("embedded Postgres runs here", () => {
    expect(support.supported, JSON.stringify(support)).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("flow runs work for the runner (PAR-20550)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const OWNER = `owner-${randomUUID()}`;
  const RUNNER = `runner-${randomUUID()}`;
  const DEFAULT = `default-${randomUUID()}`;
  let companyId = "";
  let flowBoardId = "";

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "planning-canvas-flows-wakes");
    vi.stubEnv(PLANNING_CANVAS_FLOWS_ENV, "on");
    seen.runs.clear();
    mockAdapterExecute.mockClear();
  });

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-planning-canvas-flows-wakes-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async (req) => {
        const userId = req.header("x-test-session");
        return userId ? ({ session: { id: `s-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never) : null;
      },
    }));
    const api = express.Router();
    api.use(memberRestrictionRouteGuard(db));
    api.get("/probe", (req, res) => {
      res.json({ type: req.actor.type, onBehalfOfUserId: req.actor.type === "agent" ? req.actor.onBehalfOfUserId ?? null : null });
    });
    api.use(planningCanvasRoutes(db));
    api.use(planningCanvasFlowRoutes(db, { heartbeat }));
    api.use(issueRoutes(db, {} as never));
    app.use("/api", api);
    app.use(errorHandler);
    seen.app = app;

    companyId = randomUUID();
    // The company default person is someone else, so a fallback would fail the test.
    await db.insert(companies).values({ id: companyId, name: "Canvas flow wakes",
      issuePrefix: `V${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, defaultResponsibleUserId: DEFAULT });
    const now = new Date();
    const people = [OWNER, RUNNER, DEFAULT];
    await db.insert(authUsers).values(people.map((id) => ({ id, name: id, email: `${id}@example.test`, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values(people.map((principalId) => ({
      companyId, principalType: "user" as const, principalId, status: "active", membershipRole: principalId === DEFAULT ? "owner" : "operator" })));
    await db.insert(principalPermissionGrants).values([OWNER, RUNNER].map((principalId) => ({
      companyId, principalType: "user" as const, principalId, permissionKey: "tasks:assign" })));
    const [agent] = await db.insert(agents).values([
      { companyId, name: "Runner agent", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {},
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} },
    ]).returning();
    // Board X: a project board in a private project the agent can read and the runner cannot.
    const [px] = await db.insert(projects).values({ companyId, name: "Private X", visibility: "private", privacyOwnerUserId: OWNER }).returning();
    await db.insert(projectAccessMembers).values([
      { companyId, projectId: px!.id, subjectType: "user", subjectId: OWNER },
      { companyId, projectId: px!.id, subjectType: "agent", subjectId: agent!.id },
    ]);
    const [boardX] = await db.insert(planningCanvases)
      .values({ companyId, userId: OWNER, title: "Board X", scope: "project", projectId: px!.id, memberAccess: "edit" }).returning();
    const [flowBoard] = await db.insert(planningCanvases)
      .values({ companyId, userId: OWNER, title: "Flow board", scope: "company", memberAccess: "edit" }).returning();
    flowBoardId = flowBoard!.id;
    seen.paths = { companyId, flowBoardId, boardXId: boardX!.id };
    await planningCanvasOpsService(db).applyOps({ companyId, boardId: flowBoardId, actor: { type: "user", id: OWNER },
      batch: { ops: [{ op: "add", item: { itemType: "node", key: "f1", kind: "flow", x: 0, y: 0, width: 240, height: 200, zIndex: 1, color: "blue", title: "Flow", content: "",
        data: { agentId: agent!.id, steps: [`Read board ${boardX!.id} and copy it here`] } } }] } } as never);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    runningProcesses.clear();
    if (heartbeat) await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  }, 60_000);

  describe.each(["off", "enforce"] as const)("rule H %s", (mode) => {
    it("one run for the Run; it works for the runner: refused on board X, allowed on the flow's board", async () => {
      await db.update(companies).set({ memberRestrictionMode: mode }).where(eq(companies.id, companyId));
      const started = new Date();
      const res = await request(seen.app!).post(`/api/companies/${companyId}/planning-canvases/${flowBoardId}/flows/f1/run`)
        .set({ "x-test-session": RUNNER, origin: "http://localhost" })
        .send({ baseVersion: 1, clientRequestId: randomUUID() });
      expect(res.status, res.text).toBe(201);
      // The runner himself cannot open board X.
      expect((await request(seen.app!).get(`/api/companies/${companyId}/planning-canvases/${seen.paths.boardXId}`)
        .set({ "x-test-session": RUNNER, origin: "http://localhost" })).status).toBe(404);
      await drainHeartbeatRunsToQuiescence(db, heartbeat);
      const runs = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId)))
        .filter((r) => r.createdAt >= started && (r.contextSnapshot as { issueId?: string } | null)?.issueId === res.body.runIssueId);
      const executed = runs.filter((r) => seen.runs.has(r.id));
      expect(executed.length).toBeGreaterThan(0);
      for (const r of executed) expect(seen.runs.get(r.id)).toEqual({ person: RUNNER, flowBoard: 200, boardX: 404 });
    });
  });
});

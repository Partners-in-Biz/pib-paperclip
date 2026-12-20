import { createHash, randomUUID } from "node:crypto";
import express, { Router, type RequestHandler } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import {
  agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, planningCanvases, plugins, projects,
} from "@paperclipai/db";
import { CANVAS_BOARD_ACTION_PERSON_ONLY_CODE, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { pluginRoutes } from "../routes/plugins.js";
import { PLANNING_CANVAS_NOT_FOUND } from "../routes/planning-canvases.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-21341 (plan PAR-14257 D 8a, Q-9, rule PAR-14395): the core guard on board-bound plugin actions, through the
 * real `/api/plugins/:id/actions/:key` and `/bridge/action` routes with the real auth middleware. The stand-in worker
 * records what the worker would receive. Studio's `board-brand-palette` is declared the same way (its manifest test),
 * and Studio's own tests prove the worker reads only `actorContext.canvasBoard`.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("plugin canvas board action guard database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

const JWT_SECRET = "plugin-canvas-board-action-guard";
const KEY = "board-brand-palette";

function manifest(key: string): PaperclipPluginManifestV1 {
  return {
    id: key, apiVersion: 1, version: "1.0.0", displayName: "Studio", description: "fixture", author: "Paperclip",
    categories: ["ui"], capabilities: ["ui.sidebar.register", "canvas.theme.write"], entrypoints: { worker: "dist/worker.js", ui: "dist/ui" },
    ui: { slots: [{ type: "canvasPanel", id: "studio-brand-palette", displayName: "Brand colours", exportName: "StudioBrandPalette", boardActions: [KEY] }] },
  } as PaperclipPluginManifestV1;
}

type RouteName = "bridge/action" | "actions/:key";
const ROUTES: RouteName[] = ["actions/:key", "bridge/action"];

(support.supported ? describe : describe.skip)("core guard on board-bound plugin actions (PAR-21341)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  const O = `owner-${randomUUID()}`;
  const M = `member-${randomUUID()}`;
  const R = `restricted-${randomUUID()}`;
  const PLUGIN = `partnersinbiz.studio-${randomUUID().slice(0, 8)}`;
  const id: Record<string, string> = {};
  let sessionUser: string | null = null;

  const workerManager = { isRunning: vi.fn(() => true), call: vi.fn(async () => ({ fromWorker: true })) };
  let app: express.Express;

  const call = (route: RouteName, params: unknown, headers: Record<string, string> = {}, key = KEY, companyId = id.Y) => {
    const req = route === "bridge/action"
      ? request(app).post(`/api/plugins/${id.plugin}/bridge/action`).send({ key, companyId, params })
      : request(app).post(`/api/plugins/${id.plugin}/actions/${key}`).send({ companyId, params });
    for (const [name, value] of Object.entries(headers)) req.set(name, value);
    return req;
  };
  const scope = (boardId: string, extra: Record<string, unknown> = {}) => ({ boardScope: { projectId: id.projectQ, boardId }, ...extra });
  const bearer = (value: string) => ({ authorization: ["Bearer", value].join(" ") });
  const lastInput = () => (workerManager.call.mock.calls.at(-1) as unknown as [string, string, { params: Record<string, unknown>; actorContext: Record<string, unknown> }])[2];

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", JWT_SECRET);
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-canvas-board-action-guard-");
    db = createDb(tempDb.connectionString);
    const [y, z] = await db.insert(companies).values([
      { name: "Y", issuePrefix: `Y${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
      { name: "Z", issuePrefix: `Z${randomUUID().slice(0, 6).toUpperCase()}` },
    ]).returning();
    id.Y = y!.id;
    id.Z = z!.id;
    const now = new Date();
    await db.insert(authUsers).values([O, M, R].map((user) => ({ id: user, name: user, email: `${user}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId: id.Y, principalType: "user", principalId: O, membershipRole: "owner", status: "active" },
      { companyId: id.Y, principalType: "user", principalId: M, membershipRole: "operator", status: "active" },
      { companyId: id.Y, principalType: "user", principalId: R, membershipRole: "operator", status: "active", restricted: true, restrictedPluginKeys: [PLUGIN] },
      { companyId: id.Z, principalType: "user", principalId: O, membershipRole: "owner", status: "active" },
    ]);
    const [agent] = await db.insert(agents).values({ companyId: id.Y, name: "Ren", status: "active" }).returning();
    id.agent = agent!.id;
    // P: an open project. Q: the owner's private project, which the member cannot read.
    const [p, q, zp] = await db.insert(projects).values([
      { companyId: id.Y, name: "Open", privacyOwnerUserId: O },
      { companyId: id.Y, name: "Private", privacyOwnerUserId: O, visibility: "private" },
      { companyId: id.Z, name: "Other company", privacyOwnerUserId: O },
    ]).returning();
    id.projectP = p!.id;
    id.projectQ = q!.id;
    const board = async (values: Partial<typeof planningCanvases.$inferInsert>) =>
      (await db.insert(planningCanvases).values({ companyId: id.Y!, userId: O, title: "Board", scope: "company", memberAccess: "edit", ...values }).returning())[0]!.id;
    id.boardP = await board({ scope: "project", projectId: id.projectP });
    id.boardQ = await board({ scope: "project", projectId: id.projectQ });
    id.boardCompany = await board({ scope: "company" });
    id.boardView = await board({ scope: "company", memberAccess: "view" });
    id.boardPersonal = await board({ scope: "personal" });
    id.boardZ = await board({ companyId: id.Z, scope: "project", projectId: zp!.id });
    const [plugin] = await db.insert(plugins).values({ pluginKey: PLUGIN, packageName: PLUGIN, version: "1.0.0", manifestJson: manifest(PLUGIN), status: "ready" }).returning();
    id.plugin = plugin!.id;
    const keyValue = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId: id.Y, agentId: id.agent, responsibleUserId: O, name: "test", keyHash: createHash("sha256").update(keyValue).digest("hex") });
    id.agentKey = keyValue;
    const [run] = await db.insert(heartbeatRuns).values({ companyId: id.Y, agentId: id.agent, status: "running", invocationSource: "on_demand", responsibleUserId: O }).returning();
    id.run = run!.id;

    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async () => sessionUser
        ? { session: { id: `session-${sessionUser}`, userId: sessionUser }, user: { id: sessionUser, name: sessionUser, email: null } } as never
        : null,
    }));
    const api = Router();
    api.use(memberRestrictionRouteGuard(db) as RequestHandler);
    api.use(pluginRoutes(db, {} as never, { scheduler: {}, jobStore: {} } as never, { workerManager } as never, undefined, { workerManager } as never));
    app.use("/api", api);
    app.use(errorHandler);
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    workerManager.call.mockClear();
    sessionUser = null;
  });

  for (const route of ROUTES) {
    describe(route, () => {
      it("a session user reaches the worker with core's board; the browser's boardScope never does", async () => {
        sessionUser = O;
        // The browser names another project and a client: neither reaches the worker as a board.
        const res = await call(route, scope(id.boardP!, { client: "company:other" }));
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const input = lastInput();
        expect(input.actorContext).toMatchObject({ type: "user", userId: O, canvasBoard: { id: id.boardP, scope: "project", projectId: id.projectP, access: "admin" } });
        expect(input.params).not.toHaveProperty("boardScope");
      });

      it("each project board answers its own project; company and personal boards have no project", async () => {
        sessionUser = O;
        await call(route, scope(id.boardQ!)).expect(200);
        expect(lastInput().actorContext.canvasBoard).toMatchObject({ scope: "project", projectId: id.projectQ });
        await call(route, scope(id.boardCompany!)).expect(200);
        expect(lastInput().actorContext.canvasBoard).toMatchObject({ scope: "company", projectId: null });
        await call(route, scope(id.boardPersonal!)).expect(200);
        expect(lastInput().actorContext.canvasBoard).toMatchObject({ scope: "personal", projectId: null });
      });

      it("an unknown board, an unreadable board and another company's board give one byte-identical 404", async () => {
        sessionUser = M;
        const answers = [];
        for (const boardId of [randomUUID(), "not-a-uuid", id.boardQ!, id.boardPersonal!, id.boardZ!]) {
          const res = await call(route, scope(boardId));
          answers.push({ status: res.status, body: res.text });
        }
        expect(answers[0]!.status).toBe(404);
        // The same text as the board routes' unknown-id answer.
        expect(JSON.parse(answers[0]!.body).error).toBe(PLANNING_CANVAS_NOT_FOUND);
        for (const answer of answers) expect(answer).toEqual(answers[0]);
        // The owner may read the other company's board, but not through company Y.
        sessionUser = O;
        const cross = await call(route, scope(id.boardZ!));
        expect({ status: cross.status, body: cross.text }).toEqual(answers[0]);
        expect(workerManager.call).not.toHaveBeenCalled();
      });

      it("a board the caller can only view is refused (403), worker not called", async () => {
        sessionUser = M;
        const res = await call(route, scope(id.boardView!));
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ details: { code: "PLANNING_CANVAS_ACCESS_TOO_LOW" } });
        expect(workerManager.call).not.toHaveBeenCalled();
      });

      it("an agent key, a run token and a restricted member are refused before the board is read", async () => {
        const refusals = [
          await call(route, scope(id.boardP!), bearer(id.agentKey!)),
          await call(route, scope(id.boardP!), { ...bearer(createLocalAgentJwt(id.agent!, id.Y!, "process", id.run!, O)!), "x-paperclip-run-id": id.run! }),
          await (async () => { sessionUser = R; return call(route, scope(id.boardP!)); })(),
        ];
        for (const res of refusals) {
          expect(res.status, JSON.stringify(res.body)).toBe(403);
          expect(res.body).toMatchObject({ details: { code: CANVAS_BOARD_ACTION_PERSON_ONLY_CODE } });
        }
        // Same refusal for an unknown board: an agent learns nothing about which boards exist.
        sessionUser = null;
        const unknown = await call(route, scope(randomUUID()), bearer(id.agentKey!));
        expect(unknown.status).toBe(403);
        expect(workerManager.call).not.toHaveBeenCalled();
      });

      it("a key that is not a board action passes unchanged", async () => {
        sessionUser = O;
        await call(route, scope(id.boardP!), {}, "board-library").expect(200);
        const input = lastInput();
        expect(input.params).toMatchObject({ boardScope: { projectId: id.projectQ, boardId: id.boardP } });
        expect(input.actorContext).not.toHaveProperty("canvasBoard");
      });
    });
  }

  it("the restricted member's refusal holds even with the plugin on his list (row check)", async () => {
    const [row] = await db.select({ keys: companyMemberships.restrictedPluginKeys }).from(companyMemberships)
      .where(and(eq(companyMemberships.companyId, id.Y!), eq(companyMemberships.principalId, R)));
    expect(row!.keys).toContain(PLUGIN);
  });
});

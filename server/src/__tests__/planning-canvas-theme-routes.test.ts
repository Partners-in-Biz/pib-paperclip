import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  planningCanvasCompanyPalettes,
  planningCanvases,
  plugins,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { planningCanvasRoutes } from "../routes/planning-canvases.js";
import { planningCanvasThemeRoutes } from "../routes/planning-canvas-theme.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { subscribeAllPlanningCanvasEvents, type PlanningCanvasEvent } from "../services/planning-canvas-events.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-21340 (Planning Canvas wave 4 / 8a core): board theme and company palette through the real routes.
 * Routes (member-restriction table rows, `open`):
 *   /api/companies/:companyId/planning-canvases/:boardId/theme
 *   /api/companies/:companyId/planning-canvas-palette
 */

const support = await getEmbeddedPostgresTestSupport();
const JWT_SECRET = "planning-canvas-theme-routes";

(support.supported ? describe : describe.skip)("planning canvas theme and palette (PAR-21340)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let Y = "";
  let agentA = "";
  const OWNER = `owner-${randomUUID()}`;
  const ADMIN = `admin-${randomUUID()}`;
  const EDITOR = `editor-${randomUUID()}`;
  const COMMENTER = `commenter-${randomUUID()}`;
  const RESTRICTED_ADMIN = `restricted-admin-${randomUUID()}`;
  const as = (userId: string) => ({ "x-test-session": userId, origin: "http://localhost" });
  const themeUrl = (boardId: string) => `/api/companies/${Y}/planning-canvases/${boardId}/theme`;
  const paletteUrl = () => `/api/companies/${Y}/planning-canvas-palette`;
  const good = { colors: { blue: "#3B82F6", rose: "#e11d48" }, fonts: { heading: "poppins" } };

  async function makeBoard(memberAccess: "view" | "comment" | "edit" = "edit", values: Partial<typeof planningCanvases.$inferInsert> = {}) {
    const [row] = await db.insert(planningCanvases).values({ companyId: Y, userId: OWNER, title: "Board", scope: "company", memberAccess, ...values }).returning();
    return row!;
  }
  async function storedTheme(boardId: string) {
    const [row] = await db.select({ theme: planningCanvases.theme }).from(planningCanvases).where(eq(planningCanvases.id, boardId));
    return row!.theme;
  }
  async function activity(action: string, entityId: string) {
    return db.select().from(activityLog).where(and(eq(activityLog.companyId, Y), eq(activityLog.action, action), eq(activityLog.entityId, entityId)));
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-planning-canvas-theme-");
    db = createDb(tempDb.connectionString);
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async (req) => {
        const userId = req.header("x-test-session");
        return userId ? ({ session: { id: `session-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never) : null;
      },
    }));
    const api = express.Router();
    api.use(memberRestrictionRouteGuard(db));
    api.use(planningCanvasRoutes(db));
    api.use(planningCanvasThemeRoutes(db));
    app.use("/api", api);
    app.use(errorHandler);

    const [y] = await db.insert(companies).values([{ name: "Y", issuePrefix: `T${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }]).returning();
    Y = y!.id;
    const now = new Date();
    const people = [OWNER, ADMIN, EDITOR, COMMENTER, RESTRICTED_ADMIN];
    await db.insert(authUsers).values(people.map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    const [a] = await db.insert(agents).values({ companyId: Y, name: "Agent A", role: "engineer", adapterType: "process", status: "idle" }).returning();
    agentA = a!.id;
    await db.insert(companyMemberships).values([
      { companyId: Y, principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner" },
      { companyId: Y, principalType: "user", principalId: ADMIN, status: "active", membershipRole: "admin" },
      { companyId: Y, principalType: "user", principalId: EDITOR, status: "active", membershipRole: "operator" },
      { companyId: Y, principalType: "user", principalId: COMMENTER, status: "active", membershipRole: "operator" },
      { companyId: Y, principalType: "user", principalId: RESTRICTED_ADMIN, status: "active", membershipRole: "admin", restricted: true },
    ]);
  }, 120_000);

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", JWT_SECRET);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.delete(planningCanvasCompanyPalettes).where(eq(planningCanvasCompanyPalettes.companyId, Y));
  });
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  describe("PUT board theme", () => {
    it("an editor sets it: hex lower-cased, stored, read back with the effective palette, activity logged with source", async () => {
      const board = await makeBoard("edit");
      const res = await request(app).put(themeUrl(board.id)).set(as(EDITOR)).send(good);
      expect(res.status, res.text).toBe(200);
      const expected = { colors: { blue: "#3b82f6", rose: "#e11d48" }, fonts: { heading: "poppins" } };
      expect(await storedTheme(board.id)).toEqual(expected);
      const read = await request(app).get(`/api/companies/${Y}/planning-canvases/${board.id}`).set(as(EDITOR));
      expect(read.body).toMatchObject({ theme: expected, palette: expected });
      const [row] = await activity("planning_canvas.theme_changed", board.id);
      expect(row!.details).toMatchObject({ source: "settings", cleared: false });
      expect(row!.actorId).toBe(EDITOR);
    });

    it("publishes theme.changed with the new theme", async () => {
      const board = await makeBoard("edit");
      const seen: PlanningCanvasEvent[] = [];
      const stop = subscribeAllPlanningCanvasEvents((event) => seen.push(event));
      await request(app).put(themeUrl(board.id)).set(as(EDITOR)).send({ colors: { blue: "#112233" } });
      stop();
      expect(seen).toEqual([expect.objectContaining({ type: "theme.changed", boardId: board.id, theme: { colors: { blue: "#112233" } } })]);
    });

    it("comment level and view level are refused (403), the theme stays", async () => {
      const board = await makeBoard("comment");
      expect((await request(app).put(themeUrl(board.id)).set(as(COMMENTER)).send(good)).status).toBe(403);
      expect((await request(app).delete(themeUrl(board.id)).set(as(COMMENTER))).status).toBe(403);
      const viewBoard = await makeBoard("view");
      expect((await request(app).put(themeUrl(viewBoard.id)).set(as(COMMENTER)).send(good)).status).toBe(403);
      expect(await storedTheme(board.id)).toBeNull();
      expect(await storedTheme(viewBoard.id)).toBeNull();
    });

    it("an agent without a grant on the owner's personal board gets the unknown-id answer, the theme stays", async () => {
      const board = await makeBoard("edit", { scope: "personal" });
      const [run] = await db.insert(heartbeatRuns).values({ companyId: Y, agentId: agentA, status: "running", invocationSource: "on_demand", triggerDetail: "manual" }).returning();
      const headers = { authorization: `Bearer ${createLocalAgentJwt(agentA, Y, "process", run!.id, OWNER)}` };
      const res = await request(app).put(themeUrl(board.id)).set(headers).send(good);
      expect(res.status, res.text).toBe(404);
      expect(await storedTheme(board.id)).toBeNull();
    });

    it.each([
      ["a CSS breakout", { colors: { blue: "red;}x{" } }],
      ["url()", { colors: { blue: "url(https://evil.test/x)" } }],
      ["a 3-digit hex", { colors: { blue: "#fff" } }],
      ["an unknown colour key", { colors: { teal: "#112233" } }],
      ["an unknown top-level key", { colors: {}, css: "body{}" }],
      ["a font off the list", { fonts: { heading: "comic-sans" } }],
      ["an oversized body", { colors: { blue: "#112233" }, fonts: { heading: "inter" }, pad: "x".repeat(3000) }],
      ["an array", [1, 2]],
    ])("%s is a 400 and nothing is stored", async (_label, body) => {
      const board = await makeBoard("edit");
      const res = await request(app).put(themeUrl(board.id)).set(as(EDITOR)).send(body as never);
      expect(res.status, res.text).toBe(400);
      expect(await storedTheme(board.id)).toBeNull();
      expect(await activity("planning_canvas.theme_changed", board.id)).toHaveLength(0);
    });

    it("a plugin source is accepted only for a ready plugin that declares canvas.theme.write", async () => {
      const board = await makeBoard("edit");
      const manifest = (capabilities: string[]) => ({ id: "x", apiVersion: 1, version: "1.0.0", displayName: "X", description: "x", author: "x", categories: ["ui"], capabilities, entrypoints: { worker: "w.js", ui: "ui" } }) as never;
      const key = `theme-plugin-${randomUUID().slice(0, 8)}`;
      const other = `plain-plugin-${randomUUID().slice(0, 8)}`;
      await db.insert(plugins).values([
        { pluginKey: key, packageName: key, version: "1.0.0", manifestJson: manifest(["ui.sidebar.register", "canvas.theme.write"]), status: "ready" },
        { pluginKey: other, packageName: other, version: "1.0.0", manifestJson: manifest(["ui.sidebar.register"]), status: "ready" },
      ]);
      const send = (source: string) => request(app).put(themeUrl(board.id)).set(as(EDITOR)).set("x-canvas-theme-source", source).send({ colors: { blue: "#112233" } });
      expect((await send(`plugin:${other}`)).status).toBe(403);
      expect((await send("plugin:missing")).status).toBe(403);
      expect((await send("bogus")).status).toBe(400);
      expect(await storedTheme(board.id)).toBeNull();
      const ok = await send(`plugin:${key}`);
      expect(ok.status, ok.text).toBe(200);
      const [row] = await activity("planning_canvas.theme_changed", board.id);
      expect(row!.details).toMatchObject({ source: `plugin:${key}` });
    });
  });

  describe("reset", () => {
    it("DELETE clears the board theme, logs it, and the board falls back to the company palette", async () => {
      const board = await makeBoard("edit", { theme: { colors: { blue: "#112233" } } });
      await request(app).put(paletteUrl()).set(as(OWNER)).send({ colors: { amber: "#aabbcc" } });
      const res = await request(app).delete(themeUrl(board.id)).set(as(EDITOR));
      expect(res.status, res.text).toBe(200);
      expect(await storedTheme(board.id)).toBeNull();
      expect((await activity("planning_canvas.theme_changed", board.id))[0]!.details).toMatchObject({ cleared: true, source: "settings" });
      const read = await request(app).get(`/api/companies/${Y}/planning-canvases/${board.id}`).set(as(EDITOR));
      expect(read.body).toMatchObject({ theme: null, palette: { colors: { amber: "#aabbcc" } } });
    });

    it("an empty theme body also clears it", async () => {
      const board = await makeBoard("edit", { theme: { colors: { blue: "#112233" } } });
      expect((await request(app).put(themeUrl(board.id)).set(as(EDITOR)).send({})).status).toBe(200);
      expect(await storedTheme(board.id)).toBeNull();
    });
  });

  describe("board ops cannot write a theme", () => {
    it("an edit-level op batch carrying a theme field leaves the board theme unchanged", async () => {
      const board = await makeBoard("edit", { theme: { colors: { blue: "#112233" } } });
      const item = { itemType: "node", key: "n1", kind: "sticky", x: 0, y: 0, width: 100, height: 80, zIndex: 1, color: "yellow", title: "x", content: "" };
      const attempts = [
        { ops: [{ op: "add", item }], theme: { colors: { blue: "#ff0000" } } },
        { ops: [{ op: "add", item: { ...item, key: "n2", theme: { colors: { blue: "#ff0000" } } } }] },
        { ops: [{ op: "update", key: "n1", patch: { theme: { colors: { blue: "#ff0000" } } } }] },
      ];
      for (const body of attempts) {
        await request(app).post(`/api/companies/${Y}/planning-canvases/${board.id}/ops`).set(as(EDITOR)).send(body);
      }
      expect(await storedTheme(board.id)).toEqual({ colors: { blue: "#112233" } });
    });

    it("the legacy PATCH ignores a theme field", async () => {
      const board = await makeBoard("edit", { theme: { colors: { blue: "#112233" } } });
      await request(app).patch(`/api/companies/${Y}/planning-canvases/${board.id}`).set(as(OWNER)).send({ title: "Renamed", theme: { colors: { blue: "#ff0000" } } });
      expect(await storedTheme(board.id)).toEqual({ colors: { blue: "#112233" } });
    });
  });

  describe("company palette", () => {
    it("every member reads (none: null); owner and admin write; the activity row is logged", async () => {
      expect((await request(app).get(paletteUrl()).set(as(COMMENTER))).body).toEqual({ theme: null });
      const before = (await activity("planning_canvas.palette_changed", Y)).length;
      for (const who of [OWNER, ADMIN]) {
        const res = await request(app).put(paletteUrl()).set(as(who)).send({ colors: { violet: "#ABCDEF" } });
        expect(res.status, res.text).toBe(200);
        expect(res.body).toEqual({ theme: { colors: { violet: "#abcdef" } } });
      }
      expect((await request(app).get(paletteUrl()).set(as(COMMENTER))).body).toEqual({ theme: { colors: { violet: "#abcdef" } } });
      const rows = await activity("planning_canvas.palette_changed", Y);
      expect(rows).toHaveLength(before + 2);
      expect(rows.at(-1)!.details).toMatchObject({ cleared: false });
    });

    it("a member, a restricted admin and an agent are refused (403); the palette stays", async () => {
      const [run] = await db.insert(heartbeatRuns).values({ companyId: Y, agentId: agentA, status: "running", invocationSource: "on_demand", triggerDetail: "manual" }).returning();
      const agentHeaders = { authorization: `Bearer ${createLocalAgentJwt(agentA, Y, "process", run!.id, OWNER)}` };
      for (const headers of [as(EDITOR), as(RESTRICTED_ADMIN), agentHeaders]) {
        const res = await request(app).put(paletteUrl()).set(headers).send({ colors: { blue: "#112233" } });
        expect(res.status, res.text).toBe(403);
      }
      expect((await db.select().from(planningCanvasCompanyPalettes).where(eq(planningCanvasCompanyPalettes.companyId, Y)))).toHaveLength(0);
    });

    it("validates like the board route: breakout, unknown key and oversize are 400", async () => {
      for (const body of [{ colors: { blue: "red;}x{" } }, { colors: { teal: "#112233" } }, { fonts: { body: "inter" }, pad: "x".repeat(3000) }]) {
        expect((await request(app).put(paletteUrl()).set(as(OWNER)).send(body)).status).toBe(400);
      }
    });

    it("an empty body resets the palette", async () => {
      await request(app).put(paletteUrl()).set(as(OWNER)).send({ colors: { blue: "#112233" } });
      expect((await request(app).put(paletteUrl()).set(as(OWNER)).send({})).body).toEqual({ theme: null });
    });
  });

  describe("agents read it", () => {
    it("the markdown read prints a Palette line from the board theme, else the company palette, else none", async () => {
      const plain = await makeBoard("edit");
      const md = (id: string) => request(app).get(`/api/companies/${Y}/planning-canvases/${id}?format=markdown`).set(as(EDITOR));
      expect((await md(plain.id)).text).not.toContain("Palette:");
      await request(app).put(paletteUrl()).set(as(OWNER)).send({ colors: { amber: "#aabbcc" } });
      expect((await md(plain.id)).text).toContain("Palette: amber = #aabbcc");
      await request(app).put(themeUrl(plain.id)).set(as(EDITOR)).send({ colors: { rose: "#e11d48", blue: "#3b82f6" } });
      const text = (await md(plain.id)).text;
      expect(text).toContain("Palette: blue = #3b82f6, rose = #e11d48");
      expect(text).not.toContain("amber");
    });
  });
});

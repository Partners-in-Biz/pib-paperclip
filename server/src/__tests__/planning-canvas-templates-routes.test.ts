import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  authUsers,
  companies,
  companyMemberships,
  createDb,
  planningCanvases,
  planningCanvasItems,
  planningCanvasTemplates,
  projects,
} from "@paperclipai/db";
import {
  PLANNING_CANVAS_TEMPLATE_PROJECT_BOARD_CODE,
  planningCanvasConnectorFieldsSchema,
  planningCanvasItemInputSchema,
  planningCanvasNodeFieldsSchema,
  planningCanvasStrokeFieldsSchema,
  type PlanningCanvasItemInput,
} from "@paperclipai/shared";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { planningCanvasRoutes } from "../routes/planning-canvases.js";
import { planningCanvasTemplateRoutes } from "../routes/planning-canvas-templates.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-19772 (Planning Canvas 7a templates) on embedded Postgres, through the
 * real `actorMiddleware` and member-restriction route guard, with the
 * templates router mounted above the canvas router as in `app.ts`. The
 * snapshot is asserted on the stored jsonb per kind (plan document
 * `quinn-fixes-7a-server`); a board made from it passes the item validator.
 */

const resolverFails = vi.hoisted(() => ({ on: false }));
vi.mock("../services/member-restriction/resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/member-restriction/resolver.js")>();
  const fail = () => Promise.reject(new actual.MemberRestrictionReadError("fixture: restriction unreadable"));
  return {
    ...actual,
    memberRestrictionFor: (...args: Parameters<typeof actual.memberRestrictionFor>) =>
      resolverFails.on ? fail() : actual.memberRestrictionFor(...args),
    memberRestrictionResolver: (db: Parameters<typeof actual.memberRestrictionResolver>[0]) =>
      (personId: string, companyId: string) => (resolverFails.on ? fail() : actual.memberRestrictionFor(db, personId, companyId)),
  };
});

const support = await getEmbeddedPostgresTestSupport();

afterEach(() => {
  resolverFails.on = false;
});

describe("planning canvas templates database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

const U = () => randomUUID();
const geo = (x: number, y: number, z: number) => ({ x, y, width: 200, height: 120, zIndex: z, color: "yellow" as const });

/** One board with every node kind, connectors (one dangling) and a stroke. */
function everyKindItems() {
  const ids = { issue: U(), agent: U(), project: U(), goal: U(), asset: U(), note: U(), link: U(), runAgent: U(), runIssue: U() };
  const nodes: Record<string, Record<string, unknown>> = {
    sticky: { kind: "sticky", ...geo(0, 0, 1), title: "Idea", content: "body", links: [{ type: "issue", issueId: ids.link }], noteId: ids.note },
    note: { kind: "note", ...geo(300, 0, 2), title: "Note", content: "text" },
    frame: { kind: "frame", ...geo(-50, -50, 0), width: 1200, height: 1100, title: "Frame", content: "", slideOrder: 0 },
    shape: { kind: "shape", ...geo(600, 0, 3), title: "Box", content: "", shape: "pill" },
    text: { kind: "text", ...geo(900, 0, 4), title: "Label", content: "" },
    issue: { kind: "issue", ...geo(0, 200, 5), title: "Fix login", content: "secret", ref: { id: ids.issue } },
    agent: { kind: "agent", ...geo(300, 200, 6), title: "", content: "", ref: { id: ids.agent } },
    project: { kind: "project", ...geo(600, 200, 7), title: "Client X", content: "", ref: { id: ids.project } },
    goal: { kind: "goal", ...geo(900, 200, 8), title: "Grow", content: "", ref: { id: ids.goal } },
    tableManual: {
      kind: "table", ...geo(0, 400, 9), title: "Sales", content: "",
      data: { columns: [{ id: "c1", name: "Month", type: "text" }, { id: "c2", name: "Value", type: "number" }], rows: [{ id: "r1", cells: { c1: "Jan", c2: 3 } }] },
    },
    tableConnector: {
      kind: "table", ...geo(300, 400, 10), title: "Leads", content: "",
      data: {
        columns: [{ id: "c1", name: "Name", type: "text" }],
        rows: [{ id: "r1", cells: { c1: "Client Name Pty" } }],
        source: { tool: "crm.list", params: { q: "x" }, fetchedAt: "2026-12-01T00:00:00Z", fetchedBy: "agent", agentId: ids.runAgent, issueId: ids.runIssue },
      },
    },
    kanban: {
      kind: "kanban", ...geo(600, 400, 11), title: "Board", content: "",
      data: { source: { kind: "issues", filter: { projectId: ids.project, assigneeAgentId: ids.agent, status: ["todo"] }, limit: 20 }, groupBy: "status", collapsed: [] },
    },
    timeline: {
      kind: "timeline", ...geo(900, 400, 12), title: "Plan", content: "",
      data: { source: { kind: "issues", filter: { goalId: ids.goal, parentId: ids.issue }, limit: 10 }, scale: "week" },
    },
    markdown: { kind: "markdown", ...geo(0, 600, 13), title: "Doc", content: "", data: { markdown: "# Hi" } },
    embed: { kind: "embed", ...geo(300, 600, 14), title: "Hero image", content: "", data: { plugin: "studio", type: "image", assetId: "asset-1", props: { generationId: "g1", inputKeys: "a,b" } } },
    weblink: {
      kind: "weblink", ...geo(600, 600, 15), title: "", content: "",
      data: { url: "https://example.com/a", preview: { title: "Example", description: "d", siteName: "ex", fetchedAt: "2026-12-01T00:00:00Z" } },
    },
    file: { kind: "file", ...geo(900, 600, 16), title: "", content: "", data: { assetId: ids.asset, name: "brief.pdf", mime: "application/pdf", size: 10 } },
    chart: { kind: "chart", ...geo(0, 800, 17), title: "", content: "", data: { type: "bar", tableKey: "tableManual", labelColumnId: "c1", valueColumnIds: ["c2"], title: "Sales chart" } },
    outside: { kind: "sticky", ...geo(5000, 5000, 18), title: "Far away", content: "" },
  };
  const connectors: Record<string, Record<string, unknown>> = {
    c_sticky_note: { fromKey: "sticky", toKey: "note", label: "next" },
    c_issue_file: { fromKey: "issue", toKey: "file", dashed: true },
    c_dangling: { fromKey: "sticky", toKey: "gone" },
    c_outside: { fromKey: "sticky", toKey: "outside" },
  };
  const strokes: Record<string, Record<string, unknown>> = {
    s_in: { points: [{ x: 10, y: 10 }, { x: 40, y: 40 }], color: "slate", width: 3 },
  };
  return { ids, nodes, connectors, strokes };
}

(support.supported ? describe : describe.skip)("planning canvas templates (PAR-19772, plan D 7a)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let Y = "";
  let projectId = "";
  const OWNER = `owner-${randomUUID()}`;
  const ADMIN = `admin-${randomUUID()}`;
  const MEMBER = `member-${randomUUID()}`;
  const VIEWER = `viewer-${randomUUID()}`;
  const RESTRICTED = `restricted-${randomUUID()}`;
  const fixture = everyKindItems();

  const as = (userId: string) => ({ "x-test-session": userId, origin: "http://localhost" });
  const T = () => `/api/companies/${Y}/planning-canvases`;

  async function makeBoard(values: Partial<typeof planningCanvases.$inferInsert>, withItems = true) {
    const [board] = await db.insert(planningCanvases).values({ companyId: Y, userId: OWNER, title: "Board", ...values }).returning();
    if (withItems) {
      const now = new Date();
      const row = (itemKey: string, itemType: "node" | "connector" | "stroke", data: Record<string, unknown>, zIndex: number | null) => ({
        companyId: Y, boardId: board!.id, itemKey, itemType, kind: itemType === "node" ? (data.kind as never) : null, data: data as never,
        zIndex, revision: 1, createdAt: now, updatedAt: now,
      });
      await db.insert(planningCanvasItems).values([
        ...Object.entries(fixture.nodes).map(([key, data]) => row(key, "node", data, data.zIndex as number)),
        ...Object.entries(fixture.connectors).map(([key, data], i) => row(key, "connector", data, i + 1)),
        ...Object.entries(fixture.strokes).map(([key, data], i) => row(key, "stroke", data, i + 1)),
      ]);
    }
    return board!;
  }

  const storedTemplate = async (id: string) => (await db.select().from(planningCanvasTemplates).where(eq(planningCanvasTemplates.id, id)))[0]!;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-planning-canvas-templates-");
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
    // As in app.ts: above the canvas router, whose `GET .../:boardId` would catch `/templates`.
    api.use(planningCanvasTemplateRoutes(db));
    api.use(planningCanvasRoutes(db));
    app.use("/api", api);
    app.use(errorHandler);

    const [y] = await db.insert(companies).values({ name: "Y", issuePrefix: `T${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
    Y = y!.id;
    const now = new Date();
    const people = [OWNER, ADMIN, MEMBER, VIEWER, RESTRICTED];
    await db.insert(authUsers).values(people.map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId: Y, principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner" },
      { companyId: Y, principalType: "user", principalId: ADMIN, status: "active", membershipRole: "admin" },
      { companyId: Y, principalType: "user", principalId: MEMBER, status: "active", membershipRole: "operator" },
      { companyId: Y, principalType: "user", principalId: VIEWER, status: "active", membershipRole: "viewer" },
      { companyId: Y, principalType: "user", principalId: RESTRICTED, status: "active", membershipRole: "operator", restricted: true },
    ]);
    const [p] = await db.insert(projects).values({ companyId: Y, name: "Client project", privacyOwnerUserId: OWNER }).returning();
    projectId = p!.id;
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("stores the stripped snapshot from the real builder, per kind, and a board made from it passes the validator", async () => {
    const board = await makeBoard({ scope: "company", memberAccess: "edit" });
    const res = await request(app).post(`${T()}/${board.id}/templates`).set(as(OWNER)).send({ scope: "company", name: "Every kind", tags: ["demo"] });
    expect(res.status, res.text).toBe(201);
    const row = await storedTemplate(res.body.id);
    expect(row).toMatchObject({ companyId: Y, scope: "company", ownerUserId: OWNER, name: "Every kind", tags: ["demo"], sourceScope: "company", archivedAt: null });

    const items = row.items as PlanningCanvasItemInput[];
    const nodes = items.filter((i) => i.itemType === "node") as Array<Extract<PlanningCanvasItemInput, { itemType: "node" }>>;
    const byTitle = (title: string) => nodes.find((n) => n.title === title)!;
    // Every stored item passes the normal validator; no source key survives.
    for (const item of items) expect(planningCanvasItemInputSchema.safeParse(item).success, JSON.stringify(item)).toBe(true);
    expect(items.some((i) => Object.keys(fixture.nodes).includes(i.key))).toBe(false);
    const raw = JSON.stringify(items);
    for (const id of Object.values(fixture.ids)) expect(raw).not.toContain(id);
    for (const field of ['"ref"', '"links"', '"noteId"', '"legacyId"', '"preview"', '"assetId"', '"source":{"tool"', "generationId", "Client Name Pty"]) {
      expect(raw).not.toContain(field);
    }

    // Kept kinds.
    expect(byTitle("Idea")).toMatchObject({ kind: "sticky", content: "body" });
    expect(byTitle("Idea")).not.toHaveProperty("links");
    expect(byTitle("Idea")).not.toHaveProperty("noteId");
    expect(byTitle("Note")).toMatchObject({ kind: "note", content: "text" });
    expect(byTitle("Frame")).toMatchObject({ kind: "frame", slideOrder: 0 });
    expect(byTitle("Box")).toMatchObject({ kind: "shape", shape: "pill" });
    expect(byTitle("Label")).toMatchObject({ kind: "text" });
    expect(byTitle("Doc")).toMatchObject({ kind: "markdown", data: { markdown: "# Hi" } });
    // Entity cards, file and embed: text cards with a title, no data.
    expect(byTitle("Fix login")).toEqual({ itemType: "node", key: expect.any(String), kind: "text", ...geo(0, 200, 5), title: "Fix login", content: "" });
    expect(byTitle("Agent")).toMatchObject({ kind: "text", content: "" });
    expect(byTitle("Client X")).toMatchObject({ kind: "text" });
    expect(byTitle("Grow")).toMatchObject({ kind: "text" });
    expect(byTitle("brief.pdf")).toMatchObject({ kind: "text" });
    expect(byTitle("Hero image")).toMatchObject({ kind: "text" });
    for (const title of ["Fix login", "Agent", "Client X", "Grow", "brief.pdf", "Hero image"]) expect(byTitle(title)).not.toHaveProperty("data");
    // Tables: a manual table keeps its rows; a connector table loses source and rows, keeps columns.
    expect(byTitle("Sales").data).toEqual(fixture.nodes.tableManual!.data);
    expect(byTitle("Leads").data).toEqual({ columns: [{ id: "c1", name: "Name", type: "text" }], rows: [] });
    // Kanban and timeline: the smallest valid query, no filter ids (status kept).
    expect(byTitle("Board").data).toEqual({ source: { kind: "issues", filter: { status: ["todo"] }, limit: 20 }, groupBy: "status", collapsed: [] });
    expect(byTitle("Plan").data).toEqual({ source: { kind: "issues", filter: {}, limit: 10 }, scale: "week" });
    // Web link: no preview.
    expect(byTitle("").data).toEqual({ url: "https://example.com/a" });
    // Chart follows the manual table's new key.
    const chart = nodes.find((n) => n.kind === "chart")!;
    expect(chart.data).toMatchObject({ type: "bar", tableKey: byTitle("Sales").key, labelColumnId: "c1", valueColumnIds: ["c2"] });
    // Connectors follow new keys; the dangling one is dropped.
    const connectors = items.filter((i) => i.itemType === "connector") as Array<Extract<PlanningCanvasItemInput, { itemType: "connector" }>>;
    expect(connectors).toHaveLength(3);
    expect(connectors).toContainEqual(expect.objectContaining({ fromKey: byTitle("Idea").key, toKey: byTitle("Note").key, label: "next" }));
    expect(connectors).toContainEqual(expect.objectContaining({ fromKey: byTitle("Fix login").key, toKey: byTitle("brief.pdf").key, dashed: true }));
    expect(items.filter((i) => i.itemType === "stroke")).toHaveLength(1);

    // Create a board from it: new keys, every row through the validator, chart and connectors point at live keys.
    const made = await request(app).post(`${T()}/from-template`).set(as(MEMBER)).send({ templateId: row.id, idempotencyKey: "k1" });
    expect(made.status, made.text).toBe(201);
    expect(made.body).toMatchObject({ replayed: false, board: { scope: "personal", title: "Every kind" }, itemCount: items.length });
    const [boardRow] = await db.select().from(planningCanvases).where(eq(planningCanvases.id, made.body.board.id));
    expect(boardRow).toMatchObject({ userId: MEMBER, scope: "personal" });
    const rows = await db.select().from(planningCanvasItems).where(eq(planningCanvasItems.boardId, made.body.board.id));
    expect(rows).toHaveLength(items.length);
    const keys = new Set(rows.map((r) => r.itemKey));
    for (const r of rows) {
      expect(items.some((i) => i.key === r.itemKey)).toBe(false);
      const schema = r.itemType === "node" ? planningCanvasNodeFieldsSchema : r.itemType === "connector" ? planningCanvasConnectorFieldsSchema : planningCanvasStrokeFieldsSchema;
      expect(schema.safeParse(r.data).success, JSON.stringify(r.data)).toBe(true);
      if (r.itemType === "connector") {
        const data = r.data as { fromKey: string; toKey: string };
        expect(keys.has(data.fromKey) && keys.has(data.toKey)).toBe(true);
      }
    }
    const newChart = rows.find((r) => r.kind === "chart")!.data as { data: { tableKey: string } };
    expect(rows.find((r) => r.itemKey === newChart.data.tableKey)?.kind).toBe("table");

    // A replay returns the same board and writes nothing.
    const again = await request(app).post(`${T()}/from-template`).set(as(MEMBER)).send({ templateId: row.id, idempotencyKey: "k1" });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ replayed: true, board: { id: made.body.board.id } });
  });

  it("a frame snapshot keeps the frame, its children and the strokes inside; a chart whose table is outside becomes text", async () => {
    const board = await makeBoard({ userId: MEMBER });
    // Move the manual table out of the frame so the chart loses its table.
    await db.update(planningCanvasItems).set({ data: { ...fixture.nodes.tableManual, x: 4000, y: 4000 } as never })
      .where(and(eq(planningCanvasItems.boardId, board.id), eq(planningCanvasItems.itemKey, "tableManual")));
    const res = await request(app).post(`${T()}/${board.id}/templates`).set(as(MEMBER)).send({ scope: "personal", name: "Frame only", frameKey: "frame" });
    expect(res.status, res.text).toBe(201);
    const items = (await storedTemplate(res.body.id)).items as PlanningCanvasItemInput[];
    const titles = items.flatMap((i) => (i.itemType === "node" ? [i.title] : []));
    expect(titles).toContain("Frame");
    expect(titles).toContain("Idea");
    expect(titles).not.toContain("Far away");
    expect(titles).not.toContain("Sales");
    const chart = items.find((i) => i.itemType === "node" && i.title === "Sales chart");
    expect(chart).toMatchObject({ kind: "text" });
    expect(items.filter((i) => i.itemType === "connector")).toHaveLength(2);
    expect(items.filter((i) => i.itemType === "stroke")).toHaveLength(1);
    const missing = await request(app).post(`${T()}/${board.id}/templates`).set(as(MEMBER)).send({ scope: "personal", name: "x", frameKey: "nope" });
    expect(missing.status).toBe(422);
  });

  it("refuses a company template from a project board; a personal one from it is allowed", async () => {
    const board = await makeBoard({ scope: "project", projectId, memberAccess: "edit" }, false);
    const refused = await request(app).post(`${T()}/${board.id}/templates`).set(as(ADMIN)).send({ scope: "company", name: "Client" });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: PLANNING_CANVAS_TEMPLATE_PROJECT_BOARD_CODE });
    const personal = await request(app).post(`${T()}/${board.id}/templates`).set(as(ADMIN)).send({ scope: "personal", name: "Mine" });
    expect(personal.status).toBe(201);
    expect(personal.body).toMatchObject({ scope: "personal", sourceScope: "project" });
  });

  it("a personal template is invisible to another member and to a company admin; archived templates are not listed", async () => {
    const board = await makeBoard({ userId: MEMBER }, false);
    const mine = await request(app).post(`${T()}/${board.id}/templates`).set(as(MEMBER)).send({ scope: "personal", name: "Private" });
    expect(mine.status).toBe(201);
    const id = mine.body.id as string;
    for (const who of [OWNER, ADMIN, RESTRICTED]) {
      expect((await request(app).get(`${T()}/templates/${id}`).set(as(who))).status, who).toBe(404);
      expect((await request(app).patch(`${T()}/templates/${id}`).set(as(who)).send({ name: "x" })).status, who).toBe(404);
      expect((await request(app).post(`${T()}/templates/${id}/archive`).set(as(who))).status, who).toBe(404);
      expect((await request(app).post(`${T()}/from-template`).set(as(who)).send({ templateId: id, idempotencyKey: "steal" })).status, who).toBe(404);
      const list = await request(app).get(`${T()}/templates`).set(as(who));
      expect(list.status).toBe(200);
      expect(list.body.templates.map((t: { id: string }) => t.id)).not.toContain(id);
    }
    const listed = await request(app).get(`${T()}/templates`).set(as(MEMBER));
    expect(listed.status).toBe(200);
    expect(listed.body.templates.map((t: { id: string }) => t.id)).toContain(id);
    expect((await request(app).patch(`${T()}/templates/${id}`).set(as(MEMBER)).send({ name: "Renamed" })).body).toMatchObject({ name: "Renamed" });
    expect((await request(app).post(`${T()}/templates/${id}/archive`).set(as(MEMBER))).status).toBe(200);
    const after = await request(app).get(`${T()}/templates`).set(as(MEMBER));
    expect(after.body.templates.map((t: { id: string }) => t.id)).not.toContain(id);
    expect((await request(app).get(`${T()}/templates/${id}`).set(as(MEMBER))).status).toBe(404);
    expect((await storedTemplate(id)).archivedAt).not.toBeNull();
  });

  it("company templates: a non-admin write is 403, a viewer cannot write, members can read and use them", async () => {
    const board = await makeBoard({ scope: "company", memberAccess: "edit" }, false);
    expect((await request(app).post(`${T()}/${board.id}/templates`).set(as(MEMBER)).send({ scope: "company", name: "No" })).status).toBe(403);
    expect((await request(app).post(`${T()}/${board.id}/templates`).set(as(VIEWER)).send({ scope: "personal", name: "No" })).status).toBe(403);
    const made = await request(app).post(`${T()}/${board.id}/templates`).set(as(ADMIN)).send({ scope: "company", name: "Shared" });
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    expect((await request(app).patch(`${T()}/templates/${id}`).set(as(MEMBER)).send({ name: "x" })).status).toBe(403);
    expect((await request(app).post(`${T()}/templates/${id}/archive`).set(as(MEMBER))).status).toBe(403);
    expect((await request(app).get(`${T()}/templates/${id}`).set(as(MEMBER))).status).toBe(200);
    expect((await request(app).get(`${T()}/templates/${id}`).set(as(VIEWER))).status).toBe(200);
    expect((await request(app).post(`${T()}/from-template`).set(as(VIEWER)).send({ templateId: id, idempotencyKey: "v" })).status).toBe(403);
    expect((await request(app).post(`${T()}/from-template`).set(as(MEMBER)).send({ templateId: id, idempotencyKey: "m" })).status).toBe(201);
    expect((await request(app).patch(`${T()}/templates/${id}`).set(as(OWNER)).send({ tags: ["a"] })).body).toMatchObject({ tags: ["a"] });
  });

  it("a restricted member lists and makes personal templates only, through the real middleware", async () => {
    const companyBoard = await makeBoard({ scope: "company", memberAccess: "edit" }, false);
    const shared = await request(app).post(`${T()}/${companyBoard.id}/templates`).set(as(ADMIN)).send({ scope: "company", name: "Company only" });
    expect(shared.status).toBe(201);
    const own = await makeBoard({ userId: RESTRICTED }, false);

    const list = await request(app).get(`${T()}/templates`).set(as(RESTRICTED));
    expect(list.status, list.text).toBe(200);
    expect(list.body.templates.every((t: { scope: string; ownerUserId: string }) => t.scope === "personal" && t.ownerUserId === RESTRICTED)).toBe(true);
    expect((await request(app).get(`${T()}/templates/${shared.body.id}`).set(as(RESTRICTED))).status).toBe(404);
    expect((await request(app).post(`${T()}/from-template`).set(as(RESTRICTED)).send({ templateId: shared.body.id, idempotencyKey: "r" })).status).toBe(404);
    // The company board itself is closed to him (resolver), so he cannot copy it.
    expect((await request(app).post(`${T()}/${companyBoard.id}/templates`).set(as(RESTRICTED)).send({ scope: "personal", name: "x" })).status).toBe(404);
    expect((await request(app).post(`${T()}/${own.id}/templates`).set(as(RESTRICTED)).send({ scope: "company", name: "x" })).status).toBe(403);
    const personal = await request(app).post(`${T()}/${own.id}/templates`).set(as(RESTRICTED)).send({ scope: "personal", name: "Mine" });
    expect(personal.status, personal.text).toBe(201);
    const listed = await request(app).get(`${T()}/templates`).set(as(RESTRICTED));
    expect(listed.body.templates.map((t: { id: string }) => t.id)).toContain(personal.body.id);
    expect((await request(app).post(`${T()}/from-template`).set(as(RESTRICTED)).send({ templateId: personal.body.id, idempotencyKey: "r2" })).status).toBe(201);
  });
  it("a failed restriction read answers 503 on every template route and writes nothing (fails closed)", async () => {
    const own = await makeBoard({ userId: RESTRICTED }, false);
    const made = await request(app).post(`${T()}/${own.id}/templates`).set(as(RESTRICTED)).send({ scope: "personal", name: "Before" });
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    resolverFails.on = true;
    const calls = [
      () => request(app).get(`${T()}/templates`).set(as(RESTRICTED)),
      () => request(app).get(`${T()}/templates/${id}`).set(as(RESTRICTED)),
      () => request(app).patch(`${T()}/templates/${id}`).set(as(RESTRICTED)).send({ name: "After" }),
      () => request(app).post(`${T()}/templates/${id}/archive`).set(as(RESTRICTED)),
      () => request(app).post(`${T()}/from-template`).set(as(RESTRICTED)).send({ templateId: id, idempotencyKey: "fail" }),
      () => request(app).post(`${T()}/${own.id}/templates`).set(as(RESTRICTED)).send({ scope: "personal", name: "During" }),
    ];
    for (const call of calls) {
      const res = await call();
      expect(res.status, res.text).toBe(503);
    }
    resolverFails.on = false;
    expect(await storedTemplate(id)).toMatchObject({ name: "Before", archivedAt: null });
    const mine = await db.select().from(planningCanvasTemplates).where(eq(planningCanvasTemplates.ownerUserId, RESTRICTED));
    expect(mine.map((t) => t.name)).not.toContain("During");
  });
  it("a malformed template id answers the unknown-id 404, not a 500, on every :templateId route", async () => {
    const notFound = JSON.stringify({ error: "Planning canvas template not found" });
    for (const bad of ["not-a-uuid", "1", "00000000-0000-4000-8000-00000000000g"]) {
      const calls = [
        () => request(app).get(`${T()}/templates/${bad}`).set(as(OWNER)),
        () => request(app).patch(`${T()}/templates/${bad}`).set(as(OWNER)).send({ name: "x" }),
        () => request(app).post(`${T()}/templates/${bad}/archive`).set(as(OWNER)),
      ];
      for (const call of calls) {
        const res = await call();
        expect({ bad, status: res.status, body: res.text }).toEqual({ bad, status: 404, body: notFound });
      }
    }
  });
});

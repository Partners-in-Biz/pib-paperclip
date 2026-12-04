import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { connect } from "node:net";
import express from "express";
import request from "supertest";
import WebSocket from "ws";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issues,
  planningCanvasAgentGrants,
  planningCanvasComments,
  planningCanvasItems,
  planningCanvases,
  pluginDatabaseNamespaces,
  plugins,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { planningCanvasRoutes } from "../routes/planning-canvases.js";
import { planningCanvasSharingRoutes } from "../routes/planning-canvas-sharing.js";
import { planningCanvasCommentRoutes } from "../routes/planning-canvas-comments.js";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import {
  createPlanningCanvasHub,
  PLANNING_CANVAS_WS_CLOSE_REVOKED,
  PLANNING_CANVAS_WS_DENIED,
  PLANNING_CANVAS_WS_HIDDEN_ACTOR_ID,
  type PlanningCanvasHub,
} from "../realtime/planning-canvas-ws.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { PARTNERS_PLUGIN_KEY } from "../services/partner-links.js";
import { planningCanvasPartnerOpRefusal } from "../services/planning-canvas-partner-access.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * M5b (PAR-16424, epic PAR-16409): a partner with `comment` or `edit` on a
 * directly shared Canvas comments and edits, and gets live updates, through
 * the real routes, `actorMiddleware`, the live-events upgrade dispatch and the
 * canvas hub. Negative cross-tenant cases per route: a view partner cannot
 * write, a partner cannot mention (wake) a host agent or write host entities,
 * a revoked share closes the socket.
 */

const support = await getEmbeddedPostgresTestSupport();
const NS = `plugin_partners_test_${randomUUID().slice(0, 8)}`;

describe("partner op refusals", () => {
  const geo = { x: 0, y: 0, width: 100, height: 80, zIndex: 1, color: "yellow" };
  const add = (item: Record<string, unknown>) => ({ op: "add", item: { itemType: "node", key: "k", ...geo, title: "", content: "", ...item } });
  const hidden = { itemType: "node", data: { kind: "issue", ...geo, ref: { id: "x" } } };
  const fedTable = { itemType: "node", data: { kind: "table", data: { columns: [], rows: [], source: { tool: "t", params: {} } } } };
  const sticky = { itemType: "node", data: { kind: "sticky", ...geo } };

  it("allows people's kinds; refuses embed, entity and query kinds, refs, notes, links and a table source", () => {
    expect(planningCanvasPartnerOpRefusal(add({ kind: "sticky" }), undefined)).toBeNull();
    expect(planningCanvasPartnerOpRefusal(add({ kind: "table", data: { columns: [], rows: [] } }), undefined)).toBeNull();
    expect(planningCanvasPartnerOpRefusal(add({ kind: "embed", data: { plugin: "p", type: "t", props: {} } }), undefined)).toBe("kind_not_allowed");
    expect(planningCanvasPartnerOpRefusal(add({ kind: "kanban" }), undefined)).toBe("kind_not_allowed");
    expect(planningCanvasPartnerOpRefusal(add({ kind: "issue", ref: { id: "x" } }), undefined)).toBe("ref_not_allowed");
    expect(planningCanvasPartnerOpRefusal(add({ kind: "sticky", noteId: randomUUID() }), undefined)).toBe("ref_not_allowed");
    expect(planningCanvasPartnerOpRefusal(add({ kind: "sticky", links: [] }), undefined)).toBe("links_not_allowed");
    expect(planningCanvasPartnerOpRefusal(add({ kind: "table", data: { columns: [], rows: [], source: { tool: "t", params: {} } } }), undefined))
      .toBe("source_not_allowed");
    expect(planningCanvasPartnerOpRefusal({ op: "update", key: "k", set: { links: [] } }, sticky)).toBe("links_not_allowed");
    expect(planningCanvasPartnerOpRefusal({ op: "update", key: "k", set: { kind: "embed" } }, sticky)).toBe("kind_not_allowed");
  });

  it("on an item a partner reads only as a shape: geometry, color, delete and restore; never content or cells", () => {
    expect(planningCanvasPartnerOpRefusal({ op: "update", key: "k", set: { x: 5, y: 5, color: "blue" } }, hidden)).toBeNull();
    expect(planningCanvasPartnerOpRefusal({ op: "update", key: "k", set: { title: "x" } }, hidden)).toBe("hidden_item");
    expect(planningCanvasPartnerOpRefusal({ op: "update", key: "k", set: { kind: "sticky" } }, hidden)).toBe("hidden_item");
    expect(planningCanvasPartnerOpRefusal({ op: "delete", key: "k" }, hidden)).toBeNull();
    expect(planningCanvasPartnerOpRefusal({ op: "table.setCell", key: "k" }, fedTable)).toBe("hidden_item");
    expect(planningCanvasPartnerOpRefusal({ op: "update", key: "k", set: { title: "x" } }, sticky)).toBeNull();
  });
});

type Msg = Record<string, unknown> & { type: string };

class WsClient {
  messages: Msg[] = [];
  closed: { code: number } | null = null;
  private waiters: Array<() => void> = [];

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      this.messages.push(JSON.parse(data.toString()) as Msg);
      this.wake();
    });
    ws.on("close", (code) => {
      this.closed = { code };
      this.wake();
    });
  }

  private wake() {
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  async until<T>(check: () => T | undefined | null | false, label: string, timeoutMs = 5000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = check();
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out waiting for ${label}; got ${JSON.stringify(this.messages.map((m) => m.type))}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  next(type: string, after = 0) {
    return this.until(() => this.messages.slice(after).find((m) => m.type === type), type);
  }

  close() {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close();
  }
}

(support.supported ? describe : describe.skip)("partner writes and realtime on shared canvases (M5b)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let server: Server;
  let hub: PlanningCanvasHub;
  let port = 0;
  let H = "", P = "", Z = "", agentH = "", pluginId = "";
  const wakes: string[] = [];
  const sockets: WsClient[] = [];

  const OWNER = `howner-${randomUUID()}`;
  const PUSER = `puser-${randomUUID()}`;
  const PUSER2 = `puser2-${randomUUID()}`;
  const ZUSER = `zuser-${randomUUID()}`;

  const as = (userId: string) => ({ "x-test-session": userId, origin: "http://localhost" });
  const boardUrl = (boardId: string) => `/api/companies/${H}/planning-canvases/${boardId}`;
  const geo = { x: 0, y: 0, width: 100, height: 80, zIndex: 1, color: "yellow" };
  const sticky = (key: string, title: string) => ({ op: "add", item: { itemType: "node", key, kind: "sticky", ...geo, title, content: "" } });

  async function makeBoard() {
    const [inserted] = await db
      .insert(planningCanvases)
      .values({ companyId: H, userId: OWNER, title: `Board ${randomUUID().slice(0, 6)}`, scope: "company", memberAccess: "edit" })
      .returning();
    const [row] = await db
      .update(planningCanvases)
      .set({ legacyDataMd5: sql`md5(${planningCanvases.data}::text)` })
      .where(eq(planningCanvases.id, inserted!.id))
      .returning();
    return row!;
  }

  async function share(boardId: string, access: "view" | "comment" | "edit") {
    const res = await request(app).put(`${boardUrl(boardId)}/partner-shares/${P}`).set(as(OWNER)).send({ access });
    expect(res.status, res.text).toBe(200);
  }

  async function hostItems(boardId: string) {
    return db.select().from(planningCanvasItems).where(eq(planningCanvasItems.boardId, boardId));
  }

  async function join(boardId: string, userId: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${boardUrl(boardId)}/ws`, { headers: as(userId) });
    const client = new WsClient(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    sockets.push(client);
    await client.next("presence.snapshot");
    return client;
  }

  function rawUpgrade(path: string, headers: Record<string, string>) {
    return new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("error", reject);
      socket.on("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
      setTimeout(() => socket.destroy(), 3000).unref();
      const lines = [
        `GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, "Upgrade: websocket", "Connection: Upgrade",
        `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
      ];
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-planning-canvas-partner-writes-");
    db = createDb(tempDb.connectionString);
    const resolveSession = (userId: string | null) =>
      userId ? ({ session: { id: `session-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never) : null;
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async (req) => resolveSession(req.header("x-test-session") ?? null) }));
    const api = express.Router();
    api.use(memberRestrictionRouteGuard(db));
    api.use(planningCanvasRoutes(db));
    api.use(planningCanvasSharingRoutes(db));
    api.use(planningCanvasCommentRoutes(db, {
      heartbeat: {
        wakeup: async (agentId: string) => {
          wakes.push(agentId);
          return null;
        },
      } as never,
    }));
    app.use("/api", api);
    app.use(errorHandler);
    server = createServer(app);
    hub = createPlanningCanvasHub(db, { tickMs: 3_600_000 });
    setupLiveEventsWebSocketServer(server, db, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async (headers) => resolveSession(headers.get("x-test-session")),
      planningCanvasHub: hub,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;

    const [h, p, z] = await db.insert(companies).values([
      { name: "Host", issuePrefix: `H${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
      { name: "Partner", issuePrefix: `P${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
      { name: "Unlinked", issuePrefix: `Z${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
    ]).returning();
    H = h!.id; P = p!.id; Z = z!.id;
    const now = new Date();
    await db.insert(authUsers).values([OWNER, PUSER, PUSER2, ZUSER].map((id) => ({
      id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now,
    })));
    await db.insert(companyMemberships).values([
      { companyId: H, principalType: "user", principalId: OWNER, status: "active", membershipRole: "operator" },
      { companyId: P, principalType: "user", principalId: PUSER, status: "active", membershipRole: "operator" },
      { companyId: P, principalType: "user", principalId: PUSER2, status: "active", membershipRole: "operator" },
      { companyId: Z, principalType: "user", principalId: ZUSER, status: "active", membershipRole: "owner" },
    ]);
    const [agent] = await db.insert(agents).values({ companyId: H, name: "Host agent", role: "engineer", adapterType: "process", status: "idle" }).returning();
    agentH = agent!.id;

    const [plugin] = await db.insert(plugins).values({
      pluginKey: PARTNERS_PLUGIN_KEY, packageName: "@paperclipai/plugin-partners", version: "0.5.0", manifestJson: {} as never, status: "ready",
    }).returning();
    pluginId = plugin!.id;
    await db.insert(pluginDatabaseNamespaces).values({ pluginId, pluginKey: PARTNERS_PLUGIN_KEY, namespaceName: NS });
    await db.execute(sql.raw(`CREATE SCHEMA "${NS}"`));
    await db.execute(sql.raw(`CREATE TABLE "${NS}".links (id text PRIMARY KEY, company_a_id text NOT NULL, company_b_id text NOT NULL,
      accepted_a boolean NOT NULL DEFAULT false, accepted_b boolean NOT NULL DEFAULT false, status text NOT NULL DEFAULT 'pending')`));
    await db.execute(sql.raw(`INSERT INTO "${NS}".links VALUES ('link-${randomUUID()}', '${P}', '${H}', true, true, 'active')`));
  }, 120_000);

  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
  });

  afterAll(async () => {
    hub?.close();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  describe("ops", () => {
    it("a view or comment partner cannot apply ops (403), and nothing changes", async () => {
      const board = await makeBoard();
      for (const access of ["view", "comment"] as const) {
        await share(board.id, access);
        const res = await request(app).post(`${boardUrl(board.id)}/ops`).set(as(PUSER)).send({ ops: [sticky("n1", "x")] });
        expect(res.status, access).toBe(403);
        expect(res.body.details).toMatchObject({ code: "PLANNING_CANVAS_ACCESS_TOO_LOW", access });
      }
      expect(await hostItems(board.id)).toEqual([]);
      // The unlinked company still gets the unknown-id answer.
      expect((await request(app).post(`${boardUrl(board.id)}/ops`).set(as(ZUSER)).send({ ops: [] })).status).toBe(404);
    });

    it("an edit partner adds and edits people's items; the host reads them with the partner as writer", async () => {
      const board = await makeBoard();
      await share(board.id, "edit");
      const added = await request(app).post(`${boardUrl(board.id)}/ops`).set(as(PUSER)).send({ ops: [sticky("p1", "From partner")] });
      expect(added.status, added.text).toBe(200);
      expect(added.body.results[0]).toMatchObject({ status: "applied", key: "p1" });
      const edited = await request(app).post(`${boardUrl(board.id)}/ops`).set(as(PUSER))
        .send({ ops: [{ op: "update", key: "p1", baseVersion: 1, set: { title: "Edited by partner" } }] });
      expect(edited.body.results[0]).toMatchObject({ status: "applied", version: 2 });
      const host = await request(app).get(boardUrl(board.id)).set(as(OWNER));
      const item = (host.body.items as Array<{ key: string; data: { title: string }; updatedByUserId: string | null }>).find((row) => row.key === "p1");
      expect(item).toMatchObject({ data: { title: "Edited by partner" }, updatedByUserId: PUSER });
    });

    it("refuses embed, ref, links, a table source and content changes to hidden items with 403; the batch applies nothing", async () => {
      const board = await makeBoard();
      await share(board.id, "edit");
      const [issue] = await db.insert(issues).values({ companyId: H, title: "Internal pricing", status: "todo", createdByUserId: OWNER }).returning();
      await db.insert(planningCanvasItems).values({
        companyId: H, boardId: board.id, itemType: "node", itemKey: "card", kind: "issue", revision: 1,
        data: { ...geo, kind: "issue", title: "Internal pricing", content: "margin 40%", ref: { id: issue!.id } } as never,
      });
      const refused: Array<[unknown, string]> = [
        [{ op: "add", item: { itemType: "node", key: "e", kind: "embed", ...geo, title: "", content: "", data: { plugin: "partnersinbiz.crm", type: "note", props: {} } } }, "kind_not_allowed"],
        [{ op: "add", item: { itemType: "node", key: "i", kind: "issue", ...geo, title: "", content: "", ref: { id: issue!.id } } }, "ref_not_allowed"],
        [{ op: "add", item: { itemType: "node", key: "t", kind: "table", ...geo, title: "", content: "", data: { columns: [], rows: [], source: { tool: "billing:costs", params: {} } } } }, "source_not_allowed"],
        [{ op: "update", key: "card", baseVersion: 1, set: { links: [{ type: "issue", issueId: issue!.id }] } }, "links_not_allowed"],
        [{ op: "update", key: "card", baseVersion: 1, set: { title: "Overwritten" } }, "hidden_item"],
      ];
      for (const [op, reason] of refused) {
        const res = await request(app).post(`${boardUrl(board.id)}/ops`).set(as(PUSER)).send({ ops: [sticky("ok", "ok"), op] });
        expect(res.status, reason).toBe(403);
        expect(res.body.details, reason).toMatchObject({ code: "PLANNING_CANVAS_PARTNER_OP_REFUSED", reason });
      }
      expect((await hostItems(board.id)).map((row) => row.itemKey)).toEqual(["card"]);
      expect((await hostItems(board.id))[0]!.data).toMatchObject({ title: "Internal pricing" });

      // Moving the card it reads only as a shape is fine; the answer stays redacted.
      const moved = await request(app).post(`${boardUrl(board.id)}/ops`).set(as(PUSER)).send({ ops: [{ op: "update", key: "card", set: { x: 300 } }] });
      expect(moved.status, moved.text).toBe(200);
      expect(moved.body.results[0]).toMatchObject({ status: "applied" });
      expect(JSON.stringify(moved.body)).not.toContain("Internal pricing");
    });

    it("a conflict answer to a partner is redacted", async () => {
      const board = await makeBoard();
      await share(board.id, "edit");
      await db.insert(planningCanvasItems).values({
        companyId: H, boardId: board.id, itemType: "node", itemKey: "s", kind: "sticky", revision: 1, version: 3,
        fieldVersions: { title: 3 }, updatedByUserId: OWNER, data: { ...geo, kind: "sticky", title: "Host text", content: "" } as never,
      });
      const res = await request(app).post(`${boardUrl(board.id)}/ops`).set(as(PUSER))
        .send({ ops: [{ op: "update", key: "s", baseVersion: 1, set: { title: "Late" } }] });
      expect(res.body.results[0]).toMatchObject({ status: "conflict", current: { updatedByUserId: null } });
      expect(JSON.stringify(res.body)).not.toContain(OWNER);
    });
  });

  describe("comments", () => {
    it("a view partner cannot read or write comments (403); a comment partner can, redacted", async () => {
      const board = await makeBoard();
      await share(board.id, "view");
      expect((await request(app).get(`${boardUrl(board.id)}/comments`).set(as(PUSER))).status).toBe(403);
      expect((await request(app).post(`${boardUrl(board.id)}/comments`).set(as(PUSER)).send({ body: "hi" })).status).toBe(403);
      expect(await db.select().from(planningCanvasComments).where(eq(planningCanvasComments.boardId, board.id))).toEqual([]);

      await share(board.id, "comment");
      const host = await request(app).post(`${boardUrl(board.id)}/comments`).set(as(OWNER)).send({ body: "Host note" });
      expect(host.status, host.text).toBe(201);
      const mine = await request(app).post(`${boardUrl(board.id)}/comments`).set(as(PUSER)).send({ body: "Partner reply", parentId: host.body.id });
      expect(mine.status, mine.text).toBe(201);
      expect(mine.body).toMatchObject({ authorUserId: PUSER, body: "Partner reply" });

      const list = await request(app).get(`${boardUrl(board.id)}/comments?thread=board`).set(as(PUSER));
      expect(list.status).toBe(200);
      expect(list.body.comments.map((c: { body: string }) => c.body)).toEqual(["Host note", "Partner reply"]);
      expect(list.body.comments[0]).toMatchObject({ authorUserId: null, authorAgentId: null, linkedIssueId: null, mentionState: {} });
      expect(list.body).toMatchObject({ linkedIssues: [], issueComments: [] });
      expect(JSON.stringify(list.body)).not.toContain(OWNER);

      // Own comment: edit, resolve the thread, delete; never the host's comment.
      expect((await request(app).patch(`${boardUrl(board.id)}/comments/${mine.body.id}`).set(as(PUSER)).send({ body: "Edited" })).status).toBe(200);
      expect((await request(app).patch(`${boardUrl(board.id)}/comments/${host.body.id}`).set(as(PUSER)).send({ body: "Hijack" })).status).toBe(403);
      expect((await request(app).delete(`${boardUrl(board.id)}/comments/${host.body.id}`).set(as(PUSER))).status).toBe(403);
      const resolved = await request(app).post(`${boardUrl(board.id)}/comments/${host.body.id}/resolve`).set(as(PUSER)).send({ resolved: true });
      expect(resolved.status, resolved.text).toBe(200);
      expect(resolved.body).toMatchObject({ resolvedByUserId: PUSER, authorUserId: null });
      expect((await request(app).delete(`${boardUrl(board.id)}/comments/${mine.body.id}`).set(as(PUSER))).status).toBe(200);
      // The host still reads every id.
      const hostList = await request(app).get(`${boardUrl(board.id)}/comments`).set(as(OWNER));
      expect(hostList.body.comments[0]).toMatchObject({ authorUserId: OWNER });
    });

    it("a partner cannot mention a host agent: no issue, no grant, no wake", async () => {
      const board = await makeBoard();
      await share(board.id, "comment");
      const res = await request(app).post(`${boardUrl(board.id)}/comments`).set(as(PUSER))
        .send({ body: `Please look [@Host agent](agent://${agentH}) and [@Ghost](agent://${randomUUID()})` });
      expect(res.status, res.text).toBe(201);
      expect(res.body).toMatchObject({ mentionState: {}, linkedIssueId: null });
      const [row] = await db.select().from(planningCanvasComments).where(eq(planningCanvasComments.id, res.body.id));
      expect(row!.mentionState[agentH]).toBe("not_sent:partner_author");
      expect(row!.linkedIssueId).toBeNull();
      const edited = await request(app).patch(`${boardUrl(board.id)}/comments/${res.body.id}`).set(as(PUSER))
        .send({ body: `Again [@Host agent](agent://${agentH})` });
      expect(edited.status).toBe(200);
      expect(await db.select().from(issues).where(and(eq(issues.companyId, H), eq(issues.originKind, "planning_canvas")))).toEqual([]);
      expect(await db.select().from(planningCanvasAgentGrants).where(eq(planningCanvasAgentGrants.boardId, board.id))).toEqual([]);
      expect(wakes).toEqual([]);
    });
  });

  describe("realtime", () => {
    it("admits a shared partner, redacts what it gets, and refuses an unlinked company with the unknown-id bytes", async () => {
      const board = await makeBoard();
      await share(board.id, "edit");
      expect(await rawUpgrade(`${boardUrl(board.id)}/ws`, as(ZUSER))).toBe(PLANNING_CANVAS_WS_DENIED);
      const missing = await rawUpgrade(`${boardUrl(randomUUID())}/ws`, as(PUSER));
      expect(missing).toBe(PLANNING_CANVAS_WS_DENIED);

      const host = await join(board.id, OWNER);
      const partner = await join(board.id, PUSER);
      const snapshot = partner.messages[0] as { type: string; level: string; peers: Array<{ actor: { type: string; id: string } }> };
      expect(snapshot).toMatchObject({ type: "presence.snapshot", level: "edit" });
      expect(snapshot.peers).toHaveLength(1);
      expect(snapshot.peers[0]!.actor.id).toMatch(/^peer-/);
      expect(JSON.stringify(snapshot)).not.toContain(OWNER);
      // The host sees who the partner is.
      const joined = await host.until(() => host.messages.find((m) => m.type === "presence.update"), "partner joined");
      expect(joined.actor).toEqual({ type: "user", id: PUSER });

      // Host writes an internal card: the partner gets it redacted, without the host's id.
      const [issue] = await db.insert(issues).values({ companyId: H, title: "Secret deal", status: "todo", createdByUserId: OWNER }).returning();
      const before = partner.messages.length;
      const res = await request(app).post(`${boardUrl(board.id)}/ops`).set(as(OWNER)).send({
        ops: [{ op: "add", item: { itemType: "node", key: "card", kind: "issue", ...geo, title: "Secret deal", content: "R1m", ref: { id: issue!.id } } }],
      });
      expect(res.status, res.text).toBe(200);
      const applied = await partner.next("ops.applied", before);
      const text = JSON.stringify(applied);
      for (const secret of ["Secret deal", "R1m", issue!.id, OWNER]) expect(text).not.toContain(secret);
      expect(applied.actor).toEqual({ type: "user", id: PLANNING_CANVAS_WS_HIDDEN_ACTOR_ID });
      const hostApplied = await host.next("ops.applied");
      expect(JSON.stringify(hostApplied)).toContain("Secret deal");

      // Partner edits: the host sees them live, with the partner as actor.
      const hostBefore = host.messages.length;
      const edit = await request(app).post(`${boardUrl(board.id)}/ops`).set(as(PUSER)).send({ ops: [sticky("p", "Partner idea")] });
      expect(edit.status).toBe(200);
      const live = await host.next("ops.applied", hostBefore);
      expect(live.actor).toEqual({ type: "user", id: PUSER });
      expect(JSON.stringify(live)).toContain("Partner idea");
    });

    it("fails closed: an unreadable partner links table refuses the upgrade and revokes a live partner socket on re-check", async () => {
      const board = await makeBoard();
      await share(board.id, "view");
      const partner = await join(board.id, PUSER);
      await db.update(pluginDatabaseNamespaces).set({ namespaceName: `${NS}_missing` }).where(eq(pluginDatabaseNamespaces.pluginId, pluginId));
      try {
        expect(await rawUpgrade(`${boardUrl(board.id)}/ws`, as(PUSER2))).toBe(PLANNING_CANVAS_WS_DENIED);
        // Any board access event re-checks every socket at once (here: the owner narrows member access).
        const narrowed = await request(app).patch(`${boardUrl(board.id)}/sharing`).set(as(OWNER)).send({ scope: "company", memberAccess: "comment" });
        expect(narrowed.status, narrowed.text).toBe(200);
        await partner.next("access.revoked");
        expect((await partner.until(() => partner.closed, "close")).code).toBe(PLANNING_CANVAS_WS_CLOSE_REVOKED);
      } finally {
        await db.update(pluginDatabaseNamespaces).set({ namespaceName: NS }).where(eq(pluginDatabaseNamespaces.pluginId, pluginId));
      }
      // Readable again: admitted again.
      expect((await join(board.id, PUSER)).messages[0]).toMatchObject({ type: "presence.snapshot", level: "view" });
    });

    it("revoking the share closes the partner socket; the host stays", async () => {
      const board = await makeBoard();
      await share(board.id, "view");
      const host = await join(board.id, OWNER);
      const partner = await join(board.id, PUSER2);
      const revoked = await request(app).delete(`${boardUrl(board.id)}/partner-shares/${P}`).set(as(OWNER));
      expect(revoked.status).toBe(200);
      await partner.next("access.revoked");
      const closed = await partner.until(() => partner.closed, "close");
      expect(closed.code).toBe(PLANNING_CANVAS_WS_CLOSE_REVOKED);
      expect(host.closed).toBeNull();
      expect(hub.socketCount(board.id)).toBe(1);
      // And it cannot come back.
      expect(await rawUpgrade(`${boardUrl(board.id)}/ws`, as(PUSER2))).toBe(PLANNING_CANVAS_WS_DENIED);
    });
  });
});

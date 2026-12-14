import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issues,
  planningCanvasItems,
  planningCanvasPartnerShares,
  planningCanvases,
  pluginCompanySettings,
  pluginDatabaseNamespaces,
  plugins,
  projects,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { planningCanvasRoutes } from "../routes/planning-canvases.js";
import { planningCanvasSharingRoutes } from "../routes/planning-canvas-sharing.js";
import { planningCanvasCommentRoutes } from "../routes/planning-canvas-comments.js";
import { planningCanvasChatRoutes } from "../routes/planning-canvas-chat.js";
import { planningCanvasLinkRoutes } from "../routes/planning-canvas-links.js";
import { planningCanvasSourceRoutes } from "../routes/planning-canvas-sources.js";
import { planningCanvasUnfurlRoutes } from "../routes/planning-canvas-unfurl.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { PARTNERS_PLUGIN_KEY } from "../services/partner-links.js";
import { planningCanvasToMarkdown } from "@paperclipai/shared";
import { redactPlanningCanvasItemForPartner } from "../services/planning-canvas-partner-access.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * M5 (PAR-16414, epic PAR-16409): Canvases shared directly with a linked
 * partner company. Negative cross-tenant cases first: no share, no link, a
 * revoked share or link, an unlinked company, a restricted partner member, an
 * archived board, and every canvas route that did not opt in answer the
 * unknown-id 404. A partner read hides internal cards.
 */

const support = await getEmbeddedPostgresTestSupport();
const NS = `plugin_partners_test_${randomUUID().slice(0, 8)}`;

describe("partner item redaction", () => {
  const node = (kind: string, data: Record<string, unknown>) => ({
    itemType: "node",
    kind,
    updatedByAgentId: randomUUID(),
    data: { kind, title: "Secret title", content: "Secret body", x: 0, y: 0, width: 1, height: 1, zIndex: 1, color: "yellow", ...data } as Record<string, unknown>,
  });

  it("blanks entity cards, drops links, issue queries, connector rows, plugin props and agent ids; keeps people's text", () => {
    const issue = redactPlanningCanvasItemForPartner(node("issue", { ref: { id: randomUUID() }, links: [{ type: "issue", issueId: randomUUID() }] }));
    expect(issue.updatedByAgentId).toBeNull();
    expect(issue.data).toMatchObject({ title: "", content: "" });
    expect((issue.data as Record<string, unknown>).links).toBeUndefined();
    const embed = redactPlanningCanvasItemForPartner(node("embed", { data: { plugin: "partnersinbiz.crm", type: "note", assetId: "a1", props: { body: "private note" } } }));
    expect(embed.data).toMatchObject({ kind: "embed", title: "", content: "", data: { redacted: true } });
    expect(JSON.stringify(embed)).not.toContain("private note");
    expect((issue.data as Record<string, unknown>).ref).toBeUndefined();
    const kanban = redactPlanningCanvasItemForPartner(node("kanban", { data: { source: { kind: "issues", filter: {} }, groupBy: "status", collapsed: [] } }));
    expect((kanban.data as { data: unknown }).data).toEqual({ redacted: true });
    const fed = redactPlanningCanvasItemForPartner(node("table", {
      data: { columns: [{ id: "c", name: "Cost", type: "number" }], rows: [{ id: "r", cells: { c: 1200 } }], source: { tool: "billing:costs", params: {} } },
    }));
    expect((fed.data as { data: unknown }).data).toEqual({ columns: [{ id: "c", name: "Cost", type: "number" }], rows: [], redacted: true });
    const typed = node("table", { data: { columns: [], rows: [{ id: "r", cells: {} }] } });
    expect((redactPlanningCanvasItemForPartner(typed).data as { data: unknown }).data).toEqual(typed.data.data);
    const sticky = redactPlanningCanvasItemForPartner({ ...node("sticky", { noteId: "n1", legacyId: "l1" }), updatedByUserId: "host-user" });
    expect(sticky.data).toMatchObject({ title: "Secret title", content: "Secret body" });
    expect(sticky.updatedByUserId).toBeNull();
    expect(sticky.data).not.toHaveProperty("noteId");
    expect(sticky.data).not.toHaveProperty("legacyId");
  });

  it("file and chart nodes are fully redacted: no name, no assetId, in JSON and in the markdown export", () => {
    const assetId = randomUUID();
    const file = redactPlanningCanvasItemForPartner({
      ...node("file", { data: { assetId, name: "Acme Holdings contract.pdf", mime: "application/pdf", size: 10 } }),
      key: "file_1",
    });
    const chart = redactPlanningCanvasItemForPartner({
      ...node("chart", { data: { type: "bar", tableKey: "t1", labelColumnId: "c1", valueColumnIds: ["c2"], title: "Acme revenue" } }),
      key: "chart_1",
    });
    expect((file.data as { data: unknown }).data).toEqual({ redacted: true });
    expect((chart.data as { data: unknown }).data).toEqual({ redacted: true });
    const json = JSON.stringify([file, chart]);
    for (const leaked of [assetId, "Acme", "contract.pdf", "revenue"]) expect(json).not.toContain(leaked);
    const markdown = planningCanvasToMarkdown({ title: "Board" }, [file, chart] as never, {});
    for (const leaked of [assetId, "Acme", "contract.pdf", "revenue"]) expect(markdown).not.toContain(leaked);
  });

  it("an unknown kind (newer build or rollback) keeps only its shape: allowlist, not denylist", () => {
    const unknown = redactPlanningCanvasItemForPartner(
      node("hologram", { secretField: "Secret extra", data: { budget: "R1.2m margin", rows: [{ id: "r", cells: { c: "Secret cell" } }] } }),
    );
    expect(unknown.data).toEqual({ kind: "hologram", x: 0, y: 0, width: 1, height: 1, zIndex: 1, color: "yellow", title: "", content: "", data: { redacted: true } });
    const text = JSON.stringify(unknown);
    for (const secret of ["Secret title", "Secret body", "Secret extra", "R1.2m", "Secret cell"]) expect(text).not.toContain(secret);
    // Unknown fields on a known kind and an unknown item type are dropped too.
    const sticky = redactPlanningCanvasItemForPartner(node("sticky", { secretField: "Secret extra" }));
    expect(JSON.stringify(sticky)).not.toContain("Secret extra");
    expect(redactPlanningCanvasItemForPartner({ itemType: "sound", data: { secret: "Secret" } }).data).toEqual({ redacted: true });
    const connector = redactPlanningCanvasItemForPartner({ itemType: "connector", data: { fromKey: "a", toKey: "b", label: "next", secret: "Secret" } });
    expect(connector.data).toEqual({ fromKey: "a", toKey: "b", label: "next" });
  });
});

describe("planning canvas partner database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("planning canvas partner shares through the real routes (M5)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let H = "", P = "", Z = "", pluginId = "", linkId = "", agentH = "";

  const OWNER = `howner-${randomUUID()}`;
  const HMEMBER = `hmember-${randomUUID()}`;
  const PUSER = `puser-${randomUUID()}`;
  const PVIEWER = `pviewer-${randomUUID()}`;
  const PRESTRICTED = `prestricted-${randomUUID()}`;
  const ZUSER = `zuser-${randomUUID()}`;

  const as = (userId: string) => ({ "x-test-session": userId, origin: "http://localhost" });
  const boardUrl = (boardId: string, companyId = H) => `/api/companies/${companyId}/planning-canvases/${boardId}`;

  async function makeBoard(values: Partial<typeof planningCanvases.$inferInsert> = {}) {
    const [inserted] = await db
      .insert(planningCanvases)
      .values({ companyId: H, userId: OWNER, title: `Board ${randomUUID().slice(0, 6)}`, scope: "company", memberAccess: "edit", ...values })
      .returning();
    const [row] = await db
      .update(planningCanvases)
      .set({ legacyDataMd5: sql`md5(${planningCanvases.data}::text)` })
      .where(eq(planningCanvases.id, inserted!.id))
      .returning();
    return row!;
  }

  async function share(boardId: string, partnerCompanyId = P, access: "view" | "comment" | "edit" = "view") {
    return request(app).put(`${boardUrl(boardId)}/partner-shares/${partnerCompanyId}`).set(as(OWNER)).send({ access });
  }

  async function setLink(status: "active" | "pending") {
    await db.execute(sql.raw(`UPDATE "${NS}".links SET status = '${status}' WHERE id = '${linkId}'`));
  }

  /** The unknown-id answer for `userId`, to compare denials byte for byte. */
  async function unknown(userId: string) {
    return request(app).get(boardUrl(randomUUID())).set(as(userId));
  }

  async function expectDenied(userId: string, boardId: string) {
    const res = await request(app).get(boardUrl(boardId)).set(as(userId));
    const missing = await unknown(userId);
    expect(res.status).toBe(404);
    expect(res.body).toEqual(missing.body);
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-planning-canvas-partner-");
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
    api.use(planningCanvasSharingRoutes(db));
    api.use(planningCanvasCommentRoutes(db));
    api.use(planningCanvasChatRoutes(db));
    api.use(planningCanvasSourceRoutes(db));
    api.use(planningCanvasUnfurlRoutes(db));
    api.use(planningCanvasLinkRoutes(db));
    app.use("/api", api);
    app.use(errorHandler);

    const [h, p, z] = await db.insert(companies).values([
      { name: "Host", issuePrefix: `H${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
      { name: "Partner", issuePrefix: `P${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
      { name: "Unlinked", issuePrefix: `Z${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
    ]).returning();
    H = h!.id; P = p!.id; Z = z!.id;
    const now = new Date();
    await db.insert(authUsers).values([OWNER, HMEMBER, PUSER, PVIEWER, PRESTRICTED, ZUSER].map((id) => ({
      id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now,
    })));
    await db.insert(companyMemberships).values([
      { companyId: H, principalType: "user", principalId: OWNER, status: "active", membershipRole: "operator" },
      { companyId: H, principalType: "user", principalId: HMEMBER, status: "active", membershipRole: "operator" },
      { companyId: P, principalType: "user", principalId: PUSER, status: "active", membershipRole: "operator" },
      { companyId: P, principalType: "user", principalId: PVIEWER, status: "active", membershipRole: "viewer" },
      { companyId: P, principalType: "user", principalId: PRESTRICTED, status: "active", membershipRole: "operator", restricted: true },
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
    linkId = `link-${randomUUID()}`;
    await db.execute(sql.raw(`INSERT INTO "${NS}".links VALUES ('${linkId}', '${P}', '${H}', true, true, 'active')`));
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("shows nothing to a partner before a share, and refuses a share with an unlinked company", async () => {
    const board = await makeBoard();
    await expectDenied(PUSER, board.id);
    const res = await share(board.id, Z);
    expect(res.status).toBe(422);
    expect((await request(app).get(`/api/companies/${P}/planning-canvases/shared-with-us`).set(as(PUSER))).body).toEqual([]);
  });

  it("only the owner, signed in, widens: a host member with edit cannot share", async () => {
    const board = await makeBoard({ scope: "company", memberAccess: "edit" });
    const res = await request(app).put(`${boardUrl(board.id)}/partner-shares/${P}`).set(as(HMEMBER)).send({ access: "view" });
    expect(res.status).toBe(403);
    expect(await db.select().from(planningCanvasPartnerShares).where(eq(planningCanvasPartnerShares.boardId, board.id))).toEqual([]);
  });

  it("a shared board reads redacted for the partner, and lists under shared-with-us", async () => {
    const [project] = await db.insert(projects).values({ companyId: H, name: "Internal project", privacyOwnerUserId: OWNER }).returning();
    const board = await makeBoard({ scope: "project", projectId: project!.id, memberAccess: "edit" });
    const [issue] = await db.insert(issues).values({ companyId: H, title: "Internal pricing task", status: "todo", createdByUserId: OWNER }).returning();
    const base = { companyId: H, boardId: board.id, itemType: "node" as const, revision: 1 };
    const geo = { x: 0, y: 0, width: 100, height: 80, zIndex: 1, color: "yellow" };
    await db.insert(planningCanvasItems).values([
      { ...base, itemKey: "sticky", kind: "sticky", updatedByUserId: OWNER, data: { ...geo, kind: "sticky", title: "Shared plan", content: "Launch in May" } as never },
      { ...base, itemKey: "future", kind: "hologram" as never, data: { ...geo, kind: "hologram", title: "Future secret", content: "", data: { budget: "R1.2m margin" } } as never },
      { ...base, itemKey: "issue", kind: "issue", updatedByAgentId: agentH, data: { ...geo, kind: "issue", title: "Internal pricing task", content: "margin 40%", ref: { id: issue!.id } } as never },
      { ...base, itemKey: "crm", kind: "embed", data: { ...geo, kind: "embed", title: "", content: "", data: { plugin: "partnersinbiz.crm", type: "note", props: { body: "private note" } } } as never },
    ]);
    expect((await share(board.id)).status).toBe(200);

    const res = await request(app).get(boardUrl(board.id)).set(as(PUSER));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ access: "view", partnerView: true, createdByAgentId: null, userId: null, projectId: null });
    const text = JSON.stringify(res.body);
    const secrets = ["Internal pricing task", "margin 40%", "private note", "Future secret", "R1.2m margin", agentH, OWNER, project!.id, issue!.id];
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(text).toContain("Launch in May");
    const filtered = JSON.stringify((await request(app).get(`${boardUrl(board.id)}?keys=sticky,issue,future`).set(as(PUSER))).body);
    for (const secret of secrets) expect(filtered).not.toContain(secret);
    expect(text).toContain("Launch in May");
    expect(res.body.data.refs?.[issue!.id] ?? { hidden: true }).toEqual({ hidden: true });

    const search = await request(app).get(`${boardUrl(board.id)}?q=pricing`).set(as(PUSER));
    expect(search.body.items).toEqual([]);
    const markdown = await request(app).get(`${boardUrl(board.id)}?format=markdown`).set(as(PUSER));
    expect(markdown.text).not.toContain("Internal pricing task");

    // The host still reads everything.
    expect(JSON.stringify((await request(app).get(boardUrl(board.id)).set(as(OWNER))).body)).toContain("Internal pricing task");

    const list = await request(app).get(`/api/companies/${P}/planning-canvases/shared-with-us`).set(as(PUSER));
    expect(list.body).toEqual([expect.objectContaining({ id: board.id, companyId: H, companyName: "Host", access: "view" })]);
    const log = await db.select().from(activityLog).where(and(eq(activityLog.entityId, board.id), eq(activityLog.action, "planning_canvas.partner_share_updated")));
    expect(log).toHaveLength(1);
  });

  it("every route that did not opt in answers a partner the unknown-id 404, even with edit", async () => {
    const board = await makeBoard();
    expect((await share(board.id, P, "edit")).status).toBe(200);
    expect((await request(app).get(boardUrl(board.id)).set(as(PUSER))).body.access).toBe("edit");
    const missing = await request(app).post(`${boardUrl(randomUUID())}/ops`).set(as(PUSER)).send({ ops: [] });
    // Ops and comments opt in since M5b (PAR-16424); see planning-canvas-partner-writes.test.ts.
    const routes: Array<[string, string, unknown?]> = [
      ["post", "/import", { format: "markdown", source: "# x" }], ["patch", "", { title: "x" }], ["delete", ""], ["post", "/archive"],
      ["patch", "/sharing", { scope: "personal" }], ["get", "/partner-shares"], ["put", `/partner-shares/${P}`, { access: "edit" }],
      ["post", "/chat", { agentId: agentH, body: "hi", clientRequestId: "r" }], ["get", "/refs"], ["post", "/query", { kind: "issues", filter: {}, limit: 5 }],
      ["post", "/handoff", { keys: ["n"], mode: "single", idempotencyKey: "k" }], ["post", "/unfurl", { nodeId: "n" }],
      ["get", `/agents/${agentH}/read-actions`], ["post", "/items/n/refresh", { clientRequestId: "r" }],
    ];
    for (const [method, suffix, body] of routes) {
      const req = (request(app) as unknown as Record<string, (url: string) => request.Test>)[method]!(`${boardUrl(board.id)}${suffix}`).set(as(PUSER));
      const res = body === undefined ? await req : await req.send(body as object);
      expect(res.status, `${method} ${suffix}`).toBe(404);
      expect(res.body, `${method} ${suffix}`).toEqual(missing.body);
    }
    expect((await request(app).get(`/api/companies/${H}/planning-canvases`).set(as(PUSER))).status).toBe(404);
  });

  it("denies the unlinked company, a restricted partner member, an archived board and a host board under the partner's path", async () => {
    const board = await makeBoard();
    expect((await share(board.id)).status).toBe(200);
    await expectDenied(ZUSER, board.id);
    await expectDenied(PRESTRICTED, board.id);
    const wrongPath = await request(app).get(boardUrl(board.id, P)).set(as(PUSER));
    expect(wrongPath.status).toBe(404);
    await db.update(planningCanvases).set({ archivedAt: new Date() }).where(eq(planningCanvases.id, board.id));
    await expectDenied(PUSER, board.id);
    const listed = (await request(app).get(`/api/companies/${P}/planning-canvases/shared-with-us`).set(as(PUSER))).body as Array<{ id: string }>;
    expect(listed.map((row) => row.id)).not.toContain(board.id);
    expect((await request(app).get(`/api/companies/${P}/planning-canvases/shared-with-us`).set(as(PRESTRICTED))).body).toEqual([]);
    expect((await request(app).get(`/api/companies/${P}/planning-canvases/shared-with-us`).set(as(ZUSER))).status).toBe(404);
  });

  it("caps a partner viewer at view", async () => {
    const board = await makeBoard();
    expect((await share(board.id, P, "edit")).status).toBe(200);
    expect((await request(app).get(boardUrl(board.id)).set(as(PVIEWER))).body.access).toBe("view");
  });

  it("revoking the share, the link, or switching the plugin off cuts access on the next request", async () => {
    const board = await makeBoard();
    expect((await share(board.id)).status).toBe(200);
    expect((await request(app).get(boardUrl(board.id)).set(as(PUSER))).status).toBe(200);

    await setLink("pending");
    await expectDenied(PUSER, board.id);
    const shares = await request(app).get(`${boardUrl(board.id)}/partner-shares`).set(as(OWNER));
    expect(shares.body).toMatchObject({ shares: [{ partnerCompanyId: P, linkActive: false }], candidates: [] });
    await setLink("active");
    expect((await request(app).get(boardUrl(board.id)).set(as(PUSER))).status).toBe(200);

    const [setting] = await db.insert(pluginCompanySettings).values({ companyId: H, pluginId, enabled: false }).returning();
    await expectDenied(PUSER, board.id);
    await db.delete(pluginCompanySettings).where(eq(pluginCompanySettings.id, setting!.id));

    // An unreadable links table (namespace gone) fails closed, then access comes back.
    await db.update(pluginDatabaseNamespaces).set({ namespaceName: `${NS}_missing` }).where(eq(pluginDatabaseNamespaces.pluginId, pluginId));
    await expectDenied(PUSER, board.id);
    const sharedList = async () =>
      ((await request(app).get(`/api/companies/${P}/planning-canvases/shared-with-us`).set(as(PUSER))).body as Array<{ id: string }>).map((row) => row.id);
    expect(await sharedList()).not.toContain(board.id);
    expect((await share(board.id, P, "comment")).status).toBe(422);
    expect((await request(app).get(`${boardUrl(board.id)}/partner-shares`).set(as(OWNER))).body.candidates).toEqual([]);
    await db.update(pluginDatabaseNamespaces).set({ namespaceName: NS }).where(eq(pluginDatabaseNamespaces.pluginId, pluginId));
    expect((await request(app).get(boardUrl(board.id)).set(as(PUSER))).status).toBe(200);
    expect(await sharedList()).toContain(board.id);

    const revoked = await request(app).delete(`${boardUrl(board.id)}/partner-shares/${P}`).set(as(OWNER));
    expect(revoked.status).toBe(200);
    await expectDenied(PUSER, board.id);
    expect((await request(app).delete(`${boardUrl(board.id)}/partner-shares/${P}`).set(as(OWNER))).status).toBe(404);
  });
});

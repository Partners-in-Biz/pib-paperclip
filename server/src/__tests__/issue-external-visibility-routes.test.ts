import { createHash, randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agentApiKeys,
  agents,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  issueComments,
  issueExternalShares,
  issues,
  projects,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { assertExternalMarkingPerson, issueExternalVisibilityRoutes } from "../routes/issue-external-visibility.js";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { MEMBER_RESTRICTION_ROUTE_TABLE } from "../services/member-restriction/route-table.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * M4 stage 2 (PAR-16429; plan PAR-16416 5.3, Q13, section 8 row 2): host
 * people mark tasks and comments shared; marking stores the shared copy the
 * partner will read; marks reset when the task moves or turns private. Through
 * the real `actorMiddleware`, route guard and issue routes on embedded Postgres.
 */

const support = await getEmbeddedPostgresTestSupport();
const JWT_SECRET = "issue-external-visibility-test-secret";

describe("issue external visibility database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("host marking of tasks and comments (M4 B2)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let H = "", P = "", agentH = "";
  const project = { open: "", other: "", priv: "" };

  const u = (name: string) => `${name}-${randomUUID()}`;
  const OWNER = u("owner"), OPERATOR = u("operator"), VIEWER = u("viewer"), RESTRICTED = u("restricted");

  type Headers = Record<string, string>;
  const as = (userId: string): Headers => ({ "x-test-session": userId, origin: "http://localhost" });
  const bearer = (token: string): Headers => ({ authorization: ["Bearer", token].join(" ") });
  async function agentKey() {
    const token = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId: H, agentId: agentH, responsibleUserId: OWNER, name: "test",
      keyHash: createHash("sha256").update(token).digest("hex") });
    return bearer(token);
  }
  const runJwt = () => bearer(createLocalAgentJwt(agentH, H, "process", randomUUID(), OWNER)!);
  async function boardKey(userId: string) {
    const token = `pcp_${randomUUID()}`;
    await db.insert(boardApiKeys).values({ userId, name: "test", keyHash: createHash("sha256").update(token).digest("hex") });
    return bearer(token);
  }

  async function task(values: Partial<typeof issues.$inferInsert> = {}) {
    const [row] = await db.insert(issues).values({
      companyId: H, projectId: project.open, title: `Task ${randomUUID().slice(0, 6)}`, description: "First text",
      status: "backlog", createdByUserId: OWNER, ...values,
    }).returning();
    return row!;
  }
  async function comment(issueId: string, values: Partial<typeof issueComments.$inferInsert> = {}) {
    const [row] = await db.insert(issueComments).values({ companyId: H, issueId, authorType: "user", authorUserId: OWNER, body: "A comment", ...values }).returning();
    return row!;
  }
  const markTask = (id: string, headers: Headers, externalVisibility: string) =>
    request(app).put(`/api/issues/${id}/external-visibility`).set(headers).send({ externalVisibility });
  const markComment = (id: string, commentId: string, headers: Headers, visibility: string) =>
    request(app).put(`/api/issues/${id}/comments/${commentId}/visibility`).set(headers).send({ visibility });
  const createComment = (id: string, headers: Headers, body: Record<string, unknown>) =>
    request(app).post(`/api/issues/${id}/comments`).set(headers).send(body);
  const shareRow = async (issueId: string) =>
    (await db.select().from(issueExternalShares).where(eq(issueExternalShares.issueId, issueId)))[0] ?? null;
  const issueRow = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
  const commentRow = async (id: string) => (await db.select().from(issueComments).where(eq(issueComments.id, id)))[0]!;
  const activities = (issueId: string, action: string) =>
    db.select().from(activityLog).where(and(eq(activityLog.entityId, issueId), eq(activityLog.action, action)));

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", JWT_SECRET);
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-external-visibility-");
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
    api.use(issueExternalVisibilityRoutes(db));
    api.use(issueRoutes(db, {} as never));
    app.use("/api", api);
    app.use(errorHandler);

    const [h, p] = await db.insert(companies).values([
      { name: "Host", issuePrefix: `H${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce", defaultResponsibleUserId: OWNER },
      { name: "Partner Co", issuePrefix: `P${randomUUID().slice(0, 6).toUpperCase()}` },
    ]).returning();
    H = h!.id; P = p!.id;
    const now = new Date();
    await db.insert(authUsers).values([OWNER, OPERATOR, VIEWER, RESTRICTED].map((id) =>
      ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    const member = (principalId: string, membershipRole: string, restricted = false) =>
      ({ companyId: H, principalType: "user", principalId, status: "active", membershipRole, restricted });
    await db.insert(companyMemberships).values([
      member(OWNER, "owner"), member(OPERATOR, "operator"), member(VIEWER, "viewer"), member(RESTRICTED, "operator", true),
    ]);
    const [agent] = await db.insert(agents).values({ companyId: H, name: "Host agent", role: "engineer", adapterType: "process", status: "idle" }).returning();
    agentH = agent!.id;
    const rows = await db.insert(projects).values([
      { companyId: H, name: "Open project" },
      { companyId: H, name: "Other project" },
      { companyId: H, name: "Private project", visibility: "private" },
    ]).returning();
    [project.open, project.other, project.priv] = rows.map((row) => row.id) as [string, string, string];
  }, 120_000);

  beforeEach(async () => {
    await db.update(companies).set({ memberRestrictionMode: "enforce" }).where(eq(companies.id, H));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("both PUT routes have a closed row in the member-restriction route table", () => {
    for (const [method, path] of [["PUT", "/api/issues/:id/external-visibility"], ["PUT", "/api/issues/:id/comments/:commentId/visibility"]]) {
      expect(MEMBER_RESTRICTION_ROUTE_TABLE.find((r) => r.method === method && r.path === path), path).toMatchObject({ class: "closed" });
    }
  });

  it("shared stores the shared copy and the mark; shared again updates the copy; internal deletes it; each change is logged", async () => {
    const t = await task();
    const shared = await markTask(t.id, as(OPERATOR), "shared");
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    expect(shared.body).toMatchObject({ issueId: t.id, externalVisibility: "shared",
      sharedCopy: { title: t.title, description: "First text", differsFromTask: false } });
    expect(await shareRow(t.id)).toMatchObject({ companyId: H, projectId: project.open, sharedTitle: t.title,
      sharedDescription: "First text", sharedByUserId: OPERATOR, proposedByCompanyId: null });
    expect((await issueRow(t.id)).externalVisibility).toBe("shared");
    expect(await activities(t.id, "issue.external_visibility_changed")).toEqual([
      expect.objectContaining({ companyId: H, actorType: "user", actorId: OPERATOR,
        details: expect.objectContaining({ old: "internal", new: "shared", projectId: project.open }) }),
    ]);

    await db.update(issues).set({ title: "Second title", description: "Second text" }).where(eq(issues.id, t.id));
    const updated = await markTask(t.id, as(OWNER), "shared");
    expect(updated.body.sharedCopy).toMatchObject({ title: "Second title", description: "Second text", differsFromTask: false });
    expect(await shareRow(t.id)).toMatchObject({ sharedTitle: "Second title", sharedDescription: "Second text", sharedByUserId: OWNER });
    expect(await activities(t.id, "issue.shared_copy_updated")).toEqual([
      expect.objectContaining({ actorId: OWNER, details: expect.objectContaining({
        old: expect.objectContaining({ title: t.title }), new: expect.objectContaining({ title: "Second title" }), descriptionChanged: true }) }),
    ]);

    const internal = await markTask(t.id, await boardKey(OWNER), "internal");
    expect(internal.status, JSON.stringify(internal.body)).toBe(200);
    expect(internal.body).toEqual({ issueId: t.id, externalVisibility: "internal", sharedCopy: null });
    expect(await shareRow(t.id)).toBeNull();
    expect((await issueRow(t.id)).externalVisibility).toBe("internal");
    expect((await activities(t.id, "issue.external_visibility_changed")).map((a) => (a.details as { new: string }).new).sort())
      .toEqual(["internal", "shared"]);
    expect((await markTask(t.id, as(OWNER), "public")).status).toBe(400);
  });

  it("an agent's edit of a shared task leaves the shared copy unchanged; a person's re-PUT updates it", async () => {
    const t = await task({ assigneeAgentId: agentH });
    await markTask(t.id, as(OWNER), "shared");
    const before = await shareRow(t.id);
    // The assignee agent edits title and description (the service the PATCH route calls; an agent's
    // HTTP write needs a live heartbeat run, which is beside the point here).
    await issueService(db).update(t.id, { title: "Agent title", description: "Agent text", actorAgentId: agentH });
    expect((await issueRow(t.id)).title).toBe("Agent title");
    expect(await shareRow(t.id)).toEqual(before);
    const read = await request(app).get(`/api/issues/${t.id}`).set(as(OWNER));
    expect(read.body).toMatchObject({ externalVisibility: "shared",
      sharedCopy: { title: t.title, description: "First text", differsFromTask: true } });
    expect(read.body.externalAuthor).toBeUndefined();

    await markTask(t.id, as(OWNER), "shared");
    expect(await shareRow(t.id)).toMatchObject({ sharedTitle: "Agent title", sharedDescription: "Agent text" });
    const after = await request(app).get(`/api/issues/${t.id}?view=core`).set(as(OWNER));
    expect(after.body.sharedCopy).toMatchObject({ title: "Agent title", differsFromTask: false });
  });

  it("agent key, run JWT (an agent acting for a person), viewer and no credentials are refused; agent comments are stored internal", async () => {
    const t = await task();
    const c = await comment(t.id);
    const refused: Array<[string, Headers, number]> = [
      ["agent key", await agentKey(), 403], ["run JWT", runJwt(), 403], ["viewer", as(VIEWER), 403],
    ];
    const MARKING_REFUSED = "Only a signed-in member who is not a viewer may share tasks and comments with partners";
    for (const [who, headers, status] of refused) {
      for (const [route, res] of [
        ["task", await markTask(t.id, headers, "shared")],
        ["comment", await markComment(t.id, c.id, headers, "shared")],
        ["comment create", await createComment(t.id, headers, { body: `From ${who}`, visibility: "shared" })],
      ] as const) {
        // A viewer may already be stopped by the read-only gate of every write; agents reach the handler's refusal.
        const error = who === "viewer" ? res.body.error : MARKING_REFUSED;
        expect({ who, route, status: res.status, error: res.body.error }).toEqual({ who, route, status, error });
      }
    }
    // No credentials: the existing answer of the issue routes (no company access, the task is not found).
    for (const res of [await markTask(t.id, {}, "shared"), await markComment(t.id, c.id, {}, "shared"),
      await createComment(t.id, {}, { body: "Anonymous", visibility: "shared" })]) {
      expect([401, 404]).toContain(res.status);
    }
    expect(await shareRow(t.id)).toBeNull();
    expect(await commentRow(c.id)).toMatchObject({ visibility: "internal", externalSharedProjectId: null });
    expect((await db.select().from(issueComments).where(eq(issueComments.issueId, t.id))).length).toBe(1);

    // An agent's comment is stored internal even when a caller asks the service for shared.
    const direct = await issueService(db).addComment(t.id, "Agent direct", { agentId: agentH }, { externalSharedProjectId: project.open });
    expect(await commentRow(direct.id)).toMatchObject({ visibility: "internal", externalSharedProjectId: null });
  });

  it("only a session or board-key person passes the marking check, even with an owner's user id", async () => {
    const check = (actor: Record<string, unknown>) =>
      assertExternalMarkingPerson(db, { actor: { companyIds: [H], ...actor } } as unknown as Request, H);
    await expect(check({ type: "board", userId: OWNER, source: "session" })).resolves.toBe(OWNER);
    await expect(check({ type: "board", userId: OWNER, source: "board_key" })).resolves.toBe(OWNER);
    for (const actor of [
      { type: "board", userId: OWNER, source: "mcp_oauth" },
      { type: "board", userId: OWNER, source: "local_implicit" },
      { type: "board", userId: OWNER, source: "cloud_tenant" },
      { type: "agent", userId: OWNER, agentId: agentH, source: "agent_jwt" },
      { type: "board", userId: OWNER, source: "session", memberRestrictedCompanyIds: [H] },
    ]) {
      await expect(check(actor), JSON.stringify(actor)).rejects.toMatchObject({ status: 403 });
    }
  });

  describe("a restricted member is refused by the handler in every mode", () => {
    const modes = ["enforce", "report", "off"] as const;
    const routes = ["task PUT", "comment PUT", "comment create"] as const;
    it.each(modes.flatMap((mode) => routes.map((route) => [mode, route] as const)))("%s mode: %s", async (mode, route) => {
      await db.update(companies).set({ memberRestrictionMode: mode }).where(eq(companies.id, H));
      const t = await task({ createdByUserId: RESTRICTED, responsibleUserId: RESTRICTED });
      const c = await comment(t.id);
      const res = route === "task PUT" ? await markTask(t.id, as(RESTRICTED), "shared")
        : route === "comment PUT" ? await markComment(t.id, c.id, as(RESTRICTED), "shared")
          : await createComment(t.id, as(RESTRICTED), { body: "Restricted", visibility: "shared" });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(await shareRow(t.id)).toBeNull();
      expect((await issueRow(t.id)).externalVisibility).toBe("internal");
      expect(await db.select().from(issueComments).where(and(eq(issueComments.issueId, t.id), eq(issueComments.visibility, "shared")))).toEqual([]);
    });
  });

  it("a private task, a private ancestor, a private project, a chat and a task with no project answer 422 on every route", async () => {
    const privateParent = await task({ visibility: "private" });
    const cases = {
      "private task": await task({ visibility: "private" }),
      "private ancestor": await task({ parentId: privateParent.id, privacyParentIssueId: privateParent.id }),
      "private project": await task({ projectId: project.priv }),
      chat: await task({ projectId: null, visibility: "private", conversationAgentId: agentH, conversationUserId: OWNER,
        conversationState: "active", assigneeAgentId: agentH, responsibleUserId: OWNER }),
      "no project": await task({ projectId: null }),
    };
    for (const [name, t] of Object.entries(cases)) {
      const c = await comment(t.id);
      const results = [
        await markTask(t.id, as(OWNER), "shared"),
        await markComment(t.id, c.id, as(OWNER), "shared"),
        await createComment(t.id, as(OWNER), { body: "Shared?", visibility: "shared", clientRequestId: randomUUID() }),
      ];
      expect({ name, statuses: results.map((r) => r.status) }).toEqual({ name, statuses: [422, 422, 422] });
      expect(await shareRow(t.id)).toBeNull();
      expect(await db.select().from(issueComments).where(and(eq(issueComments.issueId, t.id), eq(issueComments.visibility, "shared")))).toEqual([]);
    }
  });

  it("comment PUT and comment create with shared store the task's current project; internal clears it", async () => {
    const t = await task();
    const c = await comment(t.id, { authorType: "agent", authorUserId: null, authorAgentId: agentH });
    const marked = await markComment(t.id, c.id, as(OPERATOR), "shared");
    expect(marked.status, JSON.stringify(marked.body)).toBe(200);
    expect(marked.body).toEqual({ commentId: c.id, issueId: t.id, visibility: "shared", externalSharedProjectId: project.open });
    expect(await commentRow(c.id)).toMatchObject({ visibility: "shared", externalSharedProjectId: project.open });
    expect(await activities(t.id, "issue.comment_visibility_changed")).toEqual([
      expect.objectContaining({ actorId: OPERATOR, details: expect.objectContaining({ commentId: c.id, old: "internal", new: "shared" }) }),
    ]);

    const created = await createComment(t.id, as(OWNER), { body: "For partners", visibility: "shared" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ visibility: "shared" });
    expect(await commentRow(created.body.id)).toMatchObject({ visibility: "shared", externalSharedProjectId: project.open });
    const [added] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, t.id), eq(activityLog.action, "issue.comment_added")));
    expect(added?.details).toMatchObject({ commentId: created.body.id, visibility: "shared", externalSharedProjectId: project.open });

    const plain = await createComment(t.id, as(OWNER), { body: "Internal by default" });
    expect(await commentRow(plain.body.id)).toMatchObject({ visibility: "internal", externalSharedProjectId: null });

    expect((await markComment(t.id, c.id, as(OWNER), "internal")).body).toMatchObject({ visibility: "internal", externalSharedProjectId: null });
    expect(await commentRow(c.id)).toMatchObject({ visibility: "internal", externalSharedProjectId: null });

    const list = await request(app).get(`/api/issues/${t.id}/comments`).set(as(OWNER));
    const byId = new Map((list.body as Array<{ id: string; visibility: string }>).map((row) => [row.id, row.visibility]));
    expect([byId.get(c.id), byId.get(created.body.id), byId.get(plain.body.id)]).toEqual(["internal", "shared", "internal"]);

    // A comment of another task, or an unknown id, through this task's path: 404, nothing changed.
    const other = await task();
    const foreign = await comment(other.id);
    expect((await markComment(t.id, foreign.id, as(OWNER), "shared")).status).toBe(404);
    expect((await markComment(t.id, "not-a-uuid", as(OWNER), "shared")).status).toBe(404);
    expect(await commentRow(foreign.id)).toMatchObject({ visibility: "internal" });
  });

  async function sharedTaskWithComments() {
    return sharedTaskWithCommentsUnder(null);
  }
  async function sharedTaskWithCommentsUnder(parentId: string | null) {
    const t = await task({ parentId });
    const c = await comment(t.id);
    await markTask(t.id, as(OWNER), "shared");
    await markComment(t.id, c.id, as(OWNER), "shared");
    return { t, c };
  }
  async function expectReset(t: { id: string }, c: { id: string }, reason: string) {
    expect((await issueRow(t.id)).externalVisibility).toBe("internal");
    expect(await commentRow(c.id)).toMatchObject({ visibility: "internal", externalSharedProjectId: null });
    expect(await shareRow(t.id)).toBeNull();
    expect(await activities(t.id, "issue.external_visibility_reset")).toEqual([
      expect.objectContaining({ actorId: OWNER, details: expect.objectContaining({ reason, old: "shared", new: "internal", sharedCopyRemoved: true, commentsReset: 1 }) }),
    ]);
  }

  it("a move to another project resets the task and its comments to internal and deletes the shared copy", async () => {
    const { t, c } = await sharedTaskWithComments();
    const res = await request(app).patch(`/api/issues/${t.id}`).set(as(OWNER)).send({ projectId: project.other });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.externalVisibility).toBe("internal");
    await expectReset(t, c, "project_changed");
  });

  it("making a task private, explicitly or by moving it into a private project, resets it", async () => {
    const explicit = await sharedTaskWithComments();
    const res = await request(app).patch(`/api/issues/${explicit.t.id}`).set(as(OWNER)).send({ visibility: "private" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await expectReset(explicit.t, explicit.c, "made_private");

    // Forced private: a move into a private project (the owner is no member of it, so through the service).
    const forced = await sharedTaskWithComments();
    await issueService(db).update(forced.t.id, { projectId: project.priv, actorUserId: OWNER });
    expect((await issueRow(forced.t.id)).visibility).toBe("private");
    await expectReset(forced.t, forced.c, "project_changed");
  });

  it("making a parent private resets its shared sub-task too", async () => {
    const parent = await task();
    const { t: child, c } = await sharedTaskWithCommentsUnder(parent.id);
    const res = await request(app).patch(`/api/issues/${parent.id}`).set(as(OWNER)).send({ visibility: "private" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await issueRow(child.id)).visibility).toBe("private");
    await expectReset(child, c, "made_private");
  });

  it("a reset rolls back with the update that failed", async () => {
    const { t, c } = await sharedTaskWithComments();
    const svc = issueService(db);
    await expect(db.transaction(async (tx) => {
      await svc.update(t.id, { projectId: project.other }, tx);
      throw new Error("abort");
    })).rejects.toThrow("abort");
    expect(await shareRow(t.id)).not.toBeNull();
    expect(await commentRow(c.id)).toMatchObject({ visibility: "shared", externalSharedProjectId: project.open });
  });

  it("create stores internal under a private parent or project; sub-tasks do not inherit shared", async () => {
    const svc = issueService(db);
    const privateParent = await task({ visibility: "private", responsibleUserId: OWNER });
    const underPrivate = await svc.create(H, { title: "Under private", parentId: privateParent.id, projectId: project.open,
      externalVisibility: "shared", createdByUserId: OWNER } as never);
    expect(underPrivate).toMatchObject({ visibility: "private", externalVisibility: "internal" });
    const inPrivateProject = await svc.create(H, { title: "In private project", projectId: project.priv,
      externalVisibility: "shared", createdByUserId: OWNER } as never);
    expect(inPrivateProject).toMatchObject({ externalVisibility: "internal" });
    const openShared = await svc.create(H, { title: "Open", projectId: project.open, externalVisibility: "shared", createdByUserId: OWNER } as never);
    expect(openShared).toMatchObject({ externalVisibility: "shared" });

    const { t } = await sharedTaskWithComments();
    const child = await request(app).post(`/api/companies/${H}/issues`).set(as(OWNER))
      .send({ title: "Child of a shared task", parentId: t.id, projectId: project.open });
    expect(child.status, JSON.stringify(child.body)).toBe(201);
    expect((await issueRow(child.body.id)).externalVisibility).toBe("internal");
    expect(await shareRow(child.body.id)).toBeNull();
  });

  it("host reads carry the new fields; host lists return the same rows before and after marking", async () => {
    const listIds = async () => {
      const res = await request(app).get(`/api/companies/${H}/issues?projectId=${project.open}`).set(as(OWNER));
      expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
      return (res.body as Array<{ id: string }>).map((row) => row.id).sort();
    };
    const t = await task();
    const before = await listIds();
    await markTask(t.id, as(OWNER), "shared");
    expect(await listIds()).toEqual(before);
    const listed = (await request(app).get(`/api/companies/${H}/issues?projectId=${project.open}`).set(as(OWNER))).body
      .find((row: { id: string }) => row.id === t.id);
    expect(listed.externalVisibility).toBe("shared");

    const plain = await request(app).get(`/api/issues/${(await task()).id}`).set(as(OWNER));
    expect(plain.body).toMatchObject({ externalVisibility: "internal", sharedCopy: null });

    await db.update(issueExternalShares).set({ proposedByCompanyId: P }).where(eq(issueExternalShares.issueId, t.id));
    const proposed = await request(app).get(`/api/issues/${t.id}`).set(as(OWNER));
    expect(proposed.body.externalAuthor).toEqual({ companyId: P, companyName: "Partner Co" });
    // Update shared copy keeps where the task came from.
    await markTask(t.id, as(OWNER), "shared");
    expect(await shareRow(t.id)).toMatchObject({ proposedByCompanyId: P });

    // A copy left for another project (a writer that skipped the reset) is not shown as the shared copy.
    await db.execute(sql`UPDATE issues SET project_id = ${project.other} WHERE id = ${t.id}`);
    expect((await request(app).get(`/api/issues/${t.id}`).set(as(OWNER))).body.sharedCopy).toBeNull();
  });
});

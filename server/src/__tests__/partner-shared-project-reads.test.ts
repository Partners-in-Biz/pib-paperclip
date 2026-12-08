import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agentApiKeys,
  agents,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  instanceUserRoles,
  issueComments,
  issueExternalShares,
  issues,
  pluginCompanySettings,
  pluginDatabaseNamespaces,
  plugins,
  projectPartnerShares,
  projects,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { issueExternalVisibilityRoutes } from "../routes/issue-external-visibility.js";
import { issueRoutes } from "../routes/issues.js";
import { partnerSharedProjectReadRoutes } from "../routes/partner-shared-project-reads.js";
import { canActorReadIssuePrivacy } from "../services/authorization.js";
import { issueService } from "../services/issues.js";
import { MEMBER_RESTRICTION_ROUTE_TABLE } from "../services/member-restriction/route-table.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { PARTNERS_PLUGIN_KEY } from "../services/partner-links.js";
import { endProjectPartnerShare } from "../services/project-partner-shares.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * M4 stage 3 (PAR-16431; plan PAR-16416 5.2, 5.4, section 6, section 8 row 3):
 * the partner read surface. Through the real `actorMiddleware`, route guard,
 * issue routes and host marking routes on embedded Postgres. Every refusal is
 * the one 404 body, byte for byte the answer for a random id.
 */

const support = await getEmbeddedPostgresTestSupport();
const NS = `plugin_partners_reads_${randomUUID().slice(0, 8)}`;
const JWT_SECRET = "partner-shared-project-reads-test-secret";
const REFUSAL = { error: "Shared project not found" };

describe("partner shared project reads database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("partner read surface of a shared project (M4 B3)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let switchMode: "on" | "off" | "throw" = "on";
  let H = "", P = "", Q = "", Z = "", linkP = "", linkQ = "", pluginId = "", agentH = "", agentP = "";
  const project = { open: "", other: "" };
  let shareP = "", shareQ = "";

  const u = (name: string) => `${name}-${randomUUID()}`;
  const HOWNER = u("howner"), HOPERATOR = u("hoperator"), POWNER = u("powner"), PVIEWER = u("pviewer"),
    PRESTRICTED = u("prestricted"), QOWNER = u("qowner"), BOTH = u("both"), ADMIN = u("instance-admin");

  type Headers = Record<string, string>;
  const as = (userId: string): Headers => ({ "x-test-session": userId, origin: "http://localhost" });
  const bearer = (token: string): Headers => ({ authorization: ["Bearer", token].join(" ") });
  async function agentKey(companyId: string, agentId: string, person: string) {
    const token = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId, agentId, responsibleUserId: person, name: "test", keyHash: createHash("sha256").update(token).digest("hex") });
    return bearer(token);
  }
  const runJwt = (companyId: string, agentId: string, person: string) =>
    bearer(createLocalAgentJwt(agentId, companyId, "process", randomUUID(), person)!);
  async function boardKey(userId: string) {
    const token = `pcp_${randomUUID()}`;
    await db.insert(boardApiKeys).values({ userId, name: "test", keyHash: createHash("sha256").update(token).digest("hex") });
    return bearer(token);
  }

  const base = (shareId = shareP, companyId = P) => `/api/companies/${companyId}/shared-projects/${shareId}`;
  /** The four read routes for a task. */
  const urls = (issueId: string, shareId = shareP, companyId = P) => [
    base(shareId, companyId),
    `${base(shareId, companyId)}/issues`,
    `${base(shareId, companyId)}/issues/${issueId}`,
    `${base(shareId, companyId)}/issues/${issueId}/comments`,
  ];
  const get = (url: string, headers: Headers, on: express.Express = app) => request(on).get(url).set(headers);

  async function task(values: Partial<typeof issues.$inferInsert> = {}) {
    const [row] = await db.insert(issues).values({
      companyId: H, projectId: project.open, title: `Live title ${randomUUID().slice(0, 6)}`, description: "Live text",
      status: "todo", createdByUserId: HOWNER, ...values,
    }).returning();
    return row!;
  }
  /** A task marked shared in `projectId` (default: its own) with the shared copy `title`. */
  async function sharedTask(values: Partial<typeof issues.$inferInsert> = {}, copy: Partial<typeof issueExternalShares.$inferInsert> = {}) {
    const row = await task({ externalVisibility: "shared", ...values });
    await db.insert(issueExternalShares).values({
      issueId: row.id, companyId: H, projectId: row.projectId!, sharedTitle: `Shared title ${randomUUID().slice(0, 6)}`,
      sharedDescription: "Shared text", sharedByUserId: HOWNER, ...copy,
    });
    return row;
  }
  async function comment(issueId: string, values: Partial<typeof issueComments.$inferInsert> = {}) {
    const [row] = await db.insert(issueComments).values({
      companyId: H, issueId, authorType: "user", authorUserId: HOWNER, body: `Comment ${randomUUID().slice(0, 6)}`, ...values,
    }).returning();
    return row!;
  }
  const sharedComment = (issueId: string, values: Partial<typeof issueComments.$inferInsert> = {}) =>
    comment(issueId, { visibility: "shared", externalSharedProjectId: project.open, ...values });
  const ids = (body: { items: Array<{ id: string }> }) => body.items.map((item) => item.id);

  async function setLink(id: string, status: "active" | "pending") {
    await db.execute(sql.raw(`UPDATE "${NS}".links SET status = '${status}' WHERE id = '${id}'`));
  }
  async function pluginOff(companyId: string, off: boolean) {
    await db.delete(pluginCompanySettings).where(eq(pluginCompanySettings.companyId, companyId));
    if (off) await db.insert(pluginCompanySettings).values({ pluginId, companyId, enabled: false });
  }

  function testApp(actor?: Partial<Request["actor"]>, deploymentMode: "authenticated" | "local_trusted" = "authenticated") {
    const next = express();
    next.use(express.json());
    next.use(actorMiddleware(db, {
      deploymentMode,
      resolveSession: async (req) => {
        const userId = req.header("x-test-session");
        return userId ? ({ session: { id: `session-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never) : null;
      },
    }));
    // Actor kinds the test cannot sign in as (MCP OAuth, cloud): set after the real middleware.
    if (actor) next.use((req, _res, done) => { req.actor = actor as Request["actor"]; done(); });
    const api = express.Router();
    api.use(memberRestrictionRouteGuard(db));
    api.use(partnerSharedProjectReadRoutes(db, {
      enabled: () => {
        if (switchMode === "throw") throw new Error("switch unreadable");
        return switchMode === "on";
      },
    }));
    api.use(issueExternalVisibilityRoutes(db));
    api.use(issueRoutes(db, {} as never));
    next.use("/api", api);
    next.use(errorHandler);
    return next;
  }

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", JWT_SECRET);
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-partner-reads-");
    db = createDb(tempDb.connectionString);
    app = testApp();

    const [h, p, q, z] = await db.insert(companies).values([
      { name: "Host Co", issuePrefix: `H${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce", defaultResponsibleUserId: HOWNER },
      { name: "Partner Co", issuePrefix: `P${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" },
      { name: "Second Partner", issuePrefix: `Q${randomUUID().slice(0, 6).toUpperCase()}` },
      { name: "Unrelated", issuePrefix: `Z${randomUUID().slice(0, 6).toUpperCase()}` },
    ]).returning();
    H = h!.id; P = p!.id; Q = q!.id; Z = z!.id;
    const now = new Date();
    const people = [HOWNER, HOPERATOR, POWNER, PVIEWER, PRESTRICTED, QOWNER, BOTH, ADMIN];
    await db.insert(authUsers).values(people.map((id) => ({ id, name: `Name ${id.split("-")[0]}`, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    const member = (companyId: string, principalId: string, membershipRole: string, restricted = false) =>
      ({ companyId, principalType: "user", principalId, status: "active", membershipRole, restricted });
    await db.insert(companyMemberships).values([
      member(H, HOWNER, "owner"), member(H, HOPERATOR, "operator"), member(H, BOTH, "operator"),
      member(P, POWNER, "owner"), member(P, PVIEWER, "viewer"), member(P, PRESTRICTED, "operator", true), member(P, BOTH, "operator"),
      member(Q, QOWNER, "owner"), member(Z, ADMIN, "owner"),
    ]);
    await db.insert(instanceUserRoles).values({ userId: ADMIN, role: "instance_admin" });
    const [ah, ap] = await db.insert(agents).values([
      { companyId: H, name: "Host agent", role: "engineer", adapterType: "process", status: "idle" },
      { companyId: P, name: "Partner agent", role: "engineer", adapterType: "process", status: "idle" },
    ]).returning();
    agentH = ah!.id; agentP = ap!.id;
    const rows = await db.insert(projects).values([{ companyId: H, name: "Shared project" }, { companyId: H, name: "Second project" }]).returning();
    [project.open, project.other] = rows.map((row) => row.id) as [string, string];

    const [plugin] = await db.insert(plugins).values({
      pluginKey: PARTNERS_PLUGIN_KEY, packageName: "@paperclipai/plugin-partners", version: "0.5.0", manifestJson: {} as never, status: "ready",
    }).returning();
    pluginId = plugin!.id;
    await db.insert(pluginDatabaseNamespaces).values({ pluginId, pluginKey: PARTNERS_PLUGIN_KEY, namespaceName: NS });
    await db.execute(sql.raw(`CREATE SCHEMA "${NS}"`));
    await db.execute(sql.raw(`CREATE TABLE "${NS}".links (id text PRIMARY KEY, company_a_id text NOT NULL, company_b_id text NOT NULL,
      accepted_a boolean NOT NULL DEFAULT false, accepted_b boolean NOT NULL DEFAULT false, status text NOT NULL DEFAULT 'pending')`));
    linkP = `link-${randomUUID()}`; linkQ = `link-${randomUUID()}`;
    await db.execute(sql.raw(`INSERT INTO "${NS}".links VALUES ('${linkP}', '${P}', '${H}', true, true, 'active'), ('${linkQ}', '${H}', '${Q}', true, true, 'active')`));
    const shares = await db.insert(projectPartnerShares).values([
      { companyId: H, projectId: project.open, partnerCompanyId: P, partnerLinkId: linkP, role: "collaborator", status: "active" },
      { companyId: H, projectId: project.other, partnerCompanyId: Q, partnerLinkId: linkQ, role: "viewer", status: "active" },
    ]).returning();
    [shareP, shareQ] = shares.map((row) => row.id) as [string, string];
  }, 120_000);

  beforeEach(async () => {
    switchMode = "on";
    await setLink(linkP, "active");
    await pluginOff(H, false);
    await pluginOff(P, false);
    await db.update(companies).set({ memberRestrictionMode: "enforce" }).where(sql`${companies.id} IN (${H}, ${P})`);
    await db.update(projects).set({ visibility: "open", archivedAt: null }).where(eq(projects.id, project.open));
    await db.update(projectPartnerShares).set({ status: "active", revokedAt: null }).where(eq(projectPartnerShares.id, shareP));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("every read route has a closed row in the member-restriction route table", () => {
    for (const url of urls(":issueId", ":shareId", ":companyId")) {
      const row = MEMBER_RESTRICTION_ROUTE_TABLE.find((r) => r.method === "GET" && r.path === url);
      expect(row, url).toMatchObject({ class: "closed" });
    }
  });

  it("reads the project, the shared task (its shared copy) and its shared comments", async () => {
    const t = await sharedTask({}, { sharedTitle: "Copy title", sharedDescription: "Copy text" });
    const shared = await sharedComment(t.id, { body: "Shared host comment", authorUserId: HOWNER });
    const byAgent = await sharedComment(t.id, { body: "Shared agent comment", authorType: "agent", authorAgentId: agentH, authorUserId: null });
    await comment(t.id, { body: "Internal host comment" });
    await sharedComment(t.id, { body: "Deleted shared comment", deletedAt: new Date() });
    await sharedComment(t.id, { body: "Shared in another project", externalSharedProjectId: project.other });

    const detail = await get(base(), as(POWNER));
    expect(detail.status).toBe(200);
    expect(detail.body).toEqual({ shareId: shareP, name: "Shared project", description: null, status: "backlog", sharedFromCompanyName: "Host Co", partnerRole: "collaborator" });
    expect((await get(base(), as(PVIEWER))).body.partnerRole).toBe("viewer");

    const one = await get(`${base()}/issues/${t.id}`, as(POWNER));
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ id: t.id, title: "Copy title", description: "Copy text", status: "todo", author: { kind: "host" } });

    const comments = await get(`${base()}/issues/${t.id}/comments`, as(POWNER));
    expect(comments.body).toEqual([
      { id: shared.id, body: "Shared host comment", createdAt: shared.createdAt.toISOString(), author: { kind: "host", displayName: `Name ${HOWNER.split("-")[0]}` } },
      { id: byAgent.id, body: "Shared agent comment", createdAt: byAgent.createdAt.toISOString(), author: { kind: "host", displayName: "Host Co agent" } },
    ]);
    // No agent name, no user id or email anywhere.
    for (const text of [one.text, comments.text, detail.text]) {
      for (const secret of ["Host agent", HOWNER, `${HOWNER}@example.test`, agentH, "Live text", "Internal host comment"]) expect(text).not.toContain(secret);
    }
  });

  it("projection keys are a fixed list (key snapshot)", async () => {
    const t = await sharedTask();
    await sharedComment(t.id);
    const keys = (value: object) => Object.keys(value).sort();
    expect(keys((await get(base(), as(POWNER))).body)).toEqual(["description", "name", "partnerRole", "shareId", "sharedFromCompanyName", "status"]);
    const page = (await get(`${base()}/issues`, as(POWNER))).body;
    expect(keys(page)).toEqual(["items", "nextCursor"]);
    const expectedTask = ["author", "completedAt", "createdAt", "description", "id", "identifier", "priority", "status", "title", "updatedAt"];
    for (const item of page.items) {
      expect(keys(item)).toEqual(expectedTask);
      expect(keys(item.author)).toEqual(["kind"]);
    }
    expect(keys((await get(`${base()}/issues/${t.id}`, as(POWNER))).body)).toEqual(expectedTask);
    const [c] = (await get(`${base()}/issues/${t.id}/comments`, as(POWNER))).body;
    expect(keys(c)).toEqual(["author", "body", "createdAt", "id"]);
    expect(keys(c.author)).toEqual(["displayName", "kind"]);
  });

  it("the seeded list returns only the shared task", async () => {
    const [proj] = await db.insert(projects).values({ companyId: H, name: "Seeded" }).returning();
    const [share] = await db.insert(projectPartnerShares).values({ companyId: H, projectId: proj!.id, partnerCompanyId: P, partnerLinkId: linkP, status: "active" }).returning();
    const inProj = { projectId: proj!.id };
    const shared = await sharedTask(inProj);
    await task(inProj); // internal
    await sharedTask({ ...inProj, visibility: "private" }); // private, marked
    await sharedTask({ ...inProj, conversationAgentId: agentH, conversationUserId: HOWNER, conversationState: "active", assigneeAgentId: agentH }); // chat
    await sharedTask({ ...inProj, hiddenAt: new Date() }); // hidden
    await sharedTask({ ...inProj, harnessKind: "skill_test" }); // harness
    await sharedTask({ ...inProj, externalVisibility: "internal" }); // row, column internal
    await task({ ...inProj, externalVisibility: "shared" }); // column, no row
    const moved = await sharedTask(inProj);
    await db.update(issues).set({ projectId: project.other }).where(eq(issues.id, moved.id)); // moved away
    await sharedTask({ projectId: project.open }); // shared in another project

    const res = await get(`${base(share!.id)}/issues`, as(POWNER));
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([shared.id]);
  });

  it("list filters by status and searches the shared title; the cursor pages", async () => {
    const [proj] = await db.insert(projects).values({ companyId: H, name: "Paged" }).returning();
    const [share] = await db.insert(projectPartnerShares).values({ companyId: H, projectId: proj!.id, partnerCompanyId: P, partnerLinkId: linkP, status: "active" }).returning();
    const made: Array<typeof issues.$inferSelect> = [];
    for (let i = 0; i < 52; i += 1) made.push(await sharedTask({ projectId: proj!.id, status: i === 0 ? "done" : "todo", title: "Live only" }, { sharedTitle: i === 1 ? "Find 100%_me" : `Copy ${i}` }));
    const first = await get(`${base(share!.id)}/issues`, as(POWNER));
    expect(first.body.items).toHaveLength(50);
    const second = await get(`${base(share!.id)}/issues?cursor=${first.body.nextCursor}`, as(POWNER));
    expect(second.body.nextCursor).toBeNull();
    expect(new Set([...ids(first.body), ...ids(second.body)])).toEqual(new Set(made.map((m) => m.id)));
    expect(ids((await get(`${base(share!.id)}/issues?status=done`, as(POWNER))).body)).toEqual([made[0]!.id]);
    expect(ids((await get(`${base(share!.id)}/issues?q=${encodeURIComponent("100%_")}`, as(POWNER))).body)).toEqual([made[1]!.id]);
    expect(ids((await get(`${base(share!.id)}/issues?q=Live`, as(POWNER))).body)).toEqual([]);
    expect((await get(`${base(share!.id)}/issues?cursor=nope`, as(POWNER))).status).toBe(400);
    expect((await get(`${base(share!.id)}/issues?status=Bad;drop`, as(POWNER))).status).toBe(400);
  });

  it("author.kind is partner only for the caller's own company's proposal", async () => {
    const t = await sharedTask({}, { proposedByCompanyId: P });
    const other = await sharedTask({}, { proposedByCompanyId: Q });
    expect((await get(`${base()}/issues/${t.id}`, as(POWNER))).body.author).toEqual({ kind: "partner" });
    expect((await get(`${base()}/issues/${other.id}`, as(POWNER))).body.author).toEqual({ kind: "host" });
  });

  it("external_visibility = 'shared' with no issue_external_shares row is a 404", async () => {
    const t = await task({ externalVisibility: "shared" });
    const random = await get(`${base()}/issues/${randomUUID()}`, as(POWNER));
    for (const url of urls(t.id).slice(2)) {
      const res = await get(url, as(POWNER));
      expect({ url, status: res.status, text: res.text }).toEqual({ url, status: 404, text: random.text });
    }
    expect(random.body).toEqual(REFUSAL);
  });

  describe("moved task (section 6)", () => {
    async function expectHiddenFromBoth(id: string) {
      const randomP = await get(`${base()}/issues/${randomUUID()}`, as(POWNER));
      for (const url of urls(id).slice(2)) expect((await get(url, as(POWNER))).text).toBe(randomP.text);
      expect(ids((await get(`${base()}/issues`, as(POWNER))).body)).not.toContain(id);
      const randomQ = await get(`${base(shareQ, Q)}/issues/${randomUUID()}`, as(QOWNER));
      for (const url of urls(id, shareQ, Q).slice(2)) expect((await get(url, as(QOWNER))).text).toBe(randomQ.text);
      expect(ids((await get(`${base(shareQ, Q)}/issues`, as(QOWNER))).body)).not.toContain(id);
    }

    it("moved through the service: neither partner sees it or its comments", async () => {
      const t = await sharedTask();
      await sharedComment(t.id);
      expect((await get(`${base()}/issues/${t.id}`, as(POWNER))).status).toBe(200);
      await issueService(db).update(t.id, { projectId: project.other, actorUserId: HOWNER });
      await expectHiddenFromBoth(t.id);
    });

    it("moved by a direct UPDATE issues SET project_id: neither partner sees it or its comments", async () => {
      const t = await sharedTask();
      await sharedComment(t.id);
      expect((await get(`${base()}/issues/${t.id}/comments`, as(POWNER))).body).toHaveLength(1);
      await db.execute(sql`UPDATE issues SET project_id = ${project.other} WHERE id = ${t.id}`);
      // The direct write skipped every hook: the mark and its row are still there.
      expect((await db.select().from(issueExternalShares).where(eq(issueExternalShares.issueId, t.id)))).toHaveLength(1);
      await expectHiddenFromBoth(t.id);
    });
  });

  it("an agent's PATCH of a shared description leaves the partner response byte-identical; Update shared copy shows the new text", async () => {
    const t = await task({ assigneeAgentId: agentH });
    expect((await request(app).put(`/api/issues/${t.id}/external-visibility`).set(as(HOWNER)).send({ externalVisibility: "shared" })).status).toBe(200);
    const before = await get(`${base()}/issues/${t.id}`, as(POWNER));
    expect(before.body.description).toBe("Live text");
    // The agent's edit through the issue service, the write `PATCH /api/issues/:id` makes (the route also needs a live run).
    await issueService(db).update(t.id, { description: "Agent rewrite", actorAgentId: agentH });
    expect((await db.select().from(issues).where(eq(issues.id, t.id)))[0]!.description).toBe("Agent rewrite");
    const after = await get(`${base()}/issues/${t.id}`, as(POWNER));
    expect(after.text).toBe(before.text);

    expect((await request(app).put(`/api/issues/${t.id}/external-visibility`).set(as(HOWNER)).send({ externalVisibility: "shared" })).status).toBe(200);
    expect((await get(`${base()}/issues/${t.id}`, as(POWNER))).body.description).toBe("Agent rewrite");
  });

  describe("refusal states: each answers the one 404 on every route, byte for byte the random-id answer", () => {
    const states: Array<[string, () => Promise<void>]> = [
      ["revoked", async () => { await db.update(projectPartnerShares).set({ status: "revoked", revokedAt: new Date() }).where(eq(projectPartnerShares.id, shareP)); }],
      ["declined", async () => {
        await db.update(projectPartnerShares).set({ status: "pending" }).where(eq(projectPartnerShares.id, shareP));
        expect(await endProjectPartnerShare(db, { partnerCompanyId: P, shareId: shareP, from: "pending" })).toMatchObject({ status: "revoked" });
      }],
      ["pending", async () => { await db.update(projectPartnerShares).set({ status: "pending" }).where(eq(projectPartnerShares.id, shareP)); }],
      ["link inactive", () => setLink(linkP, "pending")],
      ["plugin off for host", () => pluginOff(H, true)],
      ["plugin off for partner", () => pluginOff(P, true)],
      ["archived", async () => { await db.update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, project.open)); }],
      ["private", async () => { await db.update(projects).set({ visibility: "private" }).where(eq(projects.id, project.open)); }],
      ["switch off", async () => { switchMode = "off"; }],
      ["switch read throws", async () => { switchMode = "throw"; }],
    ];

    it.each(states)("%s", async (_name, enter) => {
      const t = await sharedTask();
      await sharedComment(t.id);
      for (const url of urls(t.id)) expect((await get(url, as(POWNER))).status).toBe(200);
      const random = await get(`${base(randomUUID())}/issues/${randomUUID()}`, as(POWNER));
      expect(random.body).toEqual(REFUSAL);
      await enter();
      for (const url of urls(t.id)) {
        const res = await get(url, as(POWNER));
        expect({ url, status: res.status, text: res.text }).toEqual({ url, status: 404, text: random.text });
      }
    });

    it("reader throws", async () => {
      const t = await sharedTask();
      const random = await get(`${base(randomUUID())}`, as(POWNER));
      await db.execute(sql.raw(`ALTER TABLE "${NS}".links RENAME TO links_unreadable`));
      try {
        for (const url of urls(t.id)) {
          const res = await get(url, as(POWNER));
          expect({ url, status: res.status, text: res.text }).toEqual({ url, status: 404, text: random.text });
        }
      } finally {
        await db.execute(sql.raw(`ALTER TABLE "${NS}".links_unreadable RENAME TO links`));
      }
    });
  });

  describe("privacy (fact 4)", () => {
    it("a private grandparent behind an open parent: the partner's answer equals a host member with no grants", async () => {
      const grand = await task({ visibility: "private", externalVisibility: "internal" });
      const parent = await task({ privacyParentIssueId: grand.id, parentId: grand.id });
      const child = await sharedTask({ privacyParentIssueId: parent.id, parentId: parent.id });
      const hostMember = await canActorReadIssuePrivacy(db, { type: "board", userId: HOPERATOR }, child);
      const res = await get(`${base()}/issues/${child.id}`, as(POWNER));
      expect(res.status === 200).toBe(hostMember);

      // A private parent is seen by the walk: refused to both.
      const privParent = await task({ visibility: "private" });
      const underPrivate = await sharedTask({ privacyParentIssueId: privParent.id, parentId: privParent.id });
      expect(await canActorReadIssuePrivacy(db, { type: "board", userId: HOPERATOR }, underPrivate)).toBe(false);
      expect((await get(`${base()}/issues/${underPrivate.id}`, as(POWNER))).body).toEqual(REFUSAL);
    });

    it("PAPERCLIP_ISSUE_PRIVACY_MODE=off: a private task marked shared, and a task under a private parent, stay a 404", async () => {
      const previous = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
      process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "off";
      try {
        const priv = await sharedTask({ visibility: "private" });
        const privParent = await task({ visibility: "private" });
        const underPrivate = await sharedTask({ privacyParentIssueId: privParent.id, parentId: privParent.id });
        for (const id of [priv.id, underPrivate.id]) {
          expect((await get(`${base()}/issues/${id}`, as(POWNER))).body).toEqual(REFUSAL);
          expect((await get(`${base()}/issues/${id}/comments`, as(POWNER))).body).toEqual(REFUSAL);
        }
        const list = ids((await get(`${base()}/issues`, as(POWNER))).body);
        expect(list).not.toContain(priv.id);
        expect(list).not.toContain(underPrivate.id);
      } finally {
        if (previous === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
        else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previous;
      }
    });
  });

  describe("caller kinds (plan 5.2, section 8 row 3)", () => {
    let t: typeof issues.$inferSelect;
    beforeEach(async () => { t = await sharedTask(); });
    async function expectRefused(headers: Headers, on: express.Express = app, companyId = P) {
      for (const url of urls(t.id, shareP, companyId)) {
        const res = await get(url, headers, on);
        expect({ url, status: res.status, body: res.body }).toEqual({ url, status: 404, body: REFUSAL });
      }
    }
    async function expectReads(headers: Headers) {
      for (const url of urls(t.id)) expect({ url, status: (await get(url, headers)).status }).toEqual({ url, status: 200 });
    }

    it("session person: reads", () => expectReads(as(POWNER)));

    it("board key: reads", async () => expectReads(await boardKey(POWNER)));

    it("member of both companies: the partner view on partner routes, the full view on host routes", async () => {
      const internal = await task({ title: "Internal for both" });
      const list = await get(`${base()}/issues`, as(BOTH));
      expect(list.status).toBe(200);
      expect(ids(list.body)).toContain(t.id);
      expect(ids(list.body)).not.toContain(internal.id);
      expect((await get(`${base()}/issues/${t.id}`, as(BOTH))).body.title).not.toBe(t.title);
      expect((await get(`${base()}/issues/${internal.id}`, as(BOTH))).body).toEqual(REFUSAL);
      const host = await get(`/api/issues/${internal.id}`, as(BOTH));
      expect(host.status).toBe(200);
      expect(host.body.title).toBe("Internal for both");
      expect((await get(`/api/issues/${t.id}`, as(BOTH))).body.title).toBe(t.title);
    });

    it("local implicit board: refused", async () => {
      await expectRefused({}, testApp(undefined, "local_trusted"));
    });

    it("MCP OAuth actor: refused", async () => {
      await expectRefused({}, testApp({ type: "board", userId: POWNER, companyIds: [P], source: "mcp_oauth" }));
    });

    it("cloud actor: refused", async () => {
      await expectRefused({}, testApp({ type: "board", userId: POWNER, companyIds: [P], source: "cloud_tenant", memberships: [] }));
    });

    // Stage 5 (PAR-16434): the partner's own agents read through the same routes.
    it("agent key: reads", async () => expectReads(await agentKey(P, agentP, POWNER)));

    it("run JWT: reads", () => expectReads(runJwt(P, agentP, POWNER)));

    it("run with no person: reads only when the agent's company is the partner", async () => {
      await expectReads(bearer(createLocalAgentJwt(agentP, P, "process", randomUUID(), null)!));
      // The same run with another company in the path, and a host agent's run on the partner route: refused.
      await expectRefused(bearer(createLocalAgentJwt(agentP, P, "process", randomUUID(), null)!), app, H);
      await expectRefused(bearer(createLocalAgentJwt(agentH, H, "process", randomUUID(), null)!));
    });

    it("host agent on the partner route: refused (key and run JWT)", async () => {
      await expectRefused(await agentKey(H, agentH, HOWNER));
      await expectRefused(runJwt(H, agentH, HOWNER));
      // Its own company in the path: an outgoing share is not an incoming one.
      await expectRefused(await agentKey(H, agentH, HOWNER), app, H);
    });

    it("agent of a third company: refused", async () => {
      const [agentZ] = await db.insert(agents).values({ companyId: Z, name: "Unrelated agent", role: "engineer", adapterType: "process", status: "idle" }).returning();
      await expectRefused(await agentKey(Z, agentZ!.id, ADMIN));
      await expectRefused(runJwt(Z, agentZ!.id, ADMIN), app, Z);
    });

    it("a partner agent with a narrow (task bridge) key scope is refused", async () => {
      await expectRefused(bearer(createLocalAgentJwt(agentP, P, "process", randomUUID(), POWNER, { kind: "task_bridge", projectId: randomUUID() })!));
    });

    it("agent acting for a restricted member: refused", async () => {
      const callers = [await agentKey(P, agentP, PRESTRICTED), runJwt(P, agentP, PRESTRICTED)];
      // `enforce`: the route guard's 403 before the handler; `report`: the resolver's 404.
      for (const headers of callers) {
        for (const url of urls(t.id)) expect((await get(url, headers)).status).toBe(403);
      }
      await db.update(companies).set({ memberRestrictionMode: "report" }).where(eq(companies.id, P));
      for (const headers of callers) await expectRefused(headers);
    });

    it("restricted member in report mode: refused by the resolver itself", async () => {
      await db.update(companies).set({ memberRestrictionMode: "report" }).where(eq(companies.id, P));
      await expectRefused(as(PRESTRICTED));
      await db.update(companies).set({ memberRestrictionMode: "enforce" }).where(eq(companies.id, P));
      for (const url of urls(t.id)) expect((await get(url, as(PRESTRICTED))).status).toBe(403);
    });

    it("instance admin who is not a partner member: refused", async () => {
      await expectRefused(as(ADMIN));
      // And with the host company in the path: the share is not an incoming one there.
      await expectRefused(as(ADMIN), app, H);
    });

    it("host owner with the host company in the path: refused (an outgoing share is not an incoming one)", async () => {
      await expectRefused(as(HOWNER), app, H);
    });

    it("another partner of the host with this share id: refused", async () => {
      await expectRefused(as(QOWNER), app, Q);
    });
  });

  it("socket upgrade to the host company as the partner: 403 forbidden, the same as a random company", async () => {
    const server: Server = createServer();
    const wss = setupLiveEventsWebSocketServer(server, db, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async (headers) => {
        const userId = headers.get("x-test-session");
        return userId ? ({ session: { id: `session-${userId}`, userId }, user: { id: userId, name: userId, email: null } } as never) : null;
      },
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const upgrade = (companyId: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({
        host: "127.0.0.1", port, path: `/api/companies/${companyId}/events/ws`,
        headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"), "x-test-session": POWNER },
      });
      req.on("response", (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("upgrade", () => reject(new Error("upgraded")));
      req.on("error", reject);
      req.end();
    });
    try {
      const host = await upgrade(H);
      expect(host).toEqual({ status: 403, body: "forbidden" });
      expect(await upgrade(randomUUID())).toEqual(host);
    } finally {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

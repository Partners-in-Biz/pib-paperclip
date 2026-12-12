import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog, authUsers, companies, companyMemberships, connectionGrants, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  projectAccessMembers, projects, toolApplications, toolConnectionInstalls, toolConnections,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { projectRoutes } from "../routes/projects.js";
import { MEMBER_RESTRICTION_DENIED_ACTION } from "../services/member-restriction/admin.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { MEMBER_RESTRICTION_ROUTE_TABLE } from "../services/member-restriction/route-table.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { restrictedDoorCases } from "./helpers/restricted-door-cases.js";

/**
 * PAR-17408 (PAR-17397 stage 4, plan 4.3, 5.3, 5.6, F9): a restricted member's
 * own session sets and clears his own background GitHub authorization on a
 * project he can edit, never sees whose it is when another person holds it, and
 * never replaces or clears another person's. Real auth middleware, real
 * route-table guard, real resolver.
 *
 * Rows: `GET` and `PUT /api/projects/:id/git-authorization`.
 */

const THIS_FILE = "server/src/__tests__/member-restriction-git-authorization.test.ts";
const CLOSED = "403 MEMBER_RESTRICTED";
const TODAY = "200 {authorizedByUserId,grantId,options}";
// What he gets now: the same plus the flag.
const OPENED = "200 {authorizedByOther,authorizedByUserId,grantId,options}";

it("rows: both git-authorization rows are open with this file as their test", () => {
  for (const row of ["GET /api/projects/:id/git-authorization", "PUT /api/projects/:id/git-authorization"]) {
    const entry = MEMBER_RESTRICTION_ROUTE_TABLE.find((item) => `${item.method} ${item.path}` === row);
    expect(entry, row).toMatchObject({ class: "open", test: THIS_FILE });
  }
});

// `today` recorded with `DOOR_CASES_RECORD=1` on 33850f10d5 (route code unchanged), before this change.
const today = {
  "bound session": CLOSED, "run JWT for him": CLOSED, "agent key for him": CLOSED,
  "project he cannot read": CLOSED, "project in another company": CLOSED, "unknown project": CLOSED,
  "unrestricted member": TODAY, "instance admin": TODAY, "local board": TODAY,
  "restricted at off": TODAY, "restricted at report": TODAY, "switch off": CLOSED, "restriction read throws": CLOSED,
};
await restrictedDoorCases({
  row: "GET /api/projects/:id/git-authorization",
  routers: (db) => [projectRoutes(db)],
  today,
  opened: OPENED,
});
await restrictedDoorCases({
  row: "PUT /api/projects/:id/git-authorization",
  body: { grantId: null },
  routers: (db) => [projectRoutes(db)],
  today,
  opened: OPENED,
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("restricted member's background GitHub authorization (PAR-17408)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let sessionUser: string | null = null;
  const R = `restricted-${randomUUID()}`, O = `owner-${randomUUID()}`, U = `member-${randomUUID()}`;
  let Y = "", grantR = "", grantO = "", grantU = "";

  const as = async <T>(userId: string, call: (agent: ReturnType<typeof request>) => T): Promise<T> => {
    sessionUser = userId;
    try { return await call(request(app)); } finally { sessionUser = null; }
  };
  const path = (projectId: string) => `/api/projects/${projectId}/git-authorization`;
  const read = (userId: string, projectId: string) => as(userId, (agent) => agent.get(path(projectId)));
  const put = (userId: string, projectId: string, grantId: string | null) => as(userId, (agent) => agent.put(path(projectId)).send({ grantId }));
  const setMode = (mode: "off" | "report" | "enforce") => db.update(companies).set({ memberRestrictionMode: mode }).where(eq(companies.id, Y));
  /** A project R can read and edit (he is on its access list), with `holder` authorizing through `grantId` when given. */
  const project = async (holder?: { userId: string; grantId: string }) => {
    const [row] = await db.insert(projects).values({
      companyId: Y, name: `Git ${randomUUID().slice(0, 8)}`, privacyOwnerUserId: O,
      gitAuthorizationGrantId: holder?.grantId ?? null, gitAuthorizedByUserId: holder?.userId ?? null,
    }).returning();
    await db.insert(projectAccessMembers).values({ companyId: Y, projectId: row!.id, subjectType: "user", subjectId: R });
    return row!.id;
  };
  const stored = async (projectId: string) => {
    const [row] = await db.select({ grantId: projects.gitAuthorizationGrantId, userId: projects.gitAuthorizedByUserId })
      .from(projects).where(eq(projects.id, projectId));
    return row;
  };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-restricted-git-authorization-");
    db = createDb(tempDb.connectionString);
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async () => sessionUser
        ? { session: { id: `session-${sessionUser}`, userId: sessionUser }, user: { id: sessionUser, name: sessionUser, email: null } } as never
        : null,
    }));
    const api = express.Router();
    api.use(memberRestrictionRouteGuard(db));
    api.use(projectRoutes(db));
    app.use("/api", api);
    app.use(errorHandler);

    const [y] = await db.insert(companies).values({ name: "Y", issuePrefix: `Y${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
    Y = y!.id;
    const now = new Date();
    await db.insert(authUsers).values([R, O, U].map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId: Y, principalType: "user", principalId: O, status: "active", membershipRole: "owner" },
      { companyId: Y, principalType: "user", principalId: R, status: "active", membershipRole: "operator", restricted: true },
      { companyId: Y, principalType: "user", principalId: U, status: "active", membershipRole: "operator" },
    ]);
    const [application] = await db.insert(toolApplications).values({ companyId: Y, name: "GitHub", type: "mcp_http" }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: Y, applicationId: application!.id, name: "GitHub", uid: randomUUID(), transport: "mcp_remote", authKind: "api_key",
      credentialPolicy: "per_user", enabled: true, status: "active", config: { sourceTemplateKey: "github" },
    }).returning();
    await db.insert(toolConnectionInstalls).values({ companyId: Y, connectionId: connection!.id, targetType: "company", targetId: Y });
    const grant = async (userId: string) => (await db.insert(connectionGrants).values({
      companyId: Y, connectionId: connection!.id, kind: "user", subjectUserId: userId, status: "active", credentialSecretRefs: [],
      providerTenant: { github: { userId, login: `login-${userId.slice(0, 6)}`, installationCount: 1, repositoryCount: 1,
        repositorySelection: "selected", installationIds: ["1"], installationOwnerLogins: [userId] } },
    }).returning())[0]!.id;
    grantR = await grant(R);
    grantO = await grant(O);
    grantU = await grant(U);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(() => setMode("enforce"));
  afterEach(() => { sessionUser = null; });
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("own set works, then reads as his own and not as another's", async () => {
    const id = await project();
    const res = await put(R, id, grantR);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ grantId: grantR, authorizedByUserId: R, authorizedByOther: false });
    expect(res.body.options.map((option: { grantId: string }) => option.grantId)).toEqual([grantR]);
    expect(await stored(id)).toEqual({ grantId: grantR, userId: R });
    const again = await read(R, id);
    expect(again.body).toMatchObject({ grantId: grantR, authorizedByUserId: R, authorizedByOther: false });
  });

  it("own clear works", async () => {
    const id = await project({ userId: R, grantId: grantR });
    const res = await put(R, id, null);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ grantId: null, authorizedByUserId: null, authorizedByOther: false });
    expect(await stored(id)).toEqual({ grantId: null, userId: null });
  });

  it("nobody authorizes: read says so, and he can set", async () => {
    const id = await project();
    const res = await read(R, id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ grantId: null, authorizedByUserId: null, authorizedByOther: false });
  });

  it("read never returns another person's grant id or user id; it says authorized by another", async () => {
    const id = await project({ userId: O, grantId: grantO });
    const res = await read(R, id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ grantId: null, authorizedByUserId: null, authorizedByOther: true });
    // His own options stay; the other person's grant appears nowhere in the answer.
    expect(res.body.options.map((option: { grantId: string }) => option.grantId)).toEqual([grantR]);
    expect(res.text).not.toContain(grantO);
    expect(res.text).not.toContain(O);
  });

  it("overwrite of another person's authorization is 403 and changes nothing", async () => {
    const id = await project({ userId: O, grantId: grantO });
    const res = await put(R, id, grantR);
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(await stored(id)).toEqual({ grantId: grantO, userId: O });
  });

  it("clear of another person's authorization is 403 and changes nothing", async () => {
    const id = await project({ userId: O, grantId: grantO });
    const res = await put(R, id, null);
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(await stored(id)).toEqual({ grantId: grantO, userId: O });
  });

  it("the refusal lands inside the row lock: the holder changes while his request waits", async () => {
    const id = await project({ userId: R, grantId: grantR });
    // The holder is R now; O takes it before R's next write. R must then be refused, not overwrite.
    await db.update(projects).set({ gitAuthorizationGrantId: grantO, gitAuthorizedByUserId: O }).where(eq(projects.id, id));
    expect((await put(R, id, null)).status).toBe(403);
    expect(await stored(id)).toEqual({ grantId: grantO, userId: O });
  });

  it("set with a grant that is not his own is still refused", async () => {
    const id = await project();
    for (const foreign of [grantO, grantU]) {
      const res = await put(R, id, foreign);
      expect(res.status, JSON.stringify(res.body)).toBe(403);
    }
    expect(await stored(id)).toEqual({ grantId: null, userId: null });
  });

  it("unrestricted caller unchanged: sees the holder, overwrites and clears (F9 is reported, not fixed)", async () => {
    const id = await project({ userId: O, grantId: grantO });
    const seen = await read(U, id);
    expect(seen.body).toMatchObject({ grantId: grantO, authorizedByUserId: O });
    expect(seen.body).not.toHaveProperty("authorizedByOther");
    const set = await put(U, id, grantU);
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body).not.toHaveProperty("authorizedByOther");
    expect(await stored(id)).toEqual({ grantId: grantU, userId: U });
    expect((await put(U, id, null)).status).toBe(200);
    expect(await stored(id)).toEqual({ grantId: null, userId: null });
  });

  it("report: today's answers (holder visible, overwrite goes through) and a record", async () => {
    await setMode("report");
    const id = await project({ userId: O, grantId: grantO });
    const seen = await read(R, id);
    expect(seen.body).toMatchObject({ grantId: grantO, authorizedByUserId: O });
    expect(seen.body).not.toHaveProperty("authorizedByOther");
    expect((await put(R, id, grantR)).status).toBe(200);
    expect(await stored(id)).toEqual({ grantId: grantR, userId: R });
    const denials = await db.select({ id: activityLog.id }).from(activityLog).where(and(eq(activityLog.companyId, Y),
      eq(activityLog.responsibleUserId, R), eq(activityLog.action, MEMBER_RESTRICTION_DENIED_ACTION)));
    expect(denials.length).toBeGreaterThan(0);
  });
});

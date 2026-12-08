import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentApiKeys, agents, authUsers, companies, companyMemberships, connectionGrants, createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, projectAccessMembers, projects, projectWorkspaces, toolApplications, toolConnections,
} from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { projectRoutes } from "../routes/projects.js";
import { syncConnectionCredentialBindings } from "../services/connection-credential-bindings.js";
import { writeConnectionCredential } from "../services/connection-credentials.js";
import { MEMBER_RESTRICTION_DENIED_ACTION } from "../services/member-restriction/admin.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { MEMBER_RESTRICTION_ROUTE_TABLE } from "../services/member-restriction/route-table.js";
import { projectService } from "../services/projects.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { restrictedDoorCases } from "./helpers/restricted-door-cases.js";

/**
 * PAR-17407 (PAR-17397 stage 3, plan 4.2, 5.2, 5.6, Q4): a restricted
 * member's own session attaches and detaches repositories from his own GitHub
 * grants; company-owned repositories stay attached whatever he sends. Real auth
 * middleware, real route-table guard, real resolver, real catalogue code; only
 * the GitHub HTTP edge is faked.
 *
 * Rows: `GET /api/companies/:companyId/project-repositories` and
 * `PUT /api/projects/:id/repositories`, plus `repositoryIds` on
 * `POST /api/companies/:companyId/projects`.
 */

const THIS_FILE = "server/src/__tests__/member-restriction-project-repositories.test.ts";
const CLOSED = "403 MEMBER_RESTRICTED";
/** The project the handler answers with, as an unrestricted caller sees it (recorded before this change). */
const PROJECT_KEYS = "archivedAt,codebase,color,companyId,createdAt,description,env,executionWorkspacePolicy,gitAuthorizationGrantId,"
  + "gitAuthorizedByUserId,goalId,goalIds,goals,icon,id,leadAgentId,managedByPlugin,name,pauseReason,pausedAt,personalOwnerUserId,"
  + "primaryWorkspace,privacyOwnerUserId,status,targetDate,updatedAt,urlKey,visibility,workspaceProvider,workspaces";
const PROJECT = `200 {${PROJECT_KEYS}}`;
const CATALOGUE = "200 {connectionCount,connections,failedConnectionCount,repositories}";
const COMPANY_DENIED = "403 User does not have access to this company";

it("rows: both repository rows are open with this file as their test", () => {
  for (const row of ["GET /api/companies/:companyId/project-repositories", "PUT /api/projects/:id/repositories"]) {
    const entry = MEMBER_RESTRICTION_ROUTE_TABLE.find((item) => `${item.method} ${item.path}` === row);
    expect(entry, row).toMatchObject({ class: "open", test: THIS_FILE });
  }
});

// `today` recorded with `DOOR_CASES_RECORD=1` on b27951ef03 (route code unchanged), before this change.
await restrictedDoorCases({
  row: "PUT /api/projects/:id/repositories",
  body: { repositoryIds: [] },
  routers: (db) => [projectRoutes(db)],
  today: {
    "bound session": CLOSED, "run JWT for him": CLOSED, "agent key for him": CLOSED,
    "project he cannot read": CLOSED, "project in another company": CLOSED, "unknown project": CLOSED,
    "unrestricted member": PROJECT, "instance admin": PROJECT, "local board": PROJECT,
    "restricted at off": PROJECT, "restricted at report": PROJECT, "switch off": CLOSED, "restriction read throws": CLOSED,
  },
  // The project, with the response strip's cut for him (no shared `env`, F16) and his locked repositories.
  opened: `200 {${[...PROJECT_KEYS.split(",").filter((key) => key !== "env"), "lockedRepositoryIds"].sort().join(",")}}`,
});

await restrictedDoorCases({
  row: "GET /api/companies/:companyId/project-repositories",
  routers: (db) => [projectRoutes(db)],
  today: {
    "bound session": CLOSED, "run JWT for him": CLOSED, "agent key for him": CLOSED,
    // A company-scoped row: no project in the path, so this is his own company.
    "project he cannot read": CLOSED, "project in another company": COMPANY_DENIED, "unknown project": COMPANY_DENIED,
    "unrestricted member": CATALOGUE, "instance admin": CATALOGUE, "local board": CATALOGUE,
    "restricted at off": CATALOGUE, "restricted at report": CATALOGUE, "switch off": CLOSED, "restriction read throws": CLOSED,
  },
  opened: CATALOGUE,
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("restricted member attaches and detaches own repositories (PAR-17407)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let sessionUser: string | null = null;
  const R = `restricted-${randomUUID()}`, O = `owner-${randomUUID()}`, U = `member-${randomUUID()}`;
  let Y = "", agentY = "", agentKey = "";
  const ORG_TOKEN = "org-grant-token", OWN_TOKEN = "own-grant-token";
  const OWN = "2", OWN_SECOND = "4", ORG = "1";
  const url = (name: string) => `https://github.com/acme/${name}`;

  const as = (userId: string) => {
    sessionUser = userId;
    return request(app);
  };
  const put = async (userId: string, projectId: string, repositoryIds: string[]) => {
    try { return await as(userId).put(`/api/projects/${projectId}/repositories`).send({ repositoryIds }); } finally { sessionUser = null; }
  };
  const setMode = (mode: "off" | "report" | "enforce") => db.update(companies).set({ memberRestrictionMode: mode }).where(eq(companies.id, Y));
  /** A project R can read and edit (he is on its access list), owned by O. */
  const project = async () => {
    const [row] = await db.insert(projects).values({ companyId: Y, name: `Repo ${randomUUID().slice(0, 8)}`, privacyOwnerUserId: O }).returning();
    await db.insert(projectAccessMembers).values({ companyId: Y, projectId: row!.id, subjectType: "user", subjectId: R });
    return row!.id;
  };
  /** A company-owned repository workspace: attached by an admin, so unstamped. */
  const companyRepository = (projectId: string, id = ORG, name = "org-repo") => projectService(db).createWorkspace(projectId, {
    name: `acme/${name}`, repoUrl: url(name), metadata: { githubRepositoryId: id, githubRepositoryUrl: url(name), githubRepositoryPrivate: true },
  });
  const workspaces = (projectId: string) => db.select().from(projectWorkspaces).where(eq(projectWorkspaces.projectId, projectId));
  const byRepo = async (projectId: string, id: string) =>
    (await workspaces(projectId)).find((row) => (row.metadata as Record<string, unknown> | null)?.githubRepositoryId === id);
  const stamp = (row: { metadata: unknown } | undefined) => (row?.metadata as Record<string, unknown> | null)?.attachedByUserId;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-restricted-repositories-");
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
    const [agent] = await db.insert(agents).values({ companyId: Y, name: "Agent of R", adapterType: "process", status: "idle" }).returning();
    agentY = agent!.id;
    agentKey = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId: Y, agentId: agentY, responsibleUserId: R, name: "key",
      keyHash: createHash("sha256").update(agentKey).digest("hex") });

    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "01234567890123456789012345678901");
    const [application] = await db.insert(toolApplications).values({ companyId: Y, name: "GitHub", type: "mcp_http" }).returning();
    const connect = async (name: string, credentialPolicy: string) => (await db.insert(toolConnections).values({
      companyId: Y, applicationId: application!.id, name, uid: randomUUID(), transport: "mcp_remote", authKind: "api_key",
      credentialPolicy, enabled: true, status: "active", config: { sourceTemplateKey: "github" },
    }).returning())[0]!;
    const orgConnection = await connect("Org GitHub", "shared");
    const ownConnection = await connect("Own GitHub", "per_user");
    for (const [kind, token, owner, target] of [["organization", ORG_TOKEN, null, orgConnection], ["user", OWN_TOKEN, R, ownConnection]] as const) {
      const { secret } = await writeConnectionCredential(db, {
        companyId: Y, connectionName: target.name, configPath: "authorization", label: token,
        value: token, ownerUserId: owner, actor: { userId: owner ?? O }, definitionKey: `${token}-definition`,
      });
      await db.insert(connectionGrants).values({ companyId: Y, connectionId: target.id, kind, subjectUserId: owner,
        credentialSecretRefs: [{ configPath: "authorization", secretId: secret.id, versionSelector: "latest" }] });
      await syncConnectionCredentialBindings(db, target);
    }
    vi.unstubAllEnvs();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(async () => {
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "01234567890123456789012345678901");
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "restricted-repositories");
    await setMode("enforce");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const repo = (id: string, name: string) => ({ id: Number(id), full_name: `acme/${name}`, private: true, owner: { type: "Organization" } });
      if (path === "/user/repos" || path.endsWith("/repositories")) {
        if (auth.includes(ORG_TOKEN)) return Response.json([repo(ORG, "org-repo")]);
        if (auth.includes(OWN_TOKEN)) return Response.json([repo(OWN, "own-repo"), repo(OWN_SECOND, "own-second")]);
      }
      return Response.json([]);
    });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); sessionUser = null; });
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("attach own works and is stamped; on an empty project it is primary", async () => {
    const id = await project();
    const res = await put(R, id, [OWN]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = await byRepo(id, OWN);
    expect(stamp(row)).toBe(R);
    expect(row?.isPrimary).toBe(true);
    expect(res.body.lockedRepositoryIds).toEqual([]);
  });

  it("an organization repository id is 422 and writes nothing", async () => {
    const id = await project();
    const res = await put(R, id, [ORG]);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(await workspaces(id)).toEqual([]);
  });

  it("[] leaves a company-owned repository attached; detach own works", async () => {
    const id = await project();
    const company = await companyRepository(id);
    expect((await put(R, id, [OWN])).status).toBe(200);
    const res = await put(R, id, []);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await workspaces(id)).map((row) => row.id)).toEqual([company!.id]);
    expect(res.body.lockedRepositoryIds).toEqual([ORG]);
  });

  it("on a project with a company workspace his is not primary", async () => {
    const id = await project();
    const company = await companyRepository(id);
    expect((await put(R, id, [OWN])).status).toBe(200);
    expect((await byRepo(id, OWN))?.isPrimary).toBe(false);
    expect((await byRepo(id, ORG))).toMatchObject({ id: company!.id, isPrimary: true });
  });

  it("re-attaching a company-owned repository does not stamp it", async () => {
    const id = await project();
    // The company attached a repository he also reaches through his own grant.
    const company = await companyRepository(id, OWN, "own-repo");
    const res = await put(R, id, [OWN]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await workspaces(id)).map((row) => row.id)).toEqual([company!.id]);
    expect(stamp(await byRepo(id, OWN))).toBeUndefined();
    expect(res.body.lockedRepositoryIds).toEqual([OWN]);
    // And `[]` does not take it away.
    expect((await put(R, id, [])).status).toBe(200);
    expect((await workspaces(id)).map((row) => row.id)).toEqual([company!.id]);
  });

  it("adopting a legacy workspace by URL does not stamp", async () => {
    const id = await project();
    const legacy = await projectService(db).createWorkspace(id, { repoUrl: url("own-repo") });
    const res = await put(R, id, [OWN]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rows = await workspaces(id);
    expect(rows.map((row) => row.id)).toEqual([legacy!.id]);
    expect(rows[0]!.metadata).toMatchObject({ githubRepositoryId: OWN });
    expect(stamp(rows[0])).toBeUndefined();
  });

  it("two writers: an admin attaching while his request is in flight loses nothing", async () => {
    const id = await project();
    await put(R, id, [OWN]);
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => { locked = resolve; });
    // The admin's write holds the project lock, as `replaceRepositories` does.
    const admin = db.transaction(async (tx) => {
      await tx.execute(sql`select id from projects where id = ${id} for update`);
      locked();
      await released;
      await tx.insert(projectWorkspaces).values({ companyId: Y, projectId: id, name: "acme/org-repo", sourceType: "git_repo",
        repoUrl: url("org-repo"), metadata: { githubRepositoryId: ORG, githubRepositoryUrl: url("org-repo") }, isPrimary: false });
    });
    await lockHeld;
    // His request read the project before the admin's attach and keeps only his second repository.
    sessionUser = R;
    const his = request(app).put(`/api/projects/${id}/repositories`).send({ repositoryIds: [OWN_SECOND] }).then((res) => res);
    for (let i = 0; i < 200; i += 1) {
      const waiting = await db.execute(sql`select count(*)::int as n from pg_locks where not granted`);
      if (Number((waiting as unknown as Array<{ n: number }>)[0]?.n ?? 0) > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    release();
    await admin;
    const res = await his;
    sessionUser = null;
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = (await workspaces(id)).map((row) => (row.metadata as Record<string, unknown>).githubRepositoryId).sort();
    expect(ids).toEqual([ORG, OWN_SECOND]);
  });

  it("the project read names his locked repositories; nobody else gets the field", async () => {
    const id = await project();
    await companyRepository(id);
    await put(R, id, [OWN]);
    sessionUser = R;
    const his = await request(app).get(`/api/projects/${id}`);
    sessionUser = U;
    const theirs = await request(app).get(`/api/projects/${id}`);
    sessionUser = null;
    expect(his.body.lockedRepositoryIds).toEqual([ORG]);
    expect(theirs.status).toBe(200);
    expect(theirs.body).not.toHaveProperty("lockedRepositoryIds");
  });

  it("unrestricted caller: no stamp, behaviour unchanged ([] removes every repository)", async () => {
    const id = await project();
    await put(R, id, [OWN]);
    const res = await put(U, id, [ORG]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).not.toHaveProperty("lockedRepositoryIds");
    expect(stamp(await byRepo(id, ORG))).toBeUndefined();
    expect(await byRepo(id, OWN)).toBeUndefined();
    expect((await put(U, id, [])).status).toBe(200);
    expect(await workspaces(id)).toEqual([]);
  });

  it("report: today's path (wide catalogue, no stamp, [] removes company repositories) and a record", async () => {
    await setMode("report");
    const id = await project();
    await companyRepository(id);
    const res = await put(R, id, [OWN]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).not.toHaveProperty("lockedRepositoryIds");
    expect(stamp(await byRepo(id, OWN))).toBeUndefined();
    expect(await byRepo(id, ORG)).toBeUndefined();
    const denials = await db.select({ id: activityLog.id }).from(activityLog).where(and(eq(activityLog.companyId, Y),
      eq(activityLog.responsibleUserId, R), eq(activityLog.action, MEMBER_RESTRICTION_DENIED_ACTION)));
    expect(denials.length).toBeGreaterThan(0);
  });

  describe("repositoryIds on project create", () => {
    const create = async (headers: Record<string, string>, repositoryIds: string[]) => {
      let call = request(app).post(`/api/companies/${Y}/projects`);
      for (const [name, value] of Object.entries(headers)) call = call.set(name, value);
      return call.send({ name: `New ${randomUUID().slice(0, 8)}`, color: "#6366f1", status: "planned", repositoryIds });
    };
    const session = async (userId: string, repositoryIds: string[]) => {
      sessionUser = userId;
      try { return await create({}, repositoryIds); } finally { sessionUser = null; }
    };

    it("his session: own repository is attached, stamped and primary", async () => {
      const res = await session(R, [OWN]);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const row = await byRepo(res.body.id, OWN);
      expect(stamp(row)).toBe(R);
      expect(row?.isPrimary).toBe(true);
    });

    it("his session: an organization repository is 422 and no project is written", async () => {
      const before = (await db.select({ id: projects.id }).from(projects).where(eq(projects.companyId, Y))).length;
      const res = await session(R, [ORG]);
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect((await db.select({ id: projects.id }).from(projects).where(eq(projects.companyId, Y))).length).toBe(before);
    });

    it("a run or key working for him: still 403 with repositoryIds", async () => {
      const token = createLocalAgentJwt(agentY, Y, "process", randomUUID(), R);
      expect((await create({ authorization: `Bearer ${token}` }, [OWN])).status).toBe(403);
      expect((await create({ authorization: `Bearer ${agentKey}` }, [OWN])).status).toBe(403);
    });

    it("switch off: his session with repositoryIds is refused as today", async () => {
      vi.stubEnv("PAPERCLIP_MEMBER_OWN_PROJECT_CONFIG", "off");
      const res = await session(R, [OWN]);
      expect(res.status).toBe(403);
      expect(res.body.code ?? res.body.details?.code).toBe("MEMBER_RESTRICTED");
    });

    it("unrestricted member: attached, not stamped", async () => {
      const res = await session(U, [ORG]);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(stamp(await byRepo(res.body.id, ORG))).toBeUndefined();
    });
  });
});

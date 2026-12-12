import { randomUUID } from "node:crypto";
import express, { Router } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  companySecrets,
  connectionGrants,
  createDb,
  heartbeatRuns,
  issues,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
  projectWorkspaces,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
  userSecretDefinitions,
  type Db,
} from "@paperclipai/db";
import { MEMBER_RESTRICTED_CODE } from "@paperclipai/shared";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { accessRoutes } from "../routes/access.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { resolveGitHubOperationCredentials } from "../services/github-operation-credentials.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { MEMBER_RESTRICTION_ROUTE_TABLE, createRouteClassifier } from "../services/member-restriction/route-table.js";
import { assertConnectorToolOpen, connectorRestrictionFor, personalConnectorIdsForPerson } from "../services/member-restriction/tool-gate.js";
import { projectGitAuthorizationService } from "../services/project-git-authorization.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const THIS_FILE = "server/src/__tests__/member-restriction-personal-connectors.test.ts";

const PERSONAL_CONNECTOR_ROUTES = [
  ["GET", "/api/companies/:companyId/tools/gallery"],
  ["GET", "/api/companies/:companyId/tools/apps/:galleryKey/preflight"],
  ["POST", "/api/companies/:companyId/tools/apps/connect"],
  ["POST", "/api/companies/:companyId/tools/apps/:connectionId/finalize-oauth-access"],
  ["POST", "/api/companies/:companyId/tools/apps/:connectionId/finish"],
  ["GET", "/api/companies/:companyId/tools/applications"],
  ["GET", "/api/companies/:companyId/tools/connections"],
  ["POST", "/api/companies/:companyId/tools/connections"],
  ["POST", "/api/companies/:companyId/tools/connections/:connectionId/start-authorization"],
  ["GET", "/api/tool-connections/:connectionId"],
  ["PATCH", "/api/tool-connections/:connectionId"],
  ["DELETE", "/api/tool-connections/:connectionId"],
  ["GET", "/api/tool-connections/:connectionId/grants"],
  ["POST", "/api/tool-connections/:connectionId/grants/installations"],
  ["DELETE", "/api/tool-connections/:connectionId/grants/:grantId"],
  ["GET", "/api/tool-connections/:connectionId/installs"],
  ["PUT", "/api/tool-connections/:connectionId/installs"],
  ["GET", "/api/tool-connections/:connectionId/catalog"],
  ["GET", "/api/tool-connections/:connectionId/profile-configuration"],
  ["POST", "/api/tool-connections/:connectionId/catalog/refresh"],
  ["POST", "/api/tool-connections/:connectionId/health-check"],
  ["POST", "/api/tool-connections/:connectionId/reconnect"],
  ["POST", "/api/tools/oauth/:connectionId/start"],
  ["GET", "/api/tools/oauth/callback"],
  ["GET", "/api/tools/oauth/cloud-connector/enrollment"],
  ["GET", "/api/tools/oauth/cloud-connector/callback"],
  ["GET", "/api/tools/oauth/paperclip-id/callback"],
] as const;

const vault = vi.hoisted(() => ({
  resolveUserSecretValue: vi.fn(async (_company: string, input: { responsibleUserId: string }) => ({
    value: `ghp_personal_${input.responsibleUserId}`,
  })),
  resolveSecretValue: vi.fn(async () => "ghp_company_or_dedicated"),
}));
vi.mock("../services/secrets.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/secrets.js")>();
  return {
    ...actual,
    secretService: (db: Parameters<typeof actual.secretService>[0]) => ({
      ...actual.secretService(db),
      ...vault,
    }),
  };
});

it("every personal-connector row of this file is open in the route table", async () => {
  const rows = MEMBER_RESTRICTION_ROUTE_TABLE.filter((entry) => entry.test === THIS_FILE);
  expect(rows.map((entry) => [entry.method, entry.path])).toEqual(PERSONAL_CONNECTOR_ROUTES);
  const classify = createRouteClassifier();
  for (const entry of rows) {
    expect(entry.class, `${entry.method} ${entry.path}`).toBe("open");
    const sample = entry.path.replace(/:([A-Za-z0-9_]+)/g, "11111111-1111-4111-8111-111111111111");
    const result = await classify(entry.method, sample);
    expect(result.kind === "matched" ? `${result.entry.method} ${result.entry.path}` : result.kind)
      .toBe(`${entry.method} ${entry.path}`);
  }
});

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("restricted member opt-in personal connectors and GitHub", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-personal-connectors-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(() => {
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  }, 60_000);

  async function seedFixture(options: { allowPersonalConnectors: boolean }) {
    const [company] = await db
      .insert(companies)
      .values({
        name: "Personal Connectors Co",
        issuePrefix: `PC${randomUUID().slice(0, 6).toUpperCase()}`,
        memberRestrictionMode: "enforce",
      })
      .returning();
    const companyId = company!.id;
    const ownerId = `owner-${randomUUID()}`;
    const restrictedId = `restricted-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values([
      { id: ownerId, name: "Owner", email: `${ownerId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
      { id: restrictedId, name: "Stean", email: `${restrictedId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now },
    ]);
    const [agent] = await db
      .insert(agents)
      .values({
        companyId,
        name: "Coder",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })
      .returning();
    const [ownerMembership, restrictedMembership] = await db
      .insert(companyMemberships)
      .values([
        { companyId, principalType: "user", principalId: ownerId, status: "active", membershipRole: "owner" },
        {
          companyId,
          principalType: "user",
          principalId: restrictedId,
          status: "active",
          membershipRole: "operator",
          restricted: true,
          restrictedPluginKeys: [],
          restrictedAgentIds: [agent!.id],
          restrictedAllowPersonalConnectors: options.allowPersonalConnectors,
        },
      ])
      .returning();

    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: ownerId,
      permissionKey: "users:manage_permissions",
    });

    const [ownerApp, orgApp, restrictedApp] = await db
      .insert(toolApplications)
      .values([
        { companyId, type: "rest_api", name: "Owner GitHub App", status: "active" },
        { companyId, type: "mcp_http", name: "Company Linear App", status: "active" },
        { companyId, type: "rest_api", name: "Stean GitHub App", status: "active" },
      ])
      .returning();

    const [ownerConn, orgConn, restrictedConn] = await db
      .insert(toolConnections)
      .values([
        {
          companyId,
          applicationId: ownerApp!.id,
          uid: randomUUID(),
          name: "Owner GitHub",
          connectionPurpose: "tool",
          transport: "rest_api",
          authKind: "oauth",
          credentialPolicy: "per_user",
          status: "active",
          enabled: true,
          createdByUserId: ownerId,
          config: { sourceTemplateKey: "github" },
          transportConfig: { sourceTemplateKey: "github" },
        },
        {
          companyId,
          applicationId: orgApp!.id,
          uid: randomUUID(),
          name: "Shared Linear",
          connectionPurpose: "tool",
          transport: "mcp_remote",
          authKind: "oauth",
          credentialPolicy: "shared",
          status: "active",
          enabled: true,
          createdByUserId: ownerId,
          config: { sourceTemplateKey: "linear" },
          transportConfig: { sourceTemplateKey: "linear" },
        },
        {
          companyId,
          applicationId: restrictedApp!.id,
          uid: randomUUID(),
          name: "Stean GitHub",
          connectionPurpose: "tool",
          transport: "rest_api",
          authKind: "oauth",
          credentialPolicy: "per_user",
          status: "active",
          enabled: true,
          createdByUserId: restrictedId,
          config: { sourceTemplateKey: "github" },
          transportConfig: { sourceTemplateKey: "github" },
        },
      ])
      .returning();

    await db.insert(toolConnectionInstalls).values([
      { companyId, connectionId: ownerConn!.id, targetType: "company", targetId: companyId, createdByUserId: ownerId },
      { companyId, connectionId: orgConn!.id, targetType: "company", targetId: companyId, createdByUserId: ownerId },
      { companyId, connectionId: restrictedConn!.id, targetType: "company", targetId: companyId, createdByUserId: restrictedId },
    ]);

    const secretIdOwner = randomUUID();
    const secretIdRestricted = randomUUID();
    const defIdOwner = randomUUID();
    const defIdRestricted = randomUUID();
    await db.insert(userSecretDefinitions).values([
      { id: defIdOwner, companyId, key: defIdOwner, name: "Owner GitHub OAuth" },
      { id: defIdRestricted, companyId, key: defIdRestricted, name: "Stean GitHub OAuth" },
    ]);
    await db.insert(companySecrets).values([
      {
        id: secretIdOwner,
        companyId,
        key: secretIdOwner,
        name: "Owner GitHub Token",
        scope: "user",
        ownerUserId: ownerId,
        userSecretDefinitionId: defIdOwner,
      },
      {
        id: secretIdRestricted,
        companyId,
        key: secretIdRestricted,
        name: "Stean GitHub Token",
        scope: "user",
        ownerUserId: restrictedId,
        userSecretDefinitionId: defIdRestricted,
      },
    ]);
    const [ownerGrant, orgGrant, restrictedGrant] = await db
      .insert(connectionGrants)
      .values([
        {
          companyId,
          connectionId: ownerConn!.id,
          kind: "user",
          subjectUserId: ownerId,
          status: "active",
          createdByUserId: ownerId,
          credentialSecretRefs: [{ configPath: "oauth.access_token", secretId: secretIdOwner }],
          providerTenant: {
            github: {
              userId: "gh-owner",
              login: "owner-gh",
              installationCount: 1,
              repositoryCount: 1,
              repositories: [{ id: "r1", fullName: "acme/owner-repo", private: true, installationId: "1" }],
            },
          },
        },
        {
          companyId,
          connectionId: orgConn!.id,
          kind: "organization",
          status: "active",
          isDefault: true,
          createdByUserId: ownerId,
          credentialSecretRefs: [],
        },
        {
          companyId,
          connectionId: restrictedConn!.id,
          kind: "user",
          subjectUserId: restrictedId,
          status: "active",
          createdByUserId: restrictedId,
          credentialSecretRefs: [{ configPath: "oauth.access_token", secretId: secretIdRestricted }],
          providerTenant: {
            github: {
              userId: "gh-stean",
              login: "stean-gh",
              installationCount: 1,
              repositoryCount: 1,
              repositories: [{ id: "r2", fullName: "stean/auditor", private: true, installationId: "2" }],
            },
          },
        },
      ])
      .returning();

    const [project] = await db
      .insert(projects)
      .values({
        companyId,
        name: "Humanaut - Agent Auditor 2",
        status: "in_progress",
        privacyOwnerUserId: restrictedId,
        gitAuthorizationGrantId: restrictedGrant!.id,
        gitAuthorizedByUserId: restrictedId,
      })
      .returning();

    await db.insert(projectAccessMembers).values({
      companyId,
      projectId: project!.id,
      subjectType: "user",
      subjectId: restrictedId,
    });

    const [workspace] = await db
      .insert(projectWorkspaces)
      .values({
        companyId,
        projectId: project!.id,
        name: "stean/auditor",
        isPrimary: true,
        repoUrl: "https://github.com/stean/auditor.git",
        metadata: { githubRepositoryId: "r2", githubRepositoryPrivate: true },
      })
      .returning();

    const [issue] = await db
      .insert(issues)
      .values({
        companyId,
        projectId: project!.id,
        title: "Audit repo",
        status: "todo",
        createdByUserId: restrictedId,
      })
      .returning();

    const [run] = await db
      .insert(heartbeatRuns)
      .values({
        companyId,
        agentId: agent!.id,
        issueId: issue!.id,
        status: "running",
        responsibleUserId: restrictedId,
        contextSnapshot: { issueId: issue!.id },
      })
      .returning();
    await initializeRunIdentity(db, {
      companyId,
      runId: run!.id,
      responsibleUserId: restrictedId,
      cause: "instruction",
    });

    return {
      companyId,
      ownerId,
      restrictedId,
      ownerMembership: ownerMembership!,
      restrictedMembership: restrictedMembership!,
      agentId: agent!.id,
      ownerConn: ownerConn!,
      orgConn: orgConn!,
      restrictedConn: restrictedConn!,
      ownerGrant: ownerGrant!,
      orgGrant: orgGrant!,
      restrictedGrant: restrictedGrant!,
      projectId: project!.id,
      workspaceId: workspace!.id,
      issueId: issue!.id,
      runId: run!.id,
    };
  }

  function createApp(getUser: () => string) {
    const app = express();
    app.use(express.json());
    app.use(
      actorMiddleware(db, {
        deploymentMode: "authenticated",
        resolveSession: async () => {
          const userId = getUser();
          return {
            session: { id: `sess-${userId}`, userId },
            user: { id: userId, name: userId, email: `${userId}@example.test` },
          };
        },
      }),
    );
    const api = Router();
    api.use(memberRestrictionRouteGuard(db));
    api.use(accessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [] }));
    api.use(toolAccessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private" }));
    app.use("/api", api);
    app.use(errorHandler);
    return app;
  }

  it("default (opt-in off): refuses all connector routes, background git auth, run GitHub credentials, and connector tools", async () => {
    const f = await seedFixture({ allowPersonalConnectors: false });
    const app = createApp(() => f.restrictedId);

    for (const [method, routePath] of PERSONAL_CONNECTOR_ROUTES) {
      const concretePath = routePath
        .replace(":companyId", f.companyId)
        .replace(":galleryKey", "github")
        .replace(":connectionId", f.restrictedConn.id)
        .replace(":grantId", f.restrictedGrant.id);
      const client = request(app);
      const reqTest =
        method === "GET"
          ? client.get(concretePath)
          : method === "POST"
            ? client.post(concretePath).send({ galleryKey: "github", grantKind: "user" })
            : method === "PATCH"
              ? client.patch(concretePath).send({ name: "Renamed" })
              : method === "PUT"
                ? client.put(concretePath).send({ scopeType: "company", enabled: true })
                : client.delete(concretePath);
      const res = await reqTest;
      expect(res.status, `${method} ${routePath}: ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body.code, `${method} ${routePath}`).toBe(MEMBER_RESTRICTED_CODE);
    }

    await expect(
      projectGitAuthorizationService(db).resolve(
        { companyId: f.companyId, projectId: f.projectId, workspaceId: f.workspaceId },
        { projectId: f.projectId, workspaceId: f.workspaceId, operation: "prepare" },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const runCreds = await resolveGitHubOperationCredentials(db, {
      companyId: f.companyId,
      runId: f.runId,
      agentId: f.agentId,
    });
    expect(runCreds.status).toBe("unavailable");
    expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();

    await expect(
      assertConnectorToolOpen(
        { db },
        { companyId: f.companyId, agentId: f.agentId, runId: f.runId },
        "github.list_repos",
        f.restrictedConn.id,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("opt-in on: exposes only own personal connections, blocks org/other connections, and enables own GitHub & personal connector tools", async () => {
    const f = await seedFixture({ allowPersonalConnectors: true });
    let currentUser = f.restrictedId;
    const app = createApp(() => currentUser);

    // Gallery returns personal-only capabilities and hides AI model providers.
    const gallery = await request(app).get(`/api/companies/${f.companyId}/tools/gallery`);
    expect(gallery.status, JSON.stringify(gallery.body)).toBe(200);
    expect(gallery.body.capabilities).toMatchObject({
      canCreateOrganizationGrant: false,
      canSetCompanyInstall: true,
    });
    expect(gallery.body.apps.some((a: { slug: string }) => a.slug === "github")).toBe(true);
    expect(gallery.body.apps.some((a: { tags?: string[] }) => a.tags?.includes("model-provider"))).toBe(false);

    // Connection list returns ONLY Stean's personal connection — never Owner's or Org's.
    const conns = await request(app).get(`/api/companies/${f.companyId}/tools/connections`);
    expect(conns.status, JSON.stringify(conns.body)).toBe(200);
    expect(conns.body.connections.map((c: { id: string }) => c.id)).toEqual([f.restrictedConn.id]);

    // Applications list returns ONLY Stean's personal app.
    const apps = await request(app).get(`/api/companies/${f.companyId}/tools/applications`);
    expect(apps.status, JSON.stringify(apps.body)).toBe(200);
    expect(apps.body.applications.map((a: { id: string }) => a.id)).toEqual([f.restrictedConn.applicationId]);

    // Own connection detail + grants succeed; Owner's and Org's return 404.
    const ownDetail = await request(app).get(`/api/tool-connections/${f.restrictedConn.id}`);
    expect(ownDetail.status, JSON.stringify(ownDetail.body)).toBe(200);
    expect(ownDetail.body.id).toBe(f.restrictedConn.id);

    const ownerDetail = await request(app).get(`/api/tool-connections/${f.ownerConn.id}`);
    expect(ownerDetail.status).toBe(404);
    const orgDetail = await request(app).get(`/api/tool-connections/${f.orgConn.id}`);
    expect(orgDetail.status).toBe(404);

    // Cannot mutate or delete Owner's or Org's connections.
    expect((await request(app).patch(`/api/tool-connections/${f.ownerConn.id}`).send({ name: "Hijacked" })).status).toBe(404);
    expect((await request(app).delete(`/api/tool-connections/${f.orgConn.id}`)).status).toBe(404);

    // Cannot create organization or dedicated agent connections.
    const orgCreate = await request(app)
      .post(`/api/companies/${f.companyId}/tools/apps/connect`)
      .send({ galleryKey: "github", grantKind: "organization" });
    expect(orgCreate.status).toBe(403);

    // Background project git authorization resolves Stean's own personal token!
    const bgToken = await projectGitAuthorizationService(db).resolve(
      { companyId: f.companyId, projectId: f.projectId, workspaceId: f.workspaceId },
      { projectId: f.projectId, workspaceId: f.workspaceId, operation: "prepare" },
    );
    expect(bgToken).toBe(`ghp_personal_${f.restrictedId}`);

    // Foreground run resolves Stean's own personal GitHub credentials!
    const runCreds = await resolveGitHubOperationCredentials(db, {
      companyId: f.companyId,
      runId: f.runId,
      agentId: f.agentId,
    });
    expect(runCreds.status).toBe("available");
    expect(runCreds.login).toBe("stean-gh");

    // Connector tool gate allows Stean's own personal connection and blocks Owner's and Org's!
    const restriction = await connectorRestrictionFor({ db }, { companyId: f.companyId, agentId: f.agentId, runId: f.runId });
    expect(restriction).toMatchObject({ personId: f.restrictedId, mode: "enforce", allowPersonalConnectors: true });
    const allowedIds = await personalConnectorIdsForPerson(db, f.companyId, f.restrictedId);
    expect([...allowedIds]).toEqual([f.restrictedConn.id]);

    await expect(
      assertConnectorToolOpen({ db }, { companyId: f.companyId, agentId: f.agentId, runId: f.runId }, "github.list_repos", f.restrictedConn.id),
    ).resolves.toBeUndefined();
    await expect(
      assertConnectorToolOpen({ db }, { companyId: f.companyId, agentId: f.agentId, runId: f.runId }, "github.list_repos", f.ownerConn.id),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertConnectorToolOpen({ db }, { companyId: f.companyId, agentId: f.agentId, runId: f.runId }, "linear.list_issues", f.orgConn.id),
    ).rejects.toMatchObject({ status: 403 });

    // Owner toggles the flag off via PUT /members/:id/restriction -> immediately revoked!
    currentUser = f.ownerId;
    const toggleOff = await request(app)
      .put(`/api/companies/${f.companyId}/members/${f.restrictedMembership.id}/restriction`)
      .send({ restricted: true, pluginKeys: [], agentIds: [f.agentId], allowPersonalConnectors: false });
    expect(toggleOff.status, JSON.stringify(toggleOff.body)).toBe(200);
    expect(toggleOff.body.restrictedAllowPersonalConnectors).toBe(false);

    currentUser = f.restrictedId;
    const afterOff = await request(app).get(`/api/companies/${f.companyId}/tools/connections`);
    expect(afterOff.status).toBe(403);
    expect(afterOff.body.code).toBe(MEMBER_RESTRICTED_CODE);
  });
});

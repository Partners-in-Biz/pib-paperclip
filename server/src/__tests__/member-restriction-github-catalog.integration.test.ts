import { randomUUID } from "node:crypto";
import {
  activityLog, applyPendingMigrations, authUsers, companies, companyMemberships, companySecrets, connectionGrants, createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, toolApplications, toolConnections,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { writeConnectionCredential } from "../services/connection-credentials.js";
import { syncConnectionCredentialBindings } from "../services/connection-credential-bindings.js";
import { toolAccessService } from "../services/tool-access.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-17397 plan 4.1 / 5.1 (PAR-17406): the GitHub repository catalogue and the
 * server-side GitHub reads for a restricted member under `enforce` show his own
 * grants only. Real resolver, real grants, real catalogue code; only the GitHub
 * HTTP edge is faked.
 */
const databaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_GITHUB_CATALOG_TEST_DATABASE_URL");
const support = databaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("restricted member GitHub catalogue (PAR-17406)", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const ownedCompanies: string[] = [];

  beforeAll(async () => {
    if (databaseUrl) await applyPendingMigrations(databaseUrl);
    else temporary = await startEmbeddedPostgresTestDatabase("paperclip-member-github-catalog-");
    db = createDb(databaseUrl ?? temporary.connectionString, { maxConnections: 3 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  beforeEach(() => { vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "01234567890123456789012345678901"); });
  afterEach(async () => {
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    for (const id of ownedCompanies.splice(0)) {
      await db.delete(companyMemberships).where(eq(companyMemberships.companyId, id));
      await db.delete(activityLog).where(eq(activityLog.companyId, id));
      await db.delete(companySecrets).where(eq(companySecrets.companyId, id));
      await db.delete(companies).where(eq(companies.id, id));
    }
  });
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });

  const ORG_TOKEN = "org-grant-token", OWN_TOKEN = "own-grant-token";

  async function fixture(mode: "off" | "report" | "enforce", restricted: boolean) {
    const userId = `member-${randomUUID()}`, otherId = `other-${randomUUID()}`;
    const [company] = await db.insert(companies).values({ name: "Catalog restriction", issuePrefix: `GR${randomUUID().slice(0, 6)}`, memberRestrictionMode: mode }).returning();
    ownedCompanies.push(company.id);
    for (const id of [userId, otherId]) await db.insert(authUsers).values({ id, name: id, email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: userId, status: "active", membershipRole: "member", restricted });
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: otherId, status: "active", membershipRole: "member" });
    const [application] = await db.insert(toolApplications).values({ companyId: company.id, name: "GitHub", type: "mcp_http" }).returning();
    const connect = async (name: string, credentialPolicy: string) => (await db.insert(toolConnections).values({
      companyId: company.id, applicationId: application.id, name, uid: randomUUID(), transport: "mcp_remote", authKind: "api_key",
      credentialPolicy, enabled: true, status: "active", config: { sourceTemplateKey: "github" },
    }).returning())[0];
    const grantedConnection = await connect("Granted GitHub", "shared");
    const ownConnection = await connect("Own GitHub", "per_user");
    const grant = async (kind: "user" | "organization", token: string, owner: string | null) => {
      const target = kind === "user" ? ownConnection : grantedConnection;
      const { secret } = await writeConnectionCredential(db, {
        companyId: company.id, connectionName: target.name, configPath: "authorization", label: token,
        value: token, ownerUserId: owner, actor: { userId: owner ?? otherId }, definitionKey: `${token}-definition`,
      });
      const [row] = await db.insert(connectionGrants).values({
        companyId: company.id, connectionId: target.id, kind, subjectUserId: owner,
        credentialSecretRefs: [{ configPath: "authorization", secretId: secret.id, versionSelector: "latest" }],
      }).returning();
      return row;
    };
    const orgGrant = await grant("organization", ORG_TOKEN, null);
    // A legacy shared connection has no grants at all.
    const legacy = await connect("Legacy shared GitHub", "shared");
    
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      const repo = (id: number, name: string) => ({ id, full_name: `acme/${name}`, private: true, owner: { type: "Organization" } });
      if (path === "/user/repos" || path.endsWith("/repositories")) {
        if (auth.includes(ORG_TOKEN)) return Response.json([repo(1, "org-repo")]);
        if (auth.includes(OWN_TOKEN)) return Response.json([repo(2, "own-repo")]);
        return Response.json([repo(3, "legacy-repo")]);
      }
      return Response.json({});
    });
    return { companyId: company.id, userId, otherId, grantedConnection, ownConnection, legacy, orgGrant, grant, fetchMock, service: toolAccessService(db) };
  }

  const names = (r: { repositories: Array<{ fullName: string }> }) => r.repositories.map(repo => repo.fullName);

  it("enforce: organization grant + legacy shared connection give him an empty catalogue", async () => {
    const f = await fixture("enforce", true);
    const result = await f.service.listGitHubRepositories(f.companyId, f.userId);
    expect(result).toMatchObject({ repositories: [], connectionCount: 0 });
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it("enforce: with an own grant he sees that grant's repositories only", async () => {
    const f = await fixture("enforce", true);
    await f.grant("user", OWN_TOKEN, f.userId);
    const result = await f.service.listGitHubRepositories(f.companyId, f.userId);
    expect(result.connectionCount).toBe(1);
    for (const [, init] of f.fetchMock.mock.calls) expect(new Headers((init as RequestInit)?.headers).get("authorization") ?? "").not.toContain(ORG_TOKEN);
    expect(names(result)).not.toContain("acme/org-repo");
    expect(names(result)).not.toContain("acme/legacy-repo");
  });

  it("enforce: gitHubReadGrantAccess (via githubReadGrantIds) refuses the organization grant for him", async () => {
    const f = await fixture("enforce", true);
    await expect(f.service.githubReadGrantIds(f.companyId, f.grantedConnection.id, f.userId)).rejects.toMatchObject({ status: 403 });
    await expect(f.service.githubReadGrantIds(f.companyId, f.legacy.id, f.userId)).rejects.toMatchObject({ status: 403 });
    expect(await f.service.githubReadConnectionIds(f.companyId, f.userId)).toEqual([]);
    const own = await f.grant("user", OWN_TOKEN, f.userId);
    expect(await f.service.githubReadGrantIds(f.companyId, f.ownConnection.id, f.userId)).toEqual([own.id]);
  });

  it("unrestricted member, mode off and mode report keep today's answer", async () => {
    for (const [mode, restricted] of [["enforce", false], ["off", true], ["report", true]] as const) {
      const f = await fixture(mode, restricted);
      const catalogue = await f.service.listGitHubRepositories(f.companyId, f.userId);
      expect(catalogue.connectionCount, `${mode}/${restricted}`).toBe(2); // organization grant connection + legacy shared
      expect(await f.service.githubReadGrantIds(f.companyId, f.grantedConnection.id, f.userId), `${mode}/${restricted}`).toEqual([f.orgGrant.id]);
      expect(await f.service.githubReadGrantIds(f.companyId, f.legacy.id, f.userId), `${mode}/${restricted}`).toEqual([null]);
      if (mode === "report") expect((await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId))).length, "report records").toBeGreaterThan(0);
    }
  });

  it("switch off (PAPERCLIP_MEMBER_OWN_PROJECT_CONFIG=off): unchanged for a restricted member", async () => {
    const f = await fixture("enforce", true);
    vi.stubEnv("PAPERCLIP_MEMBER_OWN_PROJECT_CONFIG", "off");
    expect((await f.service.listGitHubRepositories(f.companyId, f.userId)).connectionCount).toBe(2);
    expect(await f.service.githubReadGrantIds(f.companyId, f.grantedConnection.id, f.userId)).toEqual([f.orgGrant.id]);
  });

  it("restriction read throws: an error, never the wide list (catalogue and reads)", async () => {
    const f = await fixture("enforce", true);
    // An unreadable membership row makes the real resolver throw.
    await db.update(companyMemberships).set({ restrictedPluginKeys: {} as never })
      .where(eq(companyMemberships.principalId, f.userId));
    await expect(f.service.listGitHubRepositories(f.companyId, f.userId)).rejects.toMatchObject({ status: 503 });
    await expect(f.service.githubReadGrantIds(f.companyId, f.grantedConnection.id, f.userId)).rejects.toMatchObject({ status: 503 });
    await expect(f.service.githubReadConnectionIds(f.companyId, f.userId)).rejects.toMatchObject({ status: 503 });
    expect(f.fetchMock).not.toHaveBeenCalled();
  });
});

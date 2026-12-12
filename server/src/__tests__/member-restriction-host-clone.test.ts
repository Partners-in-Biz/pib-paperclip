import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, authUsers, companies, companyMemberships, connectionGrants, createDb, issues,
  projectAccessMembers, projects, projectWorkspaces, toolConnectionInstalls,
} from "@paperclipai/db";
import { createGitHubWorkspaceDeliveryResolver } from "../services/github-workspace-delivery.js";
import { MEMBER_RESTRICTION_DENIED_ACTION } from "../services/member-restriction/admin.js";
import {
  GITHUB_CREDENTIALS_RESTRICTED_REASON,
  GITHUB_CREDENTIALS_RULE_ID,
  PROJECT_GITHUB_CREDENTIALS_RESTRICTED_REASON,
} from "../services/member-restriction/github-credentials.js";
import { MEMBER_OWN_PROJECT_CONFIG_ENV } from "../services/member-restriction/own-project-config.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { projectGitAuthorizationService } from "../services/project-git-authorization.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { githubCredentialsFixture } from "./helpers/github-credentials-fixture.js";

/**
 * PAR-17409 (PAR-17397 stage 5, plan 4.4a, 5.4 first bullet, F10, F24, F25, R3):
 * with no run in scope, the project's stored GitHub authorization resolves for a
 * restricted authorizer only for a workspace he attached
 * (`metadata.attachedByUserId` = the authorizer) and only with the release
 * switch on. A company-owned workspace on the same project stays refused (4.6a
 * row 5), as does every case `eligible` already refuses. The run branch is
 * unchanged.
 *
 * Both callers of the stored-authorization branch are driven here: the plugin
 * host method `projects.resolveGitCredential` (prepare, inspect, remove) and the
 * GitHub delivery read (`github-workspace-delivery.ts`, inspect).
 */

const vault = vi.hoisted(() => ({
  resolveUserSecretValue: vi.fn(async (_company: string, input: { responsibleUserId: string }) => ({
    value: `test-token-${input.responsibleUserId}`,
  })),
  resolveSecretValue: vi.fn(async () => "test-dedicated-token"),
}));
vi.mock("../services/secrets.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/secrets.js")>();
  return { ...actual, secretService: (db: Parameters<typeof actual.secretService>[0]) => ({ ...actual.secretService(db), ...vault }) };
});

/** R is the restricted authorizer, O an unrestricted member of the same company. */
const R = "A", O = "B";
const HIS = "fixture/his", COMPANY = "fixture/company";
const OPERATIONS = ["prepare", "inspect", "remove"] as const;
const support = await getEmbeddedPostgresTestSupport();

describe("4.4a database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("4.4a: host clone of his own repository uses his stored authorization", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  const { seed, grant } = githubCredentialsFixture(() => db);

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-member-restriction-host-clone-");
    db = createDb(database.connectionString);
    await db.insert(authUsers).values([R, O].map((id) => ({
      id, name: id, email: `${id}@example.invalid`, createdAt: new Date(), updatedAt: new Date(),
    })));
  }, 60_000);
  afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  }, 60_000);

  /**
   * One project authorized by `authorizer` with two private repositories in his
   * grant: `his` (attached by him, the stage 3 stamp) and `company` (no stamp).
   * The authorizer is restricted (unless `restricted` is false) and may read the
   * project, so only rule 4.6a row 5 or 4.4a decides.
   */
  async function fixture(opts: { mode?: "enforce" | "report" | "off"; restricted?: boolean; authorizer?: string } = {}) {
    const authorizer = opts.authorizer ?? R;
    const input = await seed();
    const selected = await grant(input, authorizer);
    await db.insert(toolConnectionInstalls).values({
      companyId: input.companyId, connectionId: selected.connectionId, targetType: "company", targetId: input.companyId,
    });
    const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, selected.id));
    await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
      repositoryCount: 2, lastAccessRefreshAt: "2020-01-01T00:00:00Z",
      repositories: [
        { id: "1", fullName: HIS, installationId: "1", private: true },
        { id: "2", fullName: COMPANY, installationId: "1", private: true },
      ] } } }).where(eq(connectionGrants.id, selected.id));
    const [project] = await db.insert(projects).values({ companyId: input.companyId, name: "His project" }).returning();
    const workspace = async (fullName: string, id: string, stamp: string | null) => (await db.insert(projectWorkspaces).values({
      companyId: input.companyId, projectId: project.id, name: fullName, repoUrl: `https://github.com/${fullName}`,
      metadata: { githubRepositoryId: id, githubRepositoryUrl: `https://github.com/${fullName}`, githubRepositoryPrivate: true,
        ...(stamp ? { attachedByUserId: stamp } : {}) },
    }).returning())[0]!;
    const company = await workspace(COMPANY, "2", null);
    const his = await workspace(HIS, "1", authorizer);
    const service = projectGitAuthorizationService(db);
    // Consent is given before the restriction, as stage 4 lets him do in his own session.
    await service.set(input.companyId, project.id, authorizer, selected.id);
    await db.insert(projectAccessMembers).values({ companyId: input.companyId, projectId: project.id, subjectType: "user", subjectId: authorizer });
    if (opts.restricted !== false) {
      await db.update(companyMemberships).set({ restricted: true })
        .where(and(eq(companyMemberships.companyId, input.companyId), eq(companyMemberships.principalId, authorizer)));
    }
    await db.update(companies).set({ memberRestrictionMode: opts.mode ?? "enforce" }).where(eq(companies.id, input.companyId));
    vi.clearAllMocks();
    return { input, selected, project, his, company, service, authorizer };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  /** The plugin host method, scoped as `plugin-worker-manager.ts` scopes a workspace operation with no run. */
  async function hostResolve(f: Fixture, workspaceId: string, operation: (typeof OPERATIONS)[number]) {
    const eventBus = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {}, clear: () => {} }) } as never;
    const host = buildHostServices(db, `plugin-${randomUUID()}`, "pib.test", eventBus);
    try {
      return await host.projects.resolveGitCredential(
        { companyId: f.input.companyId, projectId: f.project.id, workspaceId },
        { invocationScope: { companyId: f.input.companyId, projectGit: { projectId: f.project.id, workspaceId, operation } } } as never,
      );
    } finally { host.dispose(); }
  }
  /** The GitHub delivery read; resolves the Authorization header it sent, or null when it sent none. */
  async function deliveryRead(f: Fixture, workspace: { id: string; repoUrl: string | null }) {
    const head = "a".repeat(40);
    let sent: string | null | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      sent = new Headers(init?.headers).get("authorization");
      return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: head } });
    });
    const credentialProvider = vi.fn(async () => ({ token: "company-token", source: "company_secret" as const, secretName: "GITHUB_TOKEN" }));
    const result = await createGitHubWorkspaceDeliveryResolver(db, { fetch, credentialProvider })({
      companyId: f.input.companyId, repoUrl: workspace.repoUrl, headSha: head, destinationRef: "refs/heads/main",
      projectSource: { projectId: f.project.id, workspaceId: workspace.id },
    });
    expect(credentialProvider).not.toHaveBeenCalled();
    return { result, sent: fetch.mock.calls.length ? sent ?? null : undefined };
  }
  async function denials(companyId: string) {
    return (await db.select().from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, MEMBER_RESTRICTION_DENIED_ACTION))))
      .map((row) => row.details);
  }
  const refusedByRow5 = { status: 403, message: PROJECT_GITHUB_CREDENTIALS_RESTRICTED_REASON };

  it("enforce, switch on: his repository resolves his token for prepare, inspect and remove; no denial", async () => {
    const f = await fixture();
    for (const operation of OPERATIONS) {
      expect(await hostResolve(f, f.his.id, operation), operation).toBe(`test-token-${R}`);
    }
    expect(await deliveryRead(f, f.his)).toEqual({ result: expect.objectContaining({ status: "delivered" }), sent: `Bearer test-token-${R}` });
    expect(await denials(f.input.companyId)).toEqual([]);
  });

  it("enforce: a company-owned workspace on the same project is refused before the credential store is read", async () => {
    const f = await fixture();
    for (const operation of OPERATIONS) {
      await expect(hostResolve(f, f.company.id, operation), operation).rejects.toMatchObject(refusedByRow5);
    }
    expect(await deliveryRead(f, f.company)).toEqual({ result: expect.objectContaining({ status: "unknown" }), sent: undefined });
    expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    // The activity log keeps one denial per person, rule and day (`recordMemberRestrictionDenial`).
    expect(await denials(f.input.companyId)).toEqual([expect.objectContaining({
      personId: R, ruleId: GITHUB_CREDENTIALS_RULE_ID, target: "project_git_authorization", objectId: f.project.id, mode: "enforce",
    })]);
  });

  it("enforce: another person's stamp, or a stamp that is not a string, is not his repository", async () => {
    const f = await fixture();
    for (const stamp of [O, [R], { id: R }, ""]) {
      await db.update(projectWorkspaces).set({ metadata: { ...f.his.metadata, attachedByUserId: stamp } })
        .where(eq(projectWorkspaces.id, f.his.id));
      await expect(hostResolve(f, f.his.id, "prepare"), JSON.stringify(stamp)).rejects.toMatchObject(refusedByRow5);
    }
    expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
  });

  it(`switch off (${MEMBER_OWN_PROJECT_CONFIG_ENV}=off): his repository is refused as today`, async () => {
    const f = await fixture();
    vi.stubEnv(MEMBER_OWN_PROJECT_CONFIG_ENV, "off");
    for (const operation of OPERATIONS) {
      await expect(hostResolve(f, f.his.id, operation), operation).rejects.toMatchObject(refusedByRow5);
    }
    expect(await deliveryRead(f, f.his)).toEqual({ result: expect.objectContaining({ status: "unknown" }), sent: undefined });
    expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
  });

  it.each(["grant revoked", "connector uninstalled", "member removed"])("%s: his repository is refused, no credential read", async (change) => {
    const f = await fixture();
    if (change === "grant revoked")
      await db.update(connectionGrants).set({ status: "revoked" }).where(eq(connectionGrants.id, f.selected.id));
    if (change === "connector uninstalled")
      await db.delete(toolConnectionInstalls).where(and(eq(toolConnectionInstalls.connectionId, f.selected.connectionId),
        eq(toolConnectionInstalls.targetType, "company")));
    if (change === "member removed")
      await db.update(companyMemberships).set({ status: "archived" })
        .where(and(eq(companyMemberships.companyId, f.input.companyId), eq(companyMemberships.principalId, R)));
    for (const operation of OPERATIONS) {
      await expect(hostResolve(f, f.his.id, operation), operation).rejects.toMatchObject({
        status: 403, message: expect.stringContaining("Project GitHub authorization is unavailable"),
      });
    }
    expect(await deliveryRead(f, f.his)).toEqual({ result: expect.objectContaining({ status: "unknown" }), sent: undefined });
    expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
  });

  it("run branch unchanged: R's run on his repository gets no token (4.6a row 5), and never his stored authorization", async () => {
    const f = await fixture();
    await db.update(issues).set({ projectId: f.project.id, projectWorkspaceId: f.his.id }).where(eq(issues.id, f.input.issueId));
    const scope = { projectId: f.project.id, workspaceId: f.his.id, operation: "prepare" as const, runId: f.input.runId, agentId: f.input.agentId };
    await expect(f.service.resolve({ companyId: f.input.companyId, projectId: f.project.id, workspaceId: f.his.id }, scope))
      .rejects.toMatchObject({ status: 403, message: GITHUB_CREDENTIALS_RESTRICTED_REASON });
    expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
  });

  it("public repository unchanged: his and the company's resolve no token and read nothing", async () => {
    const f = await fixture();
    const [saved] = await db.select().from(connectionGrants).where(eq(connectionGrants.id, f.selected.id));
    await db.update(connectionGrants).set({ providerTenant: { ...saved.providerTenant, github: { ...saved.providerTenant!.github!,
      repositories: saved.providerTenant!.github!.repositories!.map((repo) => ({ ...repo, private: false })) } } })
      .where(eq(connectionGrants.id, f.selected.id));
    for (const workspace of [f.his, f.company]) {
      await db.update(projectWorkspaces).set({ metadata: { ...workspace.metadata, githubRepositoryPrivate: false } })
        .where(eq(projectWorkspaces.id, workspace.id));
      expect(await hostResolve(f, workspace.id, "prepare")).toBeNull();
      expect(await deliveryRead(f, workspace)).toEqual({ result: expect.objectContaining({ status: "delivered" }), sent: null });
    }
    expect(vault.resolveUserSecretValue).not.toHaveBeenCalled();
    expect(await denials(f.input.companyId)).toEqual([]);
  });

  it("report: today's answer (his token) for both; the company workspace records one would-refuse, his repository none", async () => {
    const f = await fixture({ mode: "report" });
    expect(await hostResolve(f, f.his.id, "prepare")).toBe(`test-token-${R}`);
    expect(await denials(f.input.companyId)).toEqual([]);
    expect(await hostResolve(f, f.company.id, "prepare")).toBe(`test-token-${R}`);
    expect(await denials(f.input.companyId)).toEqual([expect.objectContaining({
      personId: R, ruleId: GITHUB_CREDENTIALS_RULE_ID, objectId: f.project.id, mode: "report",
    })]);
  });

  it.each([
    ["restricted at off", { mode: "off" as const }],
    ["unrestricted authorizer", { restricted: false, authorizer: O }],
  ])("%s: today's answer, his token for both workspaces, no denial", async (_name, opts) => {
    const f = await fixture(opts);
    for (const workspace of [f.his, f.company]) {
      expect(await hostResolve(f, workspace.id, "inspect")).toBe(`test-token-${f.authorizer}`);
    }
    expect(await denials(f.input.companyId)).toEqual([]);
  });
});

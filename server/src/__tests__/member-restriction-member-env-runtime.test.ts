import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express, { Router } from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, authUsers, companies, companyMemberships, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns,
  projectAccessMembers, projectMemberEnv, projects, userSecretDefinitions,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { apiRouteNotFound } from "../routes/api-not-found.js";
import { projectRoutes } from "../routes/projects.js";
import { companySkillService } from "../services/company-skills.js";
import { environmentService } from "../services/environments.js";
import { prepareHeartbeatExecutionConfiguration } from "../services/heartbeat/execution-configuration.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { MEMBER_OWN_PROJECT_CONFIG_ENV } from "../services/member-restriction/own-project-config.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { secretService } from "../services/secrets.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-17411 (PAR-17397 stage 7, plan 4.5, 5.5 run-time half, F14, F18): a
 * restricted member's private env ("My env") reaches runs that work for him,
 * and only those. His env is written through the real `PUT member-env` route
 * (real auth middleware, real route guard, real resolver), and the run is
 * prepared through the real `prepareHeartbeatExecutionConfiguration` with the
 * real secret service: nothing between the two is mocked or patched.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("member env run-time database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("a restricted member's My env at run time (PAR-17411)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let home = "";
  let sessionUser: string | null = null;
  const previous = { home: process.env.PAPERCLIP_HOME, keyFile: process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE };
  const tag = randomUUID().slice(0, 8);
  const R = `restricted-${tag}`, R2 = `restricted-two-${tag}`, O = `owner-${tag}`;
  let Y = "", agentId = "";

  const put = async (userId: string, projectId: string, bindings: Record<string, unknown>) => {
    sessionUser = userId;
    try {
      const res = await request(app).put(`/api/projects/${projectId}/member-env`).send({ bindings });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    } finally { sessionUser = null; }
  };
  /** A project R, R2 and O can edit, with `env` as its shared env. */
  const project = async (env: Record<string, unknown> | null = null) => {
    const [row] = await db.insert(projects).values({
      companyId: Y, name: `Env ${randomUUID().slice(0, 8)}`, privacyOwnerUserId: O, ...(env ? { env } : {}),
    }).returning();
    await db.insert(projectAccessMembers).values([R, R2].map((subjectId) => ({ companyId: Y, projectId: row!.id, subjectType: "user", subjectId })));
    return row!;
  };
  /** His own value of a personal secret, as `POST me/user-secrets` stores it. */
  const personalValue = (userId: string, definitionKey: string, value: string) =>
    secretService(db).createCurrentUserSecretValue(Y, userId, { definitionKey, value }, { userId, agentId: null });

  /** Prepares a run of the shared agent on `project` working for `person`, as the heartbeat does. */
  async function runFor(
    projectRow: { id: string; env: unknown },
    person: string | null,
    trust: "standard" | "low_trust" = "standard",
    agentEnv: Record<string, unknown> | null = null,
  ) {
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: Y, agentId, scopeKind: "issue", status: "running", responsibleUserId: person, contextSnapshot: {},
    }).returning();
    const environment = await environmentService(db).ensureLocalEnvironment();
    const trustPreset = trust === "standard"
      ? { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} }
      : { kind: "low_trust_review", preset: LOW_TRUST_REVIEW_PRESET, sourcePresets: {},
          boundary: { mode: LOW_TRUST_REVIEW_PRESET, companyId: Y, issueIds: [], allowedSecretBindingIds: [] } };
    const prepared = await prepareHeartbeatExecutionConfiguration(db, {
      run: run!, agent: agent!,
      task: { issueId: null, context: {}, responsibleUserId: person,
        acceptedPlanContinuationWake: false, acceptedPlanWakeRoutingDecision: null,
        taskProjectContext: { id: projectRow.id, env: projectRow.env ?? null },
        routineEnvContext: { routineId: null, env: null, responsibleUserId: null } },
      config: { sourceWorkspaceConfig: agentEnv ? { env: agentEnv } : {}, aiBinding: undefined },
      policy: { trustPreset, useIsolatedTaskDirectory: false, explicitTaskDirectory: false, requestedExecutionWorkspaceMode: "shared_workspace" },
      environment: { selectedEnvironmentId: environment.id, selectedEnvironmentForConfig: environment,
        resolvedInstanceSettings: await instanceSettingsService(db).get(), persistedNativeExecutionInput: null },
      services: { secretsSvc: secretService(db), companySkills: companySkillService(db), appendRunEvent: vi.fn(),
        finalizeAiConnectionBusyDeferral: vi.fn() },
      onFailureSecretsResolved: () => {}, onManagedAiRuntimeAcquired: () => {}, onIdentityRedactorPrepared: () => {},
    } as Parameters<typeof prepareHeartbeatExecutionConfiguration>[1]);
    if (!prepared.prepared) throw new Error("configuration was not prepared");
    return { env: (prepared.resolvedConfig.env ?? {}) as Record<string, string>, secretKeys: prepared.secretKeys };
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-restricted-member-env-runtime-");
    db = createDb(tempDb.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-member-env-runtime-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(home, "master.key");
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
    api.use(Router().use(apiRouteNotFound));
    app.use("/api", api);
    app.use(errorHandler);

    const [y] = await db.insert(companies).values({ name: "Y", issuePrefix: `Y${tag.toUpperCase().slice(0, 6)}`, memberRestrictionMode: "enforce" }).returning();
    Y = y!.id;
    const now = new Date();
    await db.insert(authUsers).values([R, R2, O].map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId: Y, principalType: "user", principalId: O, status: "active", membershipRole: "owner" },
      ...[R, R2].map((principalId) => ({ companyId: Y, principalType: "user", principalId, status: "active", membershipRole: "operator", restricted: true })),
    ]);
    await db.insert(userSecretDefinitions).values([
      { companyId: Y, key: "MY_PAT", name: "My PAT", status: "active" },
      { companyId: Y, key: "UNSET_PAT", name: "Unset PAT", status: "active" },
    ]);
    const [agent] = await db.insert(agents).values({ companyId: Y, name: "Shared", role: "engineer", adapterType: "paperclip_runner", adapterConfig: {} }).returning();
    agentId = agent!.id;
    await personalValue(R, "MY_PAT", "r-own-token");
    await personalValue(R2, "MY_PAT", "r2-own-token");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(() => { sessionUser = null; vi.unstubAllEnvs(); });
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
    if (previous.home === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = previous.home;
    if (previous.keyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previous.keyFile;
    if (home) await rm(home, { recursive: true, force: true });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  const myEnv = { LOG_LEVEL: "debug", MY_TOKEN: { type: "user_secret_ref", key: "MY_PAT" } };

  it("create then run, no patch: a run that works for him gets his plain key and his personal secret", async () => {
    const p = await project();
    await put(R, p.id, myEnv);
    const run = await runFor(p, R);
    expect(run.env).toMatchObject({ LOG_LEVEL: "debug", MY_TOKEN: "r-own-token" });
    expect(run.secretKeys.has("MY_TOKEN")).toBe(true);
    expect(run.secretKeys.has("LOG_LEVEL")).toBe(false);
  });

  it("a colleague's run on the same project gets none of his keys; her own same key resolves to her value", async () => {
    const p = await project();
    await put(R, p.id, myEnv);
    await put(R2, p.id, { MY_TOKEN: { type: "user_secret_ref", key: "MY_PAT" } });
    const hers = await runFor(p, R2);
    expect(hers.env.MY_TOKEN).toBe("r2-own-token");
    expect(hers.env).not.toHaveProperty("LOG_LEVEL");
    const owners = await runFor(p, O);
    expect(owners.env).not.toHaveProperty("LOG_LEVEL");
    expect(owners.env).not.toHaveProperty("MY_TOKEN");
    expect((await runFor(p, R)).env).toMatchObject({ LOG_LEVEL: "debug", MY_TOKEN: "r-own-token" });
  });

  it("a key also in the shared env keeps the shared value", async () => {
    const p = await project({ LOG_LEVEL: { type: "plain", value: "shared" }, MY_TOKEN: { type: "plain", value: "shared-token" } });
    await put(R, p.id, { ...myEnv, ONLY_MINE: "mine" });
    const run = await runFor(p, R);
    expect(run.env).toMatchObject({ LOG_LEVEL: "shared", MY_TOKEN: "shared-token", ONLY_MINE: "mine" });
    expect(JSON.stringify(run.env)).not.toContain("r-own-token");
  });

  it("a shared key is dropped from his env before resolution: his unset personal secret there does not stop the run", async () => {
    const p = await project({ MY_TOKEN: { type: "plain", value: "shared-token" } });
    await put(R, p.id, { MY_TOKEN: { type: "user_secret_ref", key: "UNSET_PAT" } });
    expect((await runFor(p, R)).env.MY_TOKEN).toBe("shared-token");
  });

  it("plan section 10: with the company's mode moved to off or report, his row keeps applying to his runs", async () => {
    const p = await project();
    await put(R, p.id, { LOG_LEVEL: "debug" });
    try {
      for (const mode of ["off", "report"] as const) {
        await db.update(companies).set({ memberRestrictionMode: mode }).where(eq(companies.id, Y));
        expect((await runFor(p, R)).env.LOG_LEVEL, mode).toBe("debug");
        expect((await runFor(p, O)).env, mode).not.toHaveProperty("LOG_LEVEL");
      }
    } finally {
      await db.update(companies).set({ memberRestrictionMode: "enforce" }).where(eq(companies.id, Y));
    }
  });

  it("a key the agent's own env sets keeps the company value too", async () => {
    const p = await project();
    await put(R, p.id, { API_BASE: "https://his.example", ONLY_MINE: "mine" });
    const run = await runFor(p, R, "standard", { API_BASE: { type: "plain", value: "https://company.example" } });
    expect(run.env).toMatchObject({ API_BASE: "https://company.example", ONLY_MINE: "mine" });
  });

  it("switch off: no member env is applied", async () => {
    const p = await project();
    await put(R, p.id, myEnv);
    vi.stubEnv(MEMBER_OWN_PROJECT_CONFIG_ENV, "off");
    const run = await runFor(p, R);
    expect(run.env).not.toHaveProperty("LOG_LEVEL");
    expect(run.env).not.toHaveProperty("MY_TOKEN");
  });

  it("a run with no person gets no member env", async () => {
    const p = await project();
    await put(R, p.id, { LOG_LEVEL: "debug" });
    const run = await runFor(p, null);
    expect(run.env).not.toHaveProperty("LOG_LEVEL");
  });

  it("pre-dispatch: his personal secret with no value stops the run as configuration incomplete at his path", async () => {
    const p = await project();
    await put(R, p.id, { NEEDS_IT: { type: "user_secret_ref", key: "UNSET_PAT" } });
    await expect(runFor(p, R)).rejects.toMatchObject({
      message: expect.stringContaining(`memberEnv.${R}.NEEDS_IT`),
    });
    // A colleague's run on the same project is not stopped by his gap.
    await expect(runFor(p, O)).resolves.toBeDefined();
  });

  it("low-trust: his plain key applies; his personal secret is refused with a clear error", async () => {
    const p = await project();
    await put(R, p.id, { LOG_LEVEL: "debug" });
    expect((await runFor(p, R, "low_trust")).env).toMatchObject({ LOG_LEVEL: "debug" });
    await put(R, p.id, myEnv);
    await expect(runFor(p, R, "low_trust")).rejects.toMatchObject({
      status: 422, details: { code: "low_trust_member_env_secret_denied", key: "MY_TOKEN" },
    });
  });

  it("a stored row is filtered at run time: run-time strip names, provider keys and company secrets never apply", async () => {
    const p = await project();
    await db.insert(projectMemberEnv).values({ companyId: Y, projectId: p.id, userId: R, env: {
      BASH_ENV: { type: "plain", value: "/tmp/x.sh" },
      PAPERCLIP_API_KEY: { type: "plain", value: "forged" },
      OPENAI_API_KEY: { type: "plain", value: "his-provider-key" },
      COMPANY_THING: { type: "secret_ref", secretId: randomUUID() },
      KEPT: { type: "plain", value: "yes" },
    } });
    const run = await runFor(p, R);
    expect(run.env.KEPT).toBe("yes");
    expect(run.env.BASH_ENV).toBeUndefined();
    expect(run.env.PAPERCLIP_API_KEY).not.toBe("forged");
    expect(run.env.OPENAI_API_KEY).not.toBe("his-provider-key");
    expect(run.env).not.toHaveProperty("COMPANY_THING");
  });
});

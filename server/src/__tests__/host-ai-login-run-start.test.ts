import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, aiConnectionDefaults, aiProviderDefaults, authUsers, companies, companyMemberships, connectionGrants, createDb, environments, heartbeatRuns, issues, projects, toolConnections,
} from "@paperclipai/db";
import { agentInheritedEnv } from "@paperclipai/adapter-utils/server-utils";
import { aiConnectionBindingSchema, type Environment } from "@paperclipai/shared";
import { registerServerAdapter, unregisterServerAdapter, type AdapterExecutionContext } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { prepareHeartbeatExecutionConfiguration, type HeartbeatExecutionConfigurationInput } from "../services/heartbeat/execution-configuration.js";
import { aiConnectionService } from "../services/ai-connections.js";
import * as aiRuntime from "../services/ai-connection-runtime.js";
import { secretService } from "../services/secrets.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { companySkillService } from "../services/company-skills.js";
import { companyService } from "../services/companies.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { environmentService } from "../services/environments.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";
import { systemCausingActor } from "../services/heartbeat/causing-actor.js";

/**
 * PAR-16389 (plan PAR-16383 rev 2, section 7 S1): the run-start refusal for
 * organizations with `host_ai_login_allowed = false`, driven through real
 * heartbeat preparation and adapter dispatch.
 */
const support = recoveryPostgresSupport;
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping host AI login run-start tests: ${support.reason}`);

type Failure = { name?: string; resultJson?: { configurationIncomplete?: { reason?: string } } };
const reasonOf = (error: unknown) => (error as Failure | null)?.resultJson?.configurationIncomplete?.reason ?? null;

describePostgres("host AI login guardrail at run start", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const captured = new Map<string, AdapterExecutionContext>();
  const inspect = new Map<string, (input: AdapterExecutionContext) => Promise<void>>();
  const adapterType = "claude_local";
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("host-ai-login-run-start-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-host-ai-login-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    // Stands in for the Claude CLI: records the dispatch instead of starting a child.
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        captured.set(input.runId, input);
        if (typeof input.context.issueId === "string") {
          await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, input.context.issueId));
        }
        await inspect.get(input.agent.id)?.(input);
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 60_000);
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seed(opts: { allowed: boolean; managed: boolean; taskEnv?: Record<string, string> }) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), projectId = randomUUID();
    const userId = `host-ai-user-${companyId}`;
    const credential = `fixture-anthropic-key-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Host AI user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Host AI fixture", issuePrefix: `H${companyId.slice(0, 6)}`, hostAiLoginAllowed: opts.allowed });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    const account = opts.managed ? await aiConnectionService(db).save(companyId, userId, {
      provider: "anthropic", method: "api_key", ownership: "personal", name: "Member key", apiKey: credential, agentIds: [], allAgents: true,
    }, credential) : null;
    await db.insert(projects).values({ id: projectId, companyId, name: "Host AI project" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Host AI agent", adapterType, status: "idle",
      adapterConfig: { model: "claude-fixture" },
      runtimeConfig: account ? { aiConnection: { provider: "anthropic", method: "api_key", mode: "delegated", connectionId: account.connectionId, grantId: account.grantId } } : {},
    });
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Host AI fixture", status: "todo", assigneeAgentId: agentId,
      responsibleUserId: userId, issueNumber: 1,
      assigneeAdapterOverrides: opts.taskEnv ? { adapterConfig: { env: opts.taskEnv } } : null });
    return { companyId, agentId, issueId, userId, credential, account };
  }

  async function execute(f: { agentId: string; issueId: string }) {
    const run = await heartbeat.wakeup(f.agentId, { causingActor: systemCausingActor("unattributed"), source: "on_demand", triggerDetail: "manual", reason: "manual",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    return { finished, input: captured.get(run!.id) };
  }

  /** Calls preparation directly so the resolved inputs differ from the stored agent row. */
  async function prepareDirect(f: Awaited<ReturnType<typeof seed>>, opts: {
    aiBinding?: HeartbeatExecutionConfigurationInput["config"]["aiBinding"];
    environment?: Environment | null;
    resumed?: boolean;
    database?: Parameters<typeof prepareHeartbeatExecutionConfiguration>[0];
  } = {}) {
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, scopeKind: "issue",
      status: "running", runtimeMode: opts.resumed ? "native" : undefined, contextSnapshot: { issueId: f.issueId } }).returning();
    const environment = opts.environment === undefined ? await environmentService(db).ensureLocalEnvironment() : opts.environment;
    const secretsResolved = vi.fn(), redactorPrepared = vi.fn();
    const prepare = vi.spyOn(aiRuntime, "prepareManagedAiRuntime");
    const outcome = await prepareHeartbeatExecutionConfiguration(opts.database ?? db, {
      run, agent, task: { issueId: f.issueId, context: {}, responsibleUserId: f.userId,
        acceptedPlanContinuationWake: false, acceptedPlanWakeRoutingDecision: null, taskProjectContext: null,
        routineEnvContext: { routineId: null, env: null, responsibleUserId: null } },
      config: { sourceWorkspaceConfig: agent.adapterConfig as Record<string, unknown>, aiBinding: opts.aiBinding },
      policy: { trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        useIsolatedTaskDirectory: false, explicitTaskDirectory: false, requestedExecutionWorkspaceMode: "shared_workspace" },
      environment: { selectedEnvironmentId: environment?.id ?? null, selectedEnvironmentForConfig: environment,
        resolvedInstanceSettings: await instanceSettingsService(db).get(),
        persistedNativeExecutionInput: opts.resumed
          ? { schema: "paperclip.native-execution-input.v7", homeMode: "isolated" } as unknown as HeartbeatExecutionConfigurationInput["environment"]["persistedNativeExecutionInput"]
          : null },
      services: { secretsSvc: secretService(db), companySkills: companySkillService(db), appendRunEvent: vi.fn(), finalizeAiConnectionBusyDeferral: vi.fn() },
      onFailureSecretsResolved: secretsResolved, onManagedAiRuntimeAcquired: vi.fn(), onIdentityRedactorPrepared: redactorPrepared,
    }).then(() => null, (error: unknown) => error);
    return { outcome, secretsResolved, redactorPrepared, prepare };
  }

  it("refuses a claude_local agent without a connection in a not-allowed organization and starts no child", async () => {
    const f = await seed({ allowed: false, managed: false });
    const { finished, input } = await execute(f);
    expect(input).toBeUndefined();
    expect(finished.status).toBe("failed");
    expect(JSON.stringify(finished.resultJson)).toContain("host_ai_login_not_allowed");
  });

  it("runs the same agent in an allowed organization (positive control)", async () => {
    const f = await seed({ allowed: true, managed: false });
    const { finished, input } = await execute(f);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    expect(input).toBeDefined();
  });

  it("admits a managed API-key agent in a not-allowed organization; no host provider variable and no task override reaches the child", async () => {
    const hostValues = { ANTHROPIC_CUSTOM_HEADERS: "x-host: 1", CURSOR_API_KEY: "host-cursor", GEMINI_FOO: "host-gemini",
      GH_TOKEN: "host-gh", GOOGLE_APPLICATION_CREDENTIALS: "/host/gcp.json" };
    for (const [key, value] of Object.entries(hostValues)) vi.stubEnv(key, value);
    const f = await seed({ allowed: false, managed: true,
      taskEnv: { HOME: "/home/paperclip", CLAUDE_CONFIG_DIR: "/home/paperclip/.claude", ANTHROPIC_API_KEY: "task-override-key" } });
    let child: Record<string, string | undefined> = {};
    inspect.set(f.agentId, async input => {
      // The adapter composes the child exactly like claude_local's execute.ts.
      child = { ...agentInheritedEnv(), ...(input.config.env as Record<string, string>) };
    });
    const { finished, input } = await execute(f);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    expect(input).toBeDefined();
    for (const key of Object.keys(hostValues)) expect(child[key] ?? "", key).toBe("");
    expect(child.HOME).not.toBe("/home/paperclip");
    expect(child.HOME).toBe(path.dirname(String(child.CLAUDE_CONFIG_DIR)));
    expect(child.CLAUDE_CONFIG_DIR).not.toBe("/home/paperclip/.claude");
    expect(child.ANTHROPIC_API_KEY).toBe(f.credential);
  });

  it("leaves the child of a managed agent in an allowed organization unchanged", async () => {
    vi.stubEnv("CURSOR_API_KEY", "host-cursor");
    vi.stubEnv("GEMINI_FOO", "host-gemini");
    const f = await seed({ allowed: true, managed: true });
    let child: Record<string, string | undefined> = {};
    inspect.set(f.agentId, async input => { child = { ...agentInheritedEnv(), ...(input.config.env as Record<string, string>) }; });
    const { finished } = await execute(f);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    expect(child).toMatchObject({ CURSOR_API_KEY: "host-cursor", GEMINI_FOO: "host-gemini", ANTHROPIC_API_KEY: f.credential });
  });

  it.each(["deleted", "disabled", "another organization's"] as const)("stops a run whose %s connection cannot be prepared (no unmanaged fallback)", async kind => {
    const f = await seed({ allowed: false, managed: true });
    if (kind === "deleted") {
      await db.delete(aiConnectionDefaults).where(eq(aiConnectionDefaults.grantId, f.account!.grantId));
      await db.delete(aiProviderDefaults).where(eq(aiProviderDefaults.grantId, f.account!.grantId));
      await db.delete(connectionGrants).where(eq(connectionGrants.connectionId, f.account!.connectionId));
      await db.delete(toolConnections).where(eq(toolConnections.id, f.account!.connectionId));
    } else if (kind === "disabled") {
      await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, f.account!.connectionId));
    } else {
      const other = await seed({ allowed: true, managed: true });
      await db.update(agents).set({ runtimeConfig: { aiConnection: { provider: "anthropic", method: "api_key", mode: "delegated",
        connectionId: other.account!.connectionId, grantId: other.account!.grantId } } }).where(eq(agents.id, f.agentId));
    }
    const { finished, input } = await execute(f);
    expect(input).toBeUndefined();
    expect(finished.status).not.toBe("succeeded");
    expect(JSON.stringify(finished.resultJson)).toContain("ai_connection_unavailable");
  });

  it("judges the resolved binding, not the stored agent row", async () => {
    const f = await seed({ allowed: false, managed: true });
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const stored = aiConnectionBindingSchema.parse(agent.runtimeConfig!.aiConnection);
    const unresolved = await prepareDirect(f, { aiBinding: undefined });
    expect(reasonOf(unresolved.outcome)).toBe("host_ai_login_not_allowed");
    expect(unresolved.secretsResolved).not.toHaveBeenCalled();
    expect(unresolved.prepare).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    const resolved = await prepareDirect(f, { aiBinding: stored });
    expect(reasonOf(resolved.outcome)).not.toBe("host_ai_login_not_allowed");
    expect(resolved.prepare).toHaveBeenCalledOnce();
  });

  it("judges the resolved environment: a sandbox is admitted, the local environment is refused", async () => {
    const f = await seed({ allowed: false, managed: false });
    const [sandbox] = await db.insert(environments).values({ name: `Sandbox ${f.companyId}`, driver: "sandbox", status: "active",
      config: { provider: "fixture" } }).returning();
    const remote = await prepareDirect(f, { environment: sandbox as unknown as Environment });
    expect(reasonOf(remote.outcome)).not.toBe("host_ai_login_not_allowed");
    const local = await prepareDirect(f, {});
    expect(reasonOf(local.outcome)).toBe("host_ai_login_not_allowed");
    const missing = await prepareDirect(f, { environment: null });
    expect(reasonOf(missing.outcome)).toBe("host_ai_login_not_allowed");
  });

  it("refuses a resumed native run of an organization that was switched off", async () => {
    const f = await seed({ allowed: true, managed: false });
    expect(reasonOf((await prepareDirect(f, { resumed: true })).outcome)).not.toBe("host_ai_login_not_allowed");
    await db.update(companies).set({ hostAiLoginAllowed: false }).where(eq(companies.id, f.companyId));
    const resumed = await prepareDirect(f, { resumed: true });
    expect(reasonOf(resumed.outcome)).toBe("host_ai_login_not_allowed");
    expect(resumed.secretsResolved).not.toHaveBeenCalled();
  });

  it.each([
    ["the flag read throws", () => ({ from: () => ({ where: () => Promise.reject(new Error("db down")) }) })],
    ["the company row is missing", () => ({ from: () => ({ where: () => Promise.resolve([]) }) })],
  ] as const)("fails closed when %s", async (_name, policyRead) => {
    // Allowed on disk: only the fail-closed branch can refuse this run.
    const f = await seed({ allowed: true, managed: false });
    const database = new Proxy(db, {
      get(target, property) {
        if (property === "select") {
          return (fields?: Record<string, unknown>) => fields && "hostAiLoginAllowed" in fields && Object.keys(fields).length === 1
            ? policyRead()
            : target.select(fields as never);
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const { outcome, secretsResolved, redactorPrepared } = await prepareDirect(f, { database });
    expect(reasonOf(outcome)).toBe("host_ai_login_policy_unavailable");
    expect(secretsResolved).not.toHaveBeenCalled();
    expect(redactorPrepared).not.toHaveBeenCalled();
  });

  it("N11: a paused agent is not started by a timer, an assignment, a mention or a routine", async () => {
    const f = await seed({ allowed: true, managed: false });
    await db.update(agents).set({ status: "paused", runtimeConfig: { heartbeat: { enabled: true, intervalSec: 60 } },
      lastHeartbeatAt: new Date(Date.now() - 3_600_000) }).where(eq(agents.id, f.agentId));
    const attempt = async (wake: () => Promise<unknown>) => { await wake().catch(() => null); await heartbeat.drainActiveRunExecutions(); };
    await attempt(() => heartbeat.tickTimers(new Date()));
    await attempt(() => heartbeat.wakeup(f.agentId, { causingActor: systemCausingActor("unattributed"), source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } }));
    await attempt(() => heartbeat.wakeup(f.agentId, { causingActor: systemCausingActor("unattributed"), source: "automation", triggerDetail: "system", reason: "issue_comment_mentioned",
      payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId, wakeReason: "issue_comment_mentioned" } }));
    // Routine dispatch wakes its new issue through this helper (routines.ts).
    await attempt(async () => queueIssueAssignmentWakeup({ heartbeat, issue: { id: f.issueId, assigneeAgentId: f.agentId, status: "todo" },
      reason: "issue_assigned", mutation: "create", contextSource: "routine.dispatch", requestedByActorType: "system", rethrowOnError: true }));
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId));
    expect(runs.filter(run => ["queued", "running", "succeeded", "failed"].includes(run.status))).toEqual([]);
    expect([...captured.values()].filter(input => input.agent.id === f.agentId)).toEqual([]);
    // Positive control: the same agent, resumed, is due for the timer and started by the same assignment wake.
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    expect((await heartbeat.tickTimers(new Date())).enqueued).toBeGreaterThanOrEqual(1);
    await heartbeat.drainActiveRunExecutions();
    const { finished } = await execute(f);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
  });

  it("migration default: an insert without the column yields allowed, and the API object carries the flag", async () => {
    const id = randomUUID();
    await db.execute(sql`insert into companies (id, name, issue_prefix) values (${id}, 'Old insert', ${`O${id.slice(0, 6)}`})`);
    const [row] = await db.select({ allowed: companies.hostAiLoginAllowed }).from(companies).where(eq(companies.id, id));
    expect(row.allowed).toBe(true);
    const svc = companyService(db);
    expect(await svc.getById(id)).toMatchObject({ id, hostAiLoginAllowed: true });
    const created = await svc.create({ name: "Created not allowed", issuePrefix: `N${id.slice(0, 6)}`, hostAiLoginAllowed: false });
    expect(created).toMatchObject({ hostAiLoginAllowed: false });
    expect(await svc.getById(created.id)).toMatchObject({ hostAiLoginAllowed: false });
  });
});

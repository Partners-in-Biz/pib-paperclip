import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  invites,
  issueAccessPeople,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import { buildHostServices } from "../services/plugin-host-services.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const pluginId = "plugin-record-id";

function createEventBusStub() {
  return {
    forPlugin() {
      return {
        emit: vi.fn(),
        subscribe: vi.fn(),
        clear: vi.fn(),
      };
    },
  } as any;
}

async function createCompany(db: ReturnType<typeof createDb>, prefix: string) {
  return db
    .insert(companies)
    .values({
      name: `${prefix} ${randomUUID()}`,
      issuePrefix: `${prefix}${randomUUID().slice(0, 6).toUpperCase()}`,
    })
    .returning()
    .then((rows) => rows[0]!);
}

describeEmbeddedPostgres("plugin access and authorization host services", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-access-authz-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(principalPermissionGrants);
    await db.delete(invites);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("rejects grant writes for principals outside the requested company", async () => {
    const targetCompany = await createCompany(db, "PAX");
    const otherCompany = await createCompany(db, "PAY");
    const otherAgent = await db
      .insert(agents)
      .values({
        companyId: otherCompany.id,
        name: "Other agent",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        permissions: {},
      })
      .returning()
      .then((rows) => rows[0]!);
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    await expect(
      services.authorization.setGrants({
        companyId: targetCompany.id,
        principalType: "agent",
        principalId: otherAgent.id,
        grants: [{ permissionKey: "tasks:assign" }],
      }),
    ).rejects.toThrow("Agent not found");

    const rows = await db.select().from(principalPermissionGrants);
    expect(rows).toEqual([]);
    services.dispose();
  });

  it("redacts invite token hashes and sensitive defaults from plugin invite reads", async () => {
    const company = await createCompany(db, "PAZ");
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    const created = await services.access.createInvite({
      companyId: company.id,
      allowedJoinTypes: "human",
      defaultsPayload: {
        human: { role: "operator", apiKey: "secret-value" },
        secret: "top-secret",
      },
    });

    expect(created.token).toMatch(/^pcp_invite_/);
    expect("tokenHash" in created).toBe(false);
    expect(created.defaultsPayload).toMatchObject({
      human: { role: "operator", apiKey: "***REDACTED***" },
      secret: "***REDACTED***",
    });

    const listed = await services.access.listInvites({ companyId: company.id });
    expect(listed.invites).toHaveLength(1);
    expect("token" in listed.invites[0]!).toBe(false);
    expect("tokenHash" in listed.invites[0]!).toBe(false);
    services.dispose();
  });

  it("filters authorization audit entries by allow or deny decision details", async () => {
    const company = await createCompany(db, "PAU");
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());
    await db.insert(activityLog).values([
      {
        companyId: company.id,
        actorType: "agent",
        actorId: "agent-1",
        action: "authorization.assignment_preview",
        entityType: "issue",
        entityId: "issue-1",
        details: { decision: "allow", secret: "do-not-leak" },
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
      {
        companyId: company.id,
        actorType: "agent",
        actorId: "agent-1",
        action: "authorization.assignment_preview",
        entityType: "issue",
        entityId: "issue-2",
        details: { reason: "deny_scope" },
        createdAt: new Date("2026-01-03T00:00:00Z"),
      },
    ]);

    const [allowed, denied] = await Promise.all([
      services.authorization.searchAudit({
        companyId: company.id,
        action: "authorization.assignment_preview",
        decision: "allow",
        limit: 1,
      }),
      services.authorization.searchAudit({
        companyId: company.id,
        action: "authorization.assignment_preview",
        decision: "deny",
      }),
    ]);

    expect(allowed).toHaveLength(1);
    expect(allowed[0]!.entityId).toBe("issue-1");
    expect(allowed[0]!.details).toMatchObject({ decision: "allow", secret: "***REDACTED***" });
    expect(denied).toHaveLength(1);
    expect(denied[0]!.entityId).toBe("issue-2");
    services.dispose();
  });

  it("uses persisted agent policy for plugin assignment preview and explanation", async () => {
    const company = await createCompany(db, "PAP");
    const [actorAgent, targetAgent] = await db
      .insert(agents)
      .values([
        {
          companyId: company.id,
          name: "Actor agent",
          role: "engineer",
          adapterType: "process",
          adapterConfig: {},
          permissions: {},
        },
        {
          companyId: company.id,
          name: "Protected target",
          role: "engineer",
          adapterType: "process",
          adapterConfig: {},
          permissions: {},
        },
      ])
      .returning();
    await db.insert(companyMemberships).values({
      companyId: company.id,
      principalType: "agent",
      principalId: actorAgent!.id,
      status: "active",
      membershipRole: "member",
    });

    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());
    const updatedPolicy = await services.authorization.updatePolicy({
      companyId: company.id,
      resourceType: "agent",
      resourceId: targetAgent!.id,
      policy: {
        assignmentPolicy: {
          mode: "protected",
        },
        protectedAgent: {
          blockAssignment: true,
          blockReason: "Protected assignment",
        },
        managedBy: "permissions-extension",
      },
    });
    const input = {
      companyId: company.id,
      actor: {
        type: "agent" as const,
        agentId: actorAgent!.id,
        companyId: company.id,
        source: "agent_key" as const,
      },
      target: { assigneeAgentId: targetAgent!.id },
    };
    const [policy, preview, explanation] = await Promise.all([
      Promise.resolve(updatedPolicy),
      services.authorization.previewAssignment(input),
      services.authorization.explainAssignment(input),
    ]);

    expect(policy.policy).toMatchObject({
      protectedAgent: { blockAssignment: true },
    });
    expect(preview).toMatchObject({
      allowed: false,
      reason: "deny_policy_restricted",
    });
    expect(preview.explanation).toContain("assignment is blocked");
    expect(preview.explanation).toContain("company administrator");
    expect(preview.explanation).not.toContain("approval");
    expect(explanation).toMatchObject(preview);

    const injectedBoardPreview = await services.authorization.previewAssignment({
      companyId: company.id,
      actor: {
        type: "board",
        userId: "operator",
        companyIds: [company.id],
        source: "local_implicit",
        isInstanceAdmin: true,
      } as any,
      target: { assigneeAgentId: targetAgent!.id },
    });
    expect(injectedBoardPreview).toMatchObject({
      allowed: false,
      reason: "deny_policy_restricted",
    });
    services.dispose();
  });

  it("sanitizes plugin authorization policy updates and records audit activity", async () => {
    const company = await createCompany(db, "PAS");
    const targetAgent = await db
      .insert(agents)
      .values({
        companyId: company.id,
        name: "Policy target",
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        permissions: {},
      })
      .returning()
      .then((rows) => rows[0]!);
    const services = buildHostServices(db, pluginId, "permissions-extension", createEventBusStub());

    const updatedPolicy = await services.authorization.updatePolicy({
      companyId: company.id,
      resourceType: "agent",
      resourceId: targetAgent.id,
      policy: {
        assignmentPolicy: { mode: "protected" },
        apiKey: "sk-test-secret",
        nested: {
          authorization: "Bearer should-not-persist",
          safeLabel: "kept",
        },
      },
    });

    expect(updatedPolicy.policy).toMatchObject({
      assignmentPolicy: { mode: "protected" },
      apiKey: "***REDACTED***",
      nested: {
        authorization: "***REDACTED***",
        safeLabel: "kept",
      },
    });

    const rows = await db.select().from(activityLog);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyId: company.id,
      actorType: "plugin",
      actorId: pluginId,
      action: "authorization.policy_updated_by_plugin",
      entityType: "agent",
      entityId: targetAgent.id,
    });
    expect(rows[0]!.details).toMatchObject({
      hasPolicy: true,
      sourcePluginId: pluginId,
      sourcePluginKey: "permissions-extension",
    });
    expect(JSON.stringify(rows[0]!.details)).not.toContain("sk-test-secret");
    expect(JSON.stringify(rows[0]!.details)).not.toContain("should-not-persist");
    services.dispose();
  });

  /** PAR-17855 stage 1: the activity entry of a plugin grant write names the proven tool run and the tool names it changed. */
  describe("setGrants records who and what (PAR-17855)", () => {
    afterEach(async () => {
      await db.delete(activityLog);
      await db.delete(heartbeatRuns);
    });

    async function seat(prefix: string) {
      const company = await createCompany(db, prefix);
      const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Theo", role: "engineer", adapterType: "process", adapterConfig: {}, permissions: {} }).returning();
      const [decider] = await db.insert(agents).values({ companyId: company.id, name: "PiB", role: "ceo", adapterType: "process", adapterConfig: {}, permissions: {} }).returning();
      const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: decider!.id, invocationSource: "on_demand", status: "running", startedAt: new Date() }).returning();
      return { company, agent: agent!, decider: decider!, run: run! };
    }
    const tools = (...toolNames: string[]) => [{ permissionKey: "tools:use", scope: { toolNames } }];

    it("names the proven tool run as actor and lists the tool names added and removed", async () => {
      const s = await seat("PGA");
      const services = buildHostServices(db, pluginId, "partnersinbiz.cockpit", createEventBusStub());
      await services.authorization.setGrants({ companyId: s.company.id, principalType: "agent", principalId: s.agent.id, grants: tools("a:one", "a:two") });
      await db.delete(activityLog);
      const context = { invocationScope: { companyId: s.company.id, toolRun: { agentId: s.decider.id, runId: s.run.id } } };
      await services.authorization.setGrants({ companyId: s.company.id, principalType: "agent", principalId: s.agent.id, grants: tools("a:two", "a:three") }, context);
      const [entry] = await db.select().from(activityLog);
      expect(entry).toMatchObject({ action: "authorization.grants_updated_by_plugin", agentId: s.decider.id, runId: s.run.id });
      expect(entry!.details).toMatchObject({ grantCount: 1, toolNamesAdded: ["a:three"], toolNamesRemoved: ["a:one"] });
      const [grant] = await db.select().from(principalPermissionGrants);
      expect(grant!.grantedByUserId).toBeNull();
      services.dispose();
    });

    it("names no run without a proven tool run, and caps each list at 50", async () => {
      const s = await seat("PGB");
      const services = buildHostServices(db, pluginId, "partnersinbiz.cockpit", createEventBusStub());
      const many = Array.from({ length: 60 }, (_, i) => `p:tool-${String(i).padStart(2, "0")}`);
      const unproven = { invocationScope: { companyId: s.company.id, toolRun: null } };
      await services.authorization.setGrants({ companyId: s.company.id, principalType: "agent", principalId: s.agent.id, grants: tools(...many) }, unproven);
      const [entry] = await db.select().from(activityLog);
      expect(entry).toMatchObject({ agentId: null, runId: null });
      expect((entry!.details as { toolNamesAdded: string[] }).toolNamesAdded).toHaveLength(50);
      expect(entry!.details).toMatchObject({ toolNamesRemoved: [] });
      services.dispose();
    });

    it("ignores a tool run of another company", async () => {
      const s = await seat("PGC");
      const other = await createCompany(db, "PGD");
      const services = buildHostServices(db, pluginId, "partnersinbiz.cockpit", createEventBusStub());
      await services.authorization.setGrants({ companyId: s.company.id, principalType: "agent", principalId: s.agent.id, grants: tools("a:one") }, { invocationScope: { companyId: other.id, toolRun: { agentId: s.decider.id, runId: s.run.id } } });
      const [entry] = await db.select().from(activityLog);
      expect(entry).toMatchObject({ agentId: null, runId: null });
      services.dispose();
    });
  });

  /** PAR-17855 stage 1: `issues.accessPeople`, the live people rows of a task a plugin can read. */
  describe("issues.accessPeople (PAR-17855)", () => {
    afterEach(async () => {
      await db.delete(issueAccessPeople);
      await db.delete(issues);
    });

    it("returns the live people and whether an unproven write is on the task", async () => {
      const company = await createCompany(db, "PAP");
      const [task] = await db.insert(issues).values({ companyId: company.id, title: "Task", status: "todo", priority: "medium" }).returning();
      await db.insert(issueAccessPeople).values([
        { companyId: company.id, issueId: task!.id, userId: "owner-1", kind: "person", source: "user_action" },
        { companyId: company.id, issueId: task!.id, userId: "gone-1", kind: "person", source: "user_action", removedAt: new Date() },
        { companyId: company.id, issueId: task!.id, userId: null, kind: "unproven_write", source: "from_run" },
      ]);
      const services = buildHostServices(db, pluginId, "partnersinbiz.cockpit", createEventBusStub());
      expect(await services.issues.accessPeople({ companyId: company.id, issueId: task!.id })).toEqual({ issueId: task!.id, userIds: ["owner-1"], unprovenWrite: true });
      services.dispose();
    });

    it("answers null for a task of another company and for a task that does not exist", async () => {
      const company = await createCompany(db, "PAQ");
      const other = await createCompany(db, "PAR");
      const [task] = await db.insert(issues).values({ companyId: other.id, title: "Elsewhere", status: "todo", priority: "medium" }).returning();
      const services = buildHostServices(db, pluginId, "partnersinbiz.cockpit", createEventBusStub());
      expect(await services.issues.accessPeople({ companyId: company.id, issueId: task!.id })).toBeNull();
      expect(await services.issues.accessPeople({ companyId: company.id, issueId: randomUUID() })).toBeNull();
      services.dispose();
    });
  });
});

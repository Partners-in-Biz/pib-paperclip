import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agentTaskSessions,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueAccessPeople,
  issues,
  runIdentityContexts,
  toolPolicies,
} from "@paperclipai/db";
import type { ToolRunContext } from "@paperclipai/plugin-sdk";
import { logger } from "../middleware/logger.js";
import { WAKE_CAUSE_CONTEXT_KEY } from "../services/heartbeat/causing-actor.js";
import {
  findOpenTaskShadowMismatches,
  PLUGIN_CALLER_SHADOW_MISMATCH_ACTION,
  runOpenTaskShadowCheckCli,
} from "../services/plugin-caller-shadow-check.js";
import type { PluginToolDispatcher } from "../services/plugin-tool-dispatcher.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-17369 (plan PAR-16697 rev 4, "Target design" 6, "Verification" stage 1):
 * when core classes a run `agent_service` with an empty list of people, it also
 * computes the old answer (creator search over the whole parent chain, the
 * task's person, the creating run's person, the agent's last run on the task)
 * and records a mismatch when that finds a member who is not an owner or
 * admin. The same comparison runs read-only over all open tasks. The check is
 * additive: it never changes the class, and a failing check never fails the
 * classing.
 */

const TOOL = "fixture:read_status";
const support = await getEmbeddedPostgresTestSupport();

describe("plugin caller shadow check database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("plugin caller shadow check (PAR-16697 stage 1d)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-caller-shadow-check-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  }, 60_000);

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "plugin-caller-shadow-check");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function fixture() {
    const [company] = await db.insert(companies).values({
      name: "Shadow", issuePrefix: `S${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "off",
    }).returning();
    const companyId = company!.id;
    const owner = `o-${randomUUID()}`, admin = `a-${randomUUID()}`, member = `m-${randomUUID()}`;
    for (const id of [owner, admin, member]) {
      await db.insert(authUsers).values({
        id, name: id, email: `${id}@fixture.invalid`, emailVerified: true, createdAt: new Date(), updatedAt: new Date(),
      });
    }
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: owner, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: admin, status: "active", membershipRole: "admin" },
      { companyId, principalType: "user", principalId: member, status: "active", membershipRole: "operator" },
    ]);
    const [agent] = await db.insert(agents).values({
      companyId, name: "Worker", role: "engineer", adapterType: "codex_local", status: "running",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    }).returning();
    await db.insert(toolPolicies).values({ companyId, name: "Allow fixture", policyType: "allow", selectors: { toolName: TOOL } });
    return { companyId, agentId: agent!.id, owner, admin, member };
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;

  /**
   * A tree from before stage 1a (no rows in `issue_access_people`): the top
   * task is created by `topCreator`, then `levels` subtasks below it, each
   * created by the agent. Returns the deepest task, `levels` below the top.
   */
  async function legacyTree(f: Fixture, topCreator: string, levels: number, status = "todo") {
    let parentId: string | null = null;
    const ids: string[] = [];
    for (let depth = 0; depth <= levels; depth += 1) {
      const [row] = await db.insert(issues).values({
        companyId: f.companyId, title: `Level ${depth}`, status, parentId,
        createdByUserId: depth === 0 ? topCreator : null, createdByAgentId: depth === 0 ? null : f.agentId,
        assigneeAgentId: f.agentId,
      }).returning();
      ids.push(row!.id);
      parentId = row!.id;
    }
    return { topId: ids[0]!, deepestId: ids[ids.length - 1]!, ids };
  }

  /** A routine wake on the task, classed through the real classing path. */
  async function classRoutineRun(f: Fixture, issueId: string) {
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.agentId, invocationSource: "assignment", status: "running",
      contextSnapshot: { issueId, [WAKE_CAUSE_CONTEXT_KEY]: { type: "system", origin: "routine_schedule" } },
    }).returning();
    await initializeRunIdentity(db, {
      companyId: f.companyId, runId: run!.id, issueId, responsibleUserId: f.owner, cause: "company_default",
    });
    return run!.id;
  }

  async function storedClass(runId: string) {
    const [row] = await db.select({ kind: runIdentityContexts.pluginCallerKind, origin: runIdentityContexts.pluginCallerOrigin })
      .from(heartbeatRuns)
      .innerJoin(runIdentityContexts, eq(runIdentityContexts.id, heartbeatRuns.activeIdentityContextId))
      .where(eq(heartbeatRuns.id, runId));
    return row;
  }

  async function mismatches(runId: string) {
    return db.select().from(activityLog).where(and(
      eq(activityLog.action, PLUGIN_CALLER_SHADOW_MISMATCH_ACTION), eq(activityLog.runId, runId),
    ));
  }

  function dispatcher(received: ToolRunContext[]): PluginToolDispatcher {
    const tool = { name: TOOL, displayName: "Read status", description: "Fixture.", parametersSchema: { type: "object" }, pluginId: "fixture-plugin" };
    return {
      initialize: async () => {},
      teardown: () => {},
      listToolsForAgent: () => [tool],
      getTool: () => tool as never,
      executeTool: async (_name, _parameters, runContext) => {
        received.push(runContext);
        return { pluginId: "fixture-plugin", toolName: "read_status", result: { content: "ok" } };
      },
      registerPluginTools: () => {},
      unregisterPluginTools: () => {},
      toolCount: () => 1,
      getRegistry: () => {
        throw new Error("not implemented");
      },
    };
  }

  async function viaGateway(f: Fixture, runId: string) {
    const received: ToolRunContext[] = [];
    const gateway = createToolGatewayService(db, {
      pluginToolDispatcher: dispatcher(received), toolActionSigningSecret: "plugin-caller-shadow-check",
    });
    // The run's own token proves the run (stage 1c, #1656); an unproven session reads `none` by design.
    const session = await gateway.createSession({ companyId: f.companyId, agentId: f.agentId, runId, runProven: true });
    await gateway.executeTool({ sessionToken: session.token, tool: TOOL, parameters: {} });
    return received[0]!;
  }

  it("records a mismatch for a member 13 levels up on a task with an empty list, and changes nothing else", async () => {
    const f = await fixture();
    const tree = await legacyTree(f, f.member, 13);
    const runId = await classRoutineRun(f, tree.deepestId);

    // The 12-level search misses the member: core classes the run as system work.
    expect(await storedClass(runId)).toEqual({ kind: "agent_service", origin: "routine_schedule" });
    const rows = await mismatches(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyId: f.companyId, actorType: "system", entityType: "heartbeat_run", entityId: runId, agentId: f.agentId,
    });
    expect(rows[0]!.details).toMatchObject({
      kind: "agent_service",
      origin: "routine_schedule",
      members: [{ issueId: tree.deepestId, userId: f.member, role: "operator", finder: "creator_search", depth: 14 }],
    });
    // Additive: no person was added, and the class reaches the plugin unchanged.
    expect(await db.select().from(issueAccessPeople).where(eq(issueAccessPeople.issueId, tree.deepestId))).toEqual([]);
    const context = await viaGateway(f, runId);
    expect({ kind: context.onBehalfOfKind, origin: context.onBehalfOfOrigin })
      .toEqual({ kind: "agent_service", origin: "routine_schedule" });
  });

  it("records none when only owners and admins are in the old answer", async () => {
    const f = await fixture();
    const ownerTree = await legacyTree(f, f.owner, 13);
    const adminTree = await legacyTree(f, f.admin, 13);
    for (const id of [ownerTree.deepestId, adminTree.deepestId]) {
      const runId = await classRoutineRun(f, id);
      expect(await storedClass(runId)).toEqual({ kind: "agent_service", origin: "routine_schedule" });
      expect(await mismatches(runId)).toEqual([]);
    }
  });

  it("records none when the run's list already names the member", async () => {
    const f = await fixture();
    const tree = await legacyTree(f, f.member, 13);
    await db.insert(issueAccessPeople).values({
      companyId: f.companyId, issueId: tree.deepestId, userId: f.member, kind: "person", source: "backfill",
    });
    const runId = await classRoutineRun(f, tree.deepestId);
    expect(await mismatches(runId)).toEqual([]);
  });

  it("the open-task query returns the seeded task, and no owner-only, listed or closed task", async () => {
    const f = await fixture();
    const memberTree = await legacyTree(f, f.member, 13);
    const ownerTree = await legacyTree(f, f.owner, 13);
    const closedTree = await legacyTree(f, f.member, 2, "done");
    const listed = await legacyTree(f, f.member, 0);
    await db.insert(issueAccessPeople).values({
      companyId: f.companyId, issueId: listed.deepestId, userId: f.member, kind: "person", source: "backfill",
    });

    const rows = await findOpenTaskShadowMismatches(db, { companyId: f.companyId });
    const issueIds = new Set(rows.map((row) => row.issueId));
    expect(rows).toContainEqual(expect.objectContaining({
      companyId: f.companyId, issueId: memberTree.deepestId, userId: f.member, role: "operator", finder: "creator_search",
    }));
    // Every level of the member's tree has an empty list and the member above it.
    for (const id of memberTree.ids) expect(issueIds.has(id)).toBe(true);
    for (const id of [...ownerTree.ids, ...closedTree.ids, listed.deepestId]) expect(issueIds.has(id)).toBe(false);
    expect(rows.every((row) => row.userId === f.member)).toBe(true);

    // Read-only, and scoped: another company's query does not see these tasks.
    const other = await fixture();
    expect((await findOpenTaskShadowMismatches(db, { companyId: other.companyId })).map((row) => row.issueId))
      .not.toContain(memberTree.deepestId);
    expect((await findOpenTaskShadowMismatches(db)).map((row) => row.issueId)).toContain(memberTree.deepestId);
  });

  it("a failing shadow check does not fail the run's classing; the failure is logged", async () => {
    const f = await fixture();
    const tree = await legacyTree(f, f.member, 13);
    const warn = vi.spyOn(logger, "warn");
    // A real database error inside the check: the mismatch insert is refused.
    await db.execute(sql.raw(`ALTER TABLE activity_log ADD CONSTRAINT shadow_check_refused
      CHECK (action <> '${PLUGIN_CALLER_SHADOW_MISMATCH_ACTION}') NOT VALID`));
    try {
      const runId = await classRoutineRun(f, tree.deepestId);
      expect(await storedClass(runId)).toEqual({ kind: "agent_service", origin: "routine_schedule" });
      expect(await mismatches(runId)).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: f.companyId, runId }),
        expect.stringContaining("shadow check failed"),
      );
    } finally {
      await db.execute(sql.raw("ALTER TABLE activity_log DROP CONSTRAINT shadow_check_refused"));
    }
  });

  // One test per finder of the old answer (Vera, review of #1654). Each fixture
  // keeps every creator off the chain, so only the finder under test can name
  // the member; removing that finder's branch from the query fails the test.

  async function addMember(f: Fixture, role = "operator") {
    const id = `m2-${randomUUID()}`;
    await db.insert(authUsers).values({
      id, name: id, email: `${id}@fixture.invalid`, emailVerified: true, createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId: f.companyId, principalType: "user", principalId: id, status: "active", membershipRole: role,
    });
    return id;
  }

  async function agentTask(f: Fixture, values: Partial<typeof issues.$inferInsert> = {}) {
    const [row] = await db.insert(issues).values({
      companyId: f.companyId, title: "Agent task", status: "todo", createdByAgentId: f.agentId, assigneeAgentId: f.agentId,
      ...values,
    }).returning();
    return row!.id;
  }

  /** A run with no task, classed `person` for `userId` (core named him). */
  async function personRun(f: Fixture, userId: string, agentId = f.agentId) {
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId, invocationSource: "assignment", status: "succeeded", contextSnapshot: {},
    }).returning();
    await initializeRunIdentity(db, { companyId: f.companyId, runId: run!.id, responsibleUserId: userId, cause: "instruction" });
    expect((await storedClass(run!.id))?.kind).toBe("person");
    return run!.id;
  }

  const membersOf = async (runId: string) =>
    ((await mismatches(runId))[0]?.details as { members?: unknown[] } | undefined)?.members ?? [];

  it("task_person: a member as the task's person, with no creator, is a mismatch", async () => {
    const f = await fixture();
    const parent = await agentTask(f, { responsibleUserId: f.member });
    const task = await agentTask(f, { parentId: parent });
    const runId = await classRoutineRun(f, task);
    expect(await storedClass(runId)).toEqual({ kind: "agent_service", origin: "routine_schedule" });
    expect(await membersOf(runId)).toEqual([{ issueId: task, userId: f.member, role: "operator", finder: "task_person", depth: 2 }]);
    expect(await findOpenTaskShadowMismatches(db, { companyId: f.companyId })).toContainEqual(expect.objectContaining({
      issueId: task, userId: f.member, finder: "task_person",
    }));
  });

  it("creating_run: the creating run's person, from its row or only from its class, is a mismatch", async () => {
    const f = await fixture();
    // The creating run's row names the member.
    const [rowRun] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.agentId, invocationSource: "assignment", status: "succeeded",
      contextSnapshot: {}, responsibleUserId: f.member,
    }).returning();
    const byRow = await agentTask(f, { originRunId: rowRun!.id });
    // Only the creating run's class names the member: its row names the owner.
    const classOnly = await personRun(f, f.member);
    await db.update(heartbeatRuns).set({ responsibleUserId: f.owner }).where(eq(heartbeatRuns.id, classOnly));
    const byClass = await agentTask(f, { originRunId: classOnly });
    // An origin run id that is not a uuid finds no run and breaks nothing.
    const notUuid = await agentTask(f, { originRunId: "not-a-uuid" });

    const warn = vi.spyOn(logger, "warn");
    for (const task of [byRow, byClass]) {
      const runId = await classRoutineRun(f, task);
      expect(await storedClass(runId)).toEqual({ kind: "agent_service", origin: "routine_schedule" });
      expect(await membersOf(runId)).toEqual([{ issueId: task, userId: f.member, role: "operator", finder: "creating_run", depth: 1 }]);
    }
    const plainRun = await classRoutineRun(f, notUuid);
    expect(await mismatches(plainRun)).toEqual([]);
    expect(warn).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("shadow check failed"));

    const open = await findOpenTaskShadowMismatches(db, { companyId: f.companyId });
    expect(open.filter((row) => row.finder === "creating_run").map((row) => row.issueId).sort()).toEqual([byRow, byClass].sort());
    expect(open.map((row) => row.issueId)).not.toContain(notUuid);
  });

  it("agent_last_run: this agent's last person run on the task is a mismatch; another agent's is only in the open-task query", async () => {
    const f = await fixture();
    const otherMember = await addMember(f);
    const [otherAgent] = await db.insert(agents).values({
      companyId: f.companyId, name: "Other", role: "engineer", adapterType: "codex_local", status: "running",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    }).returning();
    const task = await agentTask(f);
    // Earlier sessions on the task: this agent's run worked for the member,
    // the other agent's run for the other member. Neither run is linked to the task.
    const ownLast = await personRun(f, f.member);
    const otherLast = await personRun(f, otherMember, otherAgent!.id);
    await db.insert(agentTaskSessions).values([
      { companyId: f.companyId, agentId: f.agentId, adapterType: "codex_local", taskKey: task, lastRunId: ownLast },
      { companyId: f.companyId, agentId: otherAgent!.id, adapterType: "codex_local", taskKey: task, lastRunId: otherLast },
    ]);
    // A retry of a system run copies its class (rule 3), so rule 4 is not
    // asked and the run is classed system work on the member's task.
    const [retried] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.agentId, invocationSource: "assignment", status: "failed",
      contextSnapshot: { [WAKE_CAUSE_CONTEXT_KEY]: { type: "system", origin: "routine_schedule" } },
    }).returning();
    await initializeRunIdentity(db, { companyId: f.companyId, runId: retried!.id, responsibleUserId: f.owner, cause: "company_default" });
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.agentId, invocationSource: "assignment", status: "running", retryOfRunId: retried!.id,
      contextSnapshot: { issueId: task, [WAKE_CAUSE_CONTEXT_KEY]: { type: "system", origin: "routine_schedule" } },
    }).returning();
    // The run's own session on the task (another adapter) adds nobody: the run
    // is checked only when its own class is not `person`.
    await db.insert(agentTaskSessions).values({
      companyId: f.companyId, agentId: f.agentId, adapterType: "claude_local", taskKey: task, lastRunId: run!.id,
    });
    await initializeRunIdentity(db, { companyId: f.companyId, runId: run!.id, issueId: task, responsibleUserId: f.owner, cause: "company_default" });

    expect(await storedClass(run!.id)).toEqual({ kind: "agent_service", origin: "routine_schedule" });
    // The run check uses this agent's session only.
    expect(await membersOf(run!.id)).toEqual([{ issueId: task, userId: f.member, role: "operator", finder: "agent_last_run", depth: null }]);
    // The open-task query takes every agent's session.
    const open = (await findOpenTaskShadowMismatches(db, { companyId: f.companyId })).filter((row) => row.issueId === task);
    expect(open.map((row) => [row.userId, row.finder]).sort()).toEqual([
      [f.member, "agent_last_run"], [otherMember, "agent_last_run"],
    ].sort());
  });

  it("the CLI prints the open-task comparison and exits 2 when it lists any, 0 when none", async () => {
    const f = await fixture();
    const tree = await legacyTree(f, f.member, 1);
    const lines: string[] = [];
    expect(await runOpenTaskShadowCheckCli(db, ["--company", f.companyId, "--json"], (line) => lines.push(line))).toBe(2);
    const rows = JSON.parse(lines.join("\n")) as Array<{ issueId: string; userId: string }>;
    expect(rows.map((row) => row.issueId).sort()).toEqual([...tree.ids].sort());
    expect(rows.every((row) => row.userId === f.member)).toBe(true);

    lines.length = 0;
    expect(await runOpenTaskShadowCheckCli(db, ["--company", f.companyId], (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toBe("open tasks with an empty list and a member in the old answer: 2 tasks, 2 (task, member) pairs");
    expect(lines).toHaveLength(3);

    const empty = await fixture();
    lines.length = 0;
    expect(await runOpenTaskShadowCheckCli(db, ["--company", empty.companyId], (line) => lines.push(line))).toBe(0);
    expect(lines).toEqual(["open tasks with an empty list and a member in the old answer: 0 tasks, 0 (task, member) pairs"]);

    await expect(runOpenTaskShadowCheckCli(db, ["--company"])).rejects.toThrow("--company needs a company id");
    await expect(runOpenTaskShadowCheckCli(db, ["--all"])).rejects.toThrow("unknown option --all");
  });
});

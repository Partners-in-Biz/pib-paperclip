/**
 * A paused or archived sprint opens no task issue, however it is asked (PAR-14132: Tvisha's paused sprint got 11 task issues
 * on 22 Nov). Pausing parks every agent task issue (unassigned, backlog); resuming hands the flagged ones back within the sprint's
 * in-flight cap (PAR-15785, plan T1 tests 1 to 7). The active sprint is each test's control.
 */
import { describe, expect, it } from "vitest";
import * as db from "../src/db.js";
import { companyInfo, type Actor } from "../src/service/common.js";
import { runDailyForSprint } from "../src/service/jobs.js";
import { adoptUnassignedAgentTasks } from "../src/service/agent.js";
import { setSprintStatus } from "../src/service/sprints.js";
import { materialiseDueTasks, onIssueUpdated } from "../src/service/tasks.js";
import { planTasks, sprintFor, world, type World } from "./helpers/rehearsal-world.js";
import { taskRow } from "./helpers/seo-host.js";

const user: Actor = { kind: "user", userId: "user-peet" };
const AGENT = { id: "agent-1", status: "idle" };
const opened = (w: ReturnType<typeof world>) => w.created.filter((c) => /:task$/.test(String(c.input.originKind)));

async function daily(w: ReturnType<typeof world>) {
  const info = await companyInfo(w.env, "co-1");
  return runDailyForSprint(w.env, info, (await db.getSprint(w.env.ctx.db, "co-1", "sp-real"))!, { agent: AGENT, projectId: "proj-seo" });
}

describe("a paused or archived sprint opens no task issue", () => {
  it.each(["paused", "archived"])("%s: the daily run (run-daily) across a week rollover opens nothing; active is the control", async (status) => {
    const frozen = world({ sprints: [sprintFor("real", { root_issue_id: "root-1", status })], tasks: planTasks("sp-real") });
    const result = await daily(frozen);
    expect(result.issuesOpened).toBe(0);
    expect(opened(frozen)).toEqual([]);
    expect(frozen.store.tasks.every((t) => t.issue_id == null)).toBe(true);
    const control = world({ sprints: [sprintFor("real", { root_issue_id: "root-1", status: "active" })], tasks: planTasks("sp-real") });
    expect((await daily(control)).issuesOpened).toBeGreaterThan(0);
  });

  // PAR-17088: a task issue a person's action opens (launch, plan change, start now) names that person on its wake.
  it("PAR-17088: a task issue a person's action opens names that person on its wake", async () => {
    const w = world({ sprints: [sprintFor("real", { root_issue_id: "root-1", status: "active" })], tasks: planTasks("sp-real") });
    const info = await companyInfo(w.env, "co-1");
    const sprint = (await db.getSprint(w.env.ctx.db, "co-1", "sp-real"))!;
    const out = await materialiseDueTasks(w.env, { info, sprint, day: 99, agent: AGENT, projectId: "proj-seo", actor: user });
    expect(out.created).toBeGreaterThan(0);
    const calls = (w.ctx.issues.requestWakeup as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call[2]).toMatchObject({ actorUserId: "user-peet" });
  });

  it.each(["paused", "archived"])("%s: materialiseDueTasks opens nothing for any caller, even a task due at once", async (status) => {
    const w = world({ sprints: [sprintFor("real", { root_issue_id: "root-1", status })], tasks: planTasks("sp-real") });
    const info = await companyInfo(w.env, "co-1");
    const sprint = (await db.getSprint(w.env.ctx.db, "co-1", "sp-real"))!;
    expect(await materialiseDueTasks(w.env, { info, sprint, day: 99, agent: AGENT, projectId: "proj-seo" })).toEqual({ created: 0, remaining: 0, errors: [] });
    expect(w.created).toEqual([]);
  });
});

type IssueRow = { id: string; status: string; identifier: string; assigneeAgentId: string | null; assigneeUserId: string | null };

/** The issues API as a table: reads see the plugin's own patches, as the host would answer them. */
function issueTable(w: World, rows: Record<string, Partial<IssueRow> & { status: string }>) {
  const table = new Map<string, IssueRow>(Object.entries(rows).map(([id, r]) => [id, { id, identifier: `PIB-${id.replace(/\D/g, "")}`, assigneeAgentId: null, assigneeUserId: null, ...r }]));
  w.ctx.issues.get = (async (id: string) => (table.has(id) ? { ...table.get(id)! } : null)) as never;
  w.ctx.issues.update = (async (id: string, patch: Record<string, unknown>) => {
    w.updates.push({ id, patch });
    const row = table.get(id);
    if (row) Object.assign(row, patch);
    return row ? { ...row } : null;
  }) as never;
  return table;
}

const row = (w: World, id: string) => w.store.tasks.find((t) => t.id === id)!;
const evidenceOf = (w: World, id: string) => (row(w, id).evidence ?? {}) as Record<string, unknown>;
const pause = (w: World, extra: Record<string, unknown> = {}) => setSprintStatus(w.env, "co-1", user, { sprintId: "sp-real", ...extra }, "paused") as Promise<Record<string, unknown>>;
const resume = (w: World) => setSprintStatus(w.env, "co-1", user, { sprintId: "sp-real" }, "resume") as Promise<Record<string, unknown>>;

/** A sprint with one agent task issue in each open state, and one a person holds. */
function mixed(extra: { agent?: { id: string; status: string } | null; sprint?: Record<string, unknown> } = {}) {
  const w = world({
    sprints: [sprintFor("real", { root_issue_id: "root-1", status: "active", ...extra.sprint })],
    tasks: [
      taskRow({ id: "t-todo", sprint_id: "sp-real", template_key: "k1", issue_id: "issue-1", issue_status: "todo", assignee_kind: "agent", status: "in_progress" }),
      taskRow({ id: "t-backlog", sprint_id: "sp-real", template_key: "k2", issue_id: "issue-2", issue_status: "backlog", assignee_kind: "agent", status: "not_started" }),
      taskRow({ id: "t-busy", sprint_id: "sp-real", template_key: "k3", issue_id: "issue-3", issue_status: "in_progress", assignee_kind: "agent", status: "in_progress" }),
      taskRow({ id: "t-blocked", sprint_id: "sp-real", template_key: "k4", issue_id: "issue-4", issue_status: "blocked", assignee_kind: "agent", status: "blocked", blocker_reason: "Waiting on the DNS record" }),
      taskRow({ id: "t-person", sprint_id: "sp-real", template_key: "k5", issue_id: "issue-5", issue_status: "todo", assignee_kind: "user", status: "in_progress" }),
    ],
    ...(extra.agent !== undefined ? { agent: extra.agent } : {}),
  });
  const issues = issueTable(w, {
    "issue-1": { status: "todo", assigneeAgentId: "agent-1" },
    "issue-2": { status: "backlog", assigneeAgentId: "agent-1" },
    "issue-3": { status: "in_progress", assigneeAgentId: "agent-1" },
    "issue-4": { status: "blocked", assigneeAgentId: "agent-1" },
    "issue-5": { status: "todo", assigneeUserId: "user-peet" },
  });
  return { w, issues };
}

describe("pausing a sprint parks every agent task issue (PAR-15785 T1)", () => {
  it("1: todo, backlog, in progress and blocked agent issues go to backlog with no assignee; a person's issue is untouched", async () => {
    const { w, issues } = mixed();
    const paused = await pause(w);
    expect(paused.tasksParked).toBe(4);
    expect(w.updates.map((u) => u.id).sort()).toEqual(["issue-1", "issue-2", "issue-3", "issue-4"]);
    for (const u of w.updates) expect(u.patch).toEqual({ assigneeAgentId: null, status: "backlog" });
    expect(issues.get("issue-5")).toMatchObject({ status: "todo", assigneeUserId: "user-peet" });
    for (const [id, before] of [["t-todo", "todo"], ["t-backlog", "backlog"], ["t-busy", "in_progress"], ["t-blocked", "blocked"]] as const) {
      expect(row(w, id)).toMatchObject({ assignee_kind: "unassigned", issue_status: "backlog" });
      expect(evidenceOf(w, id).parked).toMatchObject({ reason: "pause", issueStatus: before, agentId: "agent-1" });
      expect(evidenceOf(w, id).parkedByPause).toBeUndefined();
    }
    expect(row(w, "t-person")).toMatchObject({ assignee_kind: "user", evidence: null });
    expect(w.comments.at(-1)?.body).toContain("4 task issues parked (unassigned, backlog)");
  });

  it("2: the plugin's own issue.updated after a park keeps the task status, blocker and flag; a person moving it on clears the flag", async () => {
    const { w, issues } = mixed();
    await pause(w);
    await onIssueUpdated(w.env, "co-1", "issue-4");
    expect(row(w, "t-blocked")).toMatchObject({ status: "blocked", blocker_reason: "Waiting on the DNS record", issue_status: "backlog" });
    expect(evidenceOf(w, "t-blocked").parked).toMatchObject({ issueStatus: "blocked" });
    // Even when the row still says blocked (the event raced the row write), backlog on a parked row is not a person reopening it.
    row(w, "t-blocked").issue_status = "blocked";
    await onIssueUpdated(w.env, "co-1", "issue-4");
    expect(row(w, "t-blocked")).toMatchObject({ status: "blocked", blocker_reason: "Waiting on the DNS record", issue_status: "backlog" });
    expect(evidenceOf(w, "t-blocked").parked).toBeTruthy();
    // A person moves a parked issue to todo: it syncs as today and the flag goes.
    issues.get("issue-1")!.status = "todo";
    await onIssueUpdated(w.env, "co-1", "issue-1");
    expect(row(w, "t-todo").issue_status).toBe("todo");
    expect(evidenceOf(w, "t-todo").parked).toBeUndefined();
  });

  it("3: resume gives each issue back to the agent (blocked stays blocked, the rest todo) and wakes only the todo ones", async () => {
    const { w, issues } = mixed();
    await pause(w);
    w.updates.length = 0;
    const resumed = await resume(w);
    expect(resumed.tasksRestored).toBe(4);
    expect(issues.get("issue-1")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
    expect(issues.get("issue-2")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
    expect(issues.get("issue-3")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
    expect(issues.get("issue-4")).toMatchObject({ status: "blocked", assigneeAgentId: "agent-1" });
    expect([...w.wakeups].sort()).toEqual(["issue-1", "issue-2", "issue-3"]);
    expect(row(w, "t-blocked")).toMatchObject({ status: "blocked", blocker_reason: "Waiting on the DNS record", assignee_kind: "agent", issue_status: "blocked" });
    for (const id of ["t-todo", "t-backlog", "t-busy", "t-blocked"]) expect(evidenceOf(w, id).parked).toBeUndefined();
    expect(issues.get("issue-5")).toMatchObject({ status: "todo", assigneeUserId: "user-peet" });
  });

  // PAR-17088: a person resumes the sprint: each restored task's wake names that person.
  it("PAR-17088: the resume wake names the person who resumed the sprint", async () => {
    const { w } = mixed();
    await pause(w);
    await resume(w);
    const wake = (w.ctx.issues.requestWakeup as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === "issue-1");
    expect(wake?.[2]).toMatchObject({ actorUserId: "user-peet" });
  });

  it("3: with 11 parked rows and room for 8, resume restores 8 and the next daily run the other 3", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => i + 1);
    const w = world({
      sprints: [sprintFor("real", { root_issue_id: "root-1", status: "paused" })],
      tasks: ids.map((i) => taskRow({ id: `t-${i}`, sprint_id: "sp-real", template_key: `k${i}`, week: i, issue_id: `issue-${i}`, issue_status: "backlog", assignee_kind: "unassigned", status: "in_progress", evidence: { parked: { reason: "pause", issueStatus: "todo", agentId: "agent-1", at: "2026-11-01T00:00:00Z" } } })),
    });
    const issues = issueTable(w, Object.fromEntries(ids.map((i) => [`issue-${i}`, { status: "backlog" }])));
    const resumed = await resume(w);
    expect(resumed).toMatchObject({ tasksRestored: 8, tasksStillParked: 3 });
    // Oldest week first.
    expect(ids.filter((i) => issues.get(`issue-${i}`)!.status === "todo")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(w.wakeups).toHaveLength(8);
    // Adopt does not take the three still parked: they wait for room, not for an agent.
    w.routes.unshift([/FROM plugin_seo_8099f8879a\.sprints WHERE company_id = \$1/, () => w.sprints] as never);
    expect(await adoptUnassignedAgentTasks(w.env, "co-1", AGENT)).toBe(0);
    expect(ids.filter((i) => issues.get(`issue-${i}`)!.status === "backlog")).toEqual([9, 10, 11]);
    // Three of the restored tasks finish: the sprint has room for three more.
    for (const i of [1, 2, 3]) {
      Object.assign(row(w, `t-${i}`), { status: "done", issue_status: "done" });
      issues.get(`issue-${i}`)!.status = "done";
    }
    await daily(w);
    expect(ids.filter((i) => issues.get(`issue-${i}`)!.status === "todo")).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
    expect(w.wakeups).toHaveLength(11);
    expect(ids.filter((i) => evidenceOf(w, `t-${i}`).parked)).toEqual([]);
  });

  it("4: an unflagged backlog row with no assignee is not touched on resume", async () => {
    const w = world({
      sprints: [sprintFor("real", { root_issue_id: "root-1", status: "paused" })],
      tasks: [taskRow({ id: "t-loose", sprint_id: "sp-real", issue_id: "issue-9", issue_status: "backlog", assignee_kind: "unassigned", status: "in_progress" })],
    });
    issueTable(w, { "issue-9": { status: "backlog" } });
    await resume(w);
    expect(w.updates.filter((u) => u.id === "issue-9")).toEqual([]);
    expect(w.wakeups).toEqual([]);
    expect(row(w, "t-loose")).toMatchObject({ assignee_kind: "unassigned", issue_status: "backlog", evidence: null });
  });

  it("5: parkIssues flags a paused sprint's hand-parked rows by identifier; dryRun writes nothing; the next resume restores them", async () => {
    const w = world({
      sprints: [sprintFor("real", { root_issue_id: "root-1", status: "paused" })],
      tasks: [
        taskRow({ id: "t-hand", sprint_id: "sp-real", template_key: "k1", issue_id: "issue-21", issue_identifier: "PIB-21", issue_status: "backlog", assignee_kind: "agent", status: "in_progress" }),
        taskRow({ id: "t-held", sprint_id: "sp-real", template_key: "k2", issue_id: "issue-23", issue_identifier: "PIB-23", issue_status: "todo", assignee_kind: "user", status: "in_progress" }),
        taskRow({ id: "t-other", sprint_id: "sp-other", template_key: "k3", issue_id: "issue-22", issue_identifier: "PIB-22", issue_status: "backlog", assignee_kind: "agent", status: "in_progress" }),
      ],
    });
    const issues = issueTable(w, { "issue-21": { status: "backlog" }, "issue-22": { status: "backlog" }, "issue-23": { status: "todo", assigneeUserId: "user-peet" } });
    const writesBefore = w.executes.length;
    const dry = await pause(w, { parkIssues: ["pib-21", "PIB-22", "PIB-23"], dryRun: true });
    expect(dry).toMatchObject({ status: "paused", dryRun: true, flagged: [{ issue: "PIB-21", taskId: "t-hand" }] });
    expect(dry.skipped).toEqual([{ issue: "PIB-22", reason: "not a task issue of this sprint" }, { issue: "PIB-23", reason: "the issue has an assignee" }]);
    expect(w.executes.length).toBe(writesBefore);
    expect(w.updates).toEqual([]);
    expect(w.comments).toEqual([]);

    const real = await pause(w, { parkIssues: ["PIB-21", "PIB-22"] });
    expect(real).toMatchObject({ dryRun: false, flagged: [{ issue: "PIB-21" }] });
    expect(evidenceOf(w, "t-hand").parked).toMatchObject({ reason: "pause", issueStatus: "todo", agentId: null, byHand: true });
    expect(evidenceOf(w, "t-other").parked).toBeUndefined();
    expect(w.sprintRow("sp-real").status).toBe("paused");
    expect(w.updates).toEqual([]);

    await resume(w);
    expect(issues.get("issue-21")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
    expect(w.wakeups).toEqual(["issue-21"]);
    expect(issues.get("issue-22")).toMatchObject({ status: "backlog", assigneeAgentId: null });
  });

  it("5: dryRun without parkIssues refuses and changes nothing (it never falls through to a real pause)", async () => {
    const { w, issues } = mixed();
    await expect(pause(w, { dryRun: true })).rejects.toThrow(/dryRun works only with parkIssues/);
    expect(w.sprintRow("sp-real").status).toBe("active");
    expect(w.updates).toEqual([]);
    expect(w.comments).toEqual([]);
    expect(w.executes.filter((e) => /^\s*UPDATE/.test(e.sql))).toEqual([]);
    expect(issues.get("issue-1")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
  });

  it("5: parkIssues is refused on a running sprint and above 50 identifiers", async () => {
    const { w } = mixed();
    await expect(pause(w, { parkIssues: ["PIB-1"] })).rejects.toThrow(/already paused/);
    w.sprintRow("sp-real").status = "paused";
    await expect(pause(w, { parkIssues: Array.from({ length: 51 }, (_, i) => `PIB-${i}`) })).rejects.toThrow(/at most 50/);
  });

  it.each([
    ["autopilot off", { sprint: { autopilot_mode: "off" } }],
    ["the agent paused", { agent: { id: "agent-1", status: "paused" } }],
  ])("6: %s: resume leaves the issues unassigned (blocked stays blocked until its Needs you resolve, continueTasks, hands it back), wakes nobody, and adopt takes the todo ones", async (_label, extra) => {
    const { w, issues } = mixed(extra as Parameters<typeof mixed>[0]);
    await pause(w);
    await resume(w);
    for (const id of ["issue-1", "issue-2", "issue-3"]) expect(issues.get(id)).toMatchObject({ status: "todo", assigneeAgentId: null });
    expect(issues.get("issue-4")).toMatchObject({ status: "blocked", assigneeAgentId: null });
    expect(w.wakeups).toEqual([]);
    expect(row(w, "t-todo")).toMatchObject({ assignee_kind: "unassigned", issue_status: "todo" });
    expect(evidenceOf(w, "t-todo").parked).toBeUndefined();
    if ((extra as { sprint?: unknown }).sprint) return; // adopt leaves an autopilot-off sprint to a person, as before.
    w.routes.unshift([/FROM plugin_seo_8099f8879a\.sprints WHERE company_id = \$1/, () => w.sprints] as never);
    expect(await adoptUnassignedAgentTasks(w.env, "co-1", AGENT)).toBe(3);
    expect(issues.get("issue-1")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
  });

  it("7: a row parked by 0.54.3 (parkedByPause) is restored; pausing twice changes nothing; archive restores nothing", async () => {
    const w = world({
      sprints: [sprintFor("real", { root_issue_id: "root-1", status: "paused" })],
      tasks: [taskRow({ id: "t-old", sprint_id: "sp-real", issue_id: "issue-7", issue_status: "backlog", assignee_kind: "agent", status: "in_progress", evidence: { parkedByPause: true, note: "kept" } })],
    });
    const issues = issueTable(w, { "issue-7": { status: "backlog", assigneeAgentId: "agent-1" } });
    await setSprintStatus(w.env, "co-1", user, { sprintId: "sp-real" }, "archived");
    expect(w.updates).toEqual([]);
    await resume(w);
    expect(issues.get("issue-7")).toMatchObject({ status: "todo", assigneeAgentId: "agent-1" });
    expect(w.wakeups).toEqual(["issue-7"]);
    expect(evidenceOf(w, "t-old")).toEqual({ note: "kept" });

    await pause(w);
    const parkedOnce = w.updates.length;
    const again = await pause(w);
    expect(again.tasksParked).toBeUndefined();
    expect(w.updates.length).toBe(parkedOnce);
  });
});

describe("adopting unassigned agent tasks", () => {
  const left = (status: string) => {
    const rows = [sprintFor("real", { root_issue_id: "root-1", status, autopilot_mode: "safe" })];
    const w = world({
      sprints: rows,
      tasks: [taskRow({ id: "t-un", sprint_id: "sp-real", issue_id: "issue-1", issue_status: "backlog", assignee_kind: "unassigned", status: "in_progress" })],
      routes: [[/FROM plugin_seo_8099f8879a\.sprints WHERE company_id = \$1/, () => rows]] as never,
    });
    w.ctx.issues.get = (async (id: string) => ({ id, status: "backlog", identifier: "PIB-1", assigneeAgentId: null, assigneeUserId: null })) as never;
    return w;
  };

  // PAR-17088: the agent is wired up by a person (wireAgent with a user): the adopted task's wake names that person.
  it("PAR-17088: the adoption wake names the person whose wire-up adopted the task", async () => {
    const active = left("active");
    expect(await adoptUnassignedAgentTasks(active.env, "co-1", AGENT, { actorUserId: "user-peet" })).toBe(1);
    const wake = (active.ctx.issues.requestWakeup as unknown as { mock: { calls: unknown[][] } }).mock.calls.find((c) => c[0] === "issue-1");
    expect(wake?.[2]).toMatchObject({ actorUserId: "user-peet" });
  });

  it("does nothing for a paused sprint: no patch to todo, no wake; the active sprint is the control", async () => {
    const paused = left("paused");
    expect(await adoptUnassignedAgentTasks(paused.env, "co-1", AGENT)).toBe(0);
    expect(paused.updates).toEqual([]);
    expect(paused.wakeups).toEqual([]);
    const active = left("active");
    expect(await adoptUnassignedAgentTasks(active.env, "co-1", AGENT)).toBe(1);
    expect(active.wakeups).toContain("issue-1");
  });
});

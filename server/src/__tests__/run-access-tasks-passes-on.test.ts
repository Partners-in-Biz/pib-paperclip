import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  runAccessTasks,
} from "@paperclipai/db";
import { WAKE_CAUSE_CONTEXT_KEY, stampWakeCausingActor, type ClassedWakeCausingActor } from "../services/heartbeat/causing-actor.js";
import { mergeCoalescedContextSnapshot } from "../services/heartbeat/run-preparation.js";
import {
  addTaskPersonForAction,
  linkRunAtClassing,
  listTaskPeople,
  recordAgentTaskWrite,
  runPeopleAtCall,
  runWorksFor,
} from "../services/issue-access-people.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-22420 (plan PAR-22315 rev 6, stage 1): `run_access_tasks.passes_on`. A
 * run woken by another agent takes over the tasks the waking run was woken for
 * or took over itself, not those it only wrote on. The numbers are those of
 * the plan's "Verification". Unless a test says otherwise the member sits only
 * in task rows and woken runs have no task of their own.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("passes_on database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("which task links a woken run takes over (PAR-22315 stage 1)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  const OWNER = `owner-${randomUUID()}`;
  const MEMBER = `member-${randomUUID()}`;
  const companyId = randomUUID();
  let agentId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-run-access-passes-on-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Passes on",
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, defaultResponsibleUserId: OWNER });
    const [agent] = await db.insert(agents).values({
      companyId, name: "Worker", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false } }, permissions: {},
    }).returning();
    agentId = agent!.id;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  }, 60_000);

  /** An owner's task with nobody on it. */
  async function task() {
    const [row] = await db.insert(issues).values({
      companyId, title: "Owner's task", status: "todo", createdByUserId: OWNER,
    }).returning();
    return row!.id;
  }

  const memberActsOn = (issueId: string) => addTaskPersonForAction(db, { companyId, issueId, userId: MEMBER });

  /** A task the member acted on. */
  async function memberTask() {
    const issueId = await task();
    await memberActsOn(issueId);
    return issueId;
  }

  type RunInput = {
    /** The user whose click woke the run, or the run that woke it; neither: a system wake. */
    user?: string;
    wokenBy?: string;
    task?: string;
    retryOf?: string;
    parent?: string;
  };

  const agentCause = (runId: string): ClassedWakeCausingActor => ({ type: "agent", agentId, runId });

  /** A run as the wake leaves it, not classed yet. */
  async function wake(input: RunInput) {
    const [request] = input.user
      ? await db.insert(agentWakeupRequests).values({
          companyId, agentId, source: "on_demand", status: "claimed", requestedByActorType: "user", requestedByActorId: input.user,
        }).returning()
      : [];
    const cause: ClassedWakeCausingActor | null = input.user ? null
      : input.wokenBy ? agentCause(input.wokenBy) : { type: "system", origin: "recovery_liveness" };
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, invocationSource: "on_demand", status: "running", startedAt: new Date(),
      wakeupRequestId: request?.id ?? null, retryOfRunId: input.retryOf ?? null,
      contextSnapshot: {
        ...(input.task ? { issueId: input.task } : {}),
        ...(input.parent ? { parentRunId: input.parent } : {}),
        ...(cause ? { [WAKE_CAUSE_CONTEXT_KEY]: cause } : {}),
      },
    }).returning();
    return run!.id;
  }

  const classRun = (runId: string) =>
    initializeRunIdentity(db, { companyId, runId, responsibleUserId: OWNER, cause: "company_default" });

  /** The links are written again, as on every later identity revision of the run. */
  const classAgain = (runId: string) => db.transaction((tx) => linkRunAtClassing(tx, { companyId, runId }));

  async function startRun(input: RunInput) {
    const runId = await wake(input);
    await classRun(runId);
    return runId;
  }

  /** The run writes on a task, by its own run token. */
  const touch = (runId: string, issueId: string) => db.transaction((tx) =>
    recordAgentTaskWrite(tx, { companyId, issueId, write: { runId, proven: true } }));

  async function setContext(runId: string, patch: Record<string, unknown>) {
    const [run] = await db.select({ context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    await db.update(heartbeatRuns).set({ contextSnapshot: { ...(run!.context as Record<string, unknown>), ...patch } })
      .where(eq(heartbeatRuns.id, runId));
  }

  /** A later wake folds into the run, as wake admission does it: stamped by the server, then merged. */
  async function foldWake(runId: string, cause: ClassedWakeCausingActor) {
    const [run] = await db.select({ context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const incoming: Record<string, unknown> = {};
    await stampWakeCausingActor(db, companyId, [incoming], cause);
    await db.update(heartbeatRuns).set({ contextSnapshot: mergeCoalescedContextSnapshot(run!.context, incoming) })
      .where(eq(heartbeatRuns.id, runId));
  }

  /** The run's links with their marks. */
  async function marks(runId: string): Promise<Record<string, boolean>> {
    const rows = await db.select({ issueId: runAccessTasks.issueId, passesOn: runAccessTasks.passesOn })
      .from(runAccessTasks).where(eq(runAccessTasks.runId, runId));
    return Object.fromEntries(rows.map((row) => [row.issueId, row.passesOn]));
  }

  const people = async (issueId: string) => (await listTaskPeople(db, { companyId, issueId })).map((row) => row.userId);

  /**
   * Whether the run counts the member now. Test 11 (PAR-20421): everyone the
   * run may put on a task (`runWorksFor`) is always counted at call time.
   */
  async function countsMember(runId: string) {
    const atCall = await runPeopleAtCall(db, { companyId, runId });
    const worksFor = await runWorksFor(db, { companyId, runId });
    const mayAttach = [...worksFor.userIds];
    for (const issueId of worksFor.wakeTaskIds) {
      mayAttach.push(...(await people(issueId)).filter((userId): userId is string => userId !== null));
    }
    for (const userId of mayAttach) expect(atCall!.userIds).toContain(userId);
    return atCall!.userIds.includes(MEMBER);
  }

  it("1. a run that only wrote on the member's tasks does not pass him to the runs it wakes", async () => {
    const a = await startRun({ user: OWNER, task: await task() });
    await touch(a, await memberTask());
    const [taskB, taskC] = [await task(), await task()];
    const b = await wake({ wokenBy: a, task: taskB });
    await touch(a, await memberTask());
    await classRun(b);
    const c = await startRun({ wokenBy: b, task: taskC });

    expect(await countsMember(a)).toBe(true);
    expect(await countsMember(b)).toBe(false);
    expect(await countsMember(c)).toBe(false);
    expect(await people(taskB)).toEqual([OWNER]);
    expect(await people(taskC)).toEqual([OWNER]);
  });

  it("2. a run woken for the member's task passes him down the chain", async () => {
    let runId = await startRun({ user: OWNER, task: await memberTask() });
    for (let step = 0; step < 3; step++) {
      runId = await startRun({ wokenBy: runId });
      expect(await countsMember(runId)).toBe(true);
    }
  });

  it("3. he is still counted after runs without a task and runs on other tasks", async () => {
    let runId = await startRun({ user: OWNER, task: await memberTask() });
    for (const issueId of [undefined, undefined, await task(), await task(), await task()]) {
      runId = await startRun({ wokenBy: runId, task: issueId });
      expect(await countsMember(runId)).toBe(true);
    }
  });

  it("4. he is counted down the chain when he acts on the task after the next run was classed", async () => {
    const wakeTask = await task();
    const a = await startRun({ user: OWNER, task: wakeTask });
    const b = await startRun({ wokenBy: a });
    expect(await countsMember(b)).toBe(false);
    await memberActsOn(wakeTask);
    const c = await startRun({ wokenBy: b });
    const d = await startRun({ wokenBy: c });
    for (const runId of [b, c, d]) expect(await countsMember(runId)).toBe(true);
  });

  it("5. a run whose cause was replaced after classing still passes him on", async () => {
    const a = await startRun({ user: OWNER, task: await memberTask() });
    const b = await startRun({ wokenBy: a });
    const other = await startRun({ user: OWNER, task: await task() });
    await setContext(b, { [WAKE_CAUSE_CONTEXT_KEY]: agentCause(other) });
    expect(await countsMember(await startRun({ wokenBy: b }))).toBe(true);
    await classAgain(b);
    expect(await countsMember(await startRun({ wokenBy: b }))).toBe(true);
  });

  it("6. an unproven write reaches the woken run from the wake task, not from a task only written on", async () => {
    const unproven = async () => {
      const issueId = await task();
      await recordAgentTaskWrite(db, { companyId, issueId, write: { runId: null, proven: false } });
      return issueId;
    };
    const unprovenTask = async (runId: string) => (await runPeopleAtCall(db, { companyId, runId }))!.unprovenTask;
    const wokenForIt = await startRun({ user: OWNER, task: await unproven() });
    expect(await unprovenTask(await startRun({ wokenBy: wokenForIt }))).toBe(true);

    const wroteOnIt = await startRun({ user: OWNER, task: await task() });
    await touch(wroteOnIt, await unproven());
    expect(await unprovenTask(wroteOnIt)).toBe(true);
    expect(await unprovenTask(await startRun({ wokenBy: wroteOnIt }))).toBe(false);
  });

  it("7. a retry and a helper keep every link and mark; a run the helper wakes does not get the touched one", async () => {
    const [wakeTask, touched] = [await task(), await memberTask()];
    const a = await startRun({ user: OWNER, task: wakeTask });
    await touch(a, touched);
    const retry = await startRun({ retryOf: a });
    const helper = await startRun({ parent: a });
    for (const runId of [retry, helper]) {
      expect(await marks(runId)).toEqual({ [wakeTask]: true, [touched]: false });
      expect(await countsMember(runId)).toBe(true);
    }
    const woken = await startRun({ wokenBy: helper });
    expect(await marks(woken)).toEqual({ [wakeTask]: true });
    expect(await countsMember(woken)).toBe(false);
  });

  it("8. a touched link is raised at classing and never lowered by a later touch", async () => {
    const [ownTask, inherited] = [await task(), await task()];
    const becameWakeTask = await startRun({});
    await touch(becameWakeTask, ownTask);
    expect(await marks(becameWakeTask)).toEqual({ [ownTask]: false });
    await setContext(becameWakeTask, { issueId: ownTask });
    await classAgain(becameWakeTask);
    expect(await marks(becameWakeTask)).toEqual({ [ownTask]: true });

    const wokenForIt = await startRun({ user: OWNER, task: inherited });
    const heir = await wake({ wokenBy: wokenForIt });
    await touch(heir, inherited);
    expect(await marks(heir)).toEqual({ [inherited]: false });
    await classRun(heir);
    expect(await marks(heir)).toEqual({ [inherited]: true });

    await touch(becameWakeTask, ownTask);
    await touch(heir, inherited);
    expect(await marks(becameWakeTask)).toEqual({ [ownTask]: true });
    expect(await marks(heir)).toEqual({ [inherited]: true });

    // Nor by a source that hands the same task over as false, next to one that passes on.
    const [sourceTask, held] = [await task(), await task()];
    const source = await startRun({ user: OWNER, task: sourceTask });
    await touch(source, held);
    const retry = await wake({ retryOf: source });
    await db.insert(runAccessTasks).values({ companyId, runId: retry, issueId: held });
    await classRun(retry);
    expect(await marks(retry)).toEqual({ [sourceTask]: true, [held]: true });
  });

  it("9. cutover: a link saved without a mark passes on, and a later touch and classing keep it", async () => {
    const [wakeTask, saved, touched] = [await task(), await memberTask(), await task()];
    const a = await startRun({ user: OWNER, task: wakeTask });
    await db.insert(runAccessTasks).values({ companyId, runId: a, issueId: saved });
    expect(await countsMember(await startRun({ wokenBy: a }))).toBe(true);
    await touch(a, saved);
    await touch(a, touched);
    await classAgain(a);
    expect(await marks(a)).toEqual({ [wakeTask]: true, [saved]: true, [touched]: false });
  });

  it("10. a follow-up task made by a run woken for the member's task carries him, and so does a run woken on it", async () => {
    const a = await startRun({ user: OWNER, task: await memberTask() });
    const followUp = await task();
    await touch(a, followUp);
    expect(await people(followUp)).toContain(MEMBER);
    // A system wake takes over no links: only the task's own row carries him.
    expect(await countsMember(await startRun({ task: followUp }))).toBe(true);
  });

  it("13. the class person passes from agent run to agent run without any task", async () => {
    let runId = await startRun({ user: MEMBER });
    for (let step = 0; step < 2; step++) {
      runId = await startRun({ wokenBy: runId });
      expect(await marks(runId)).toEqual({});
      expect(await countsMember(runId)).toBe(true);
    }
  });

  it("14. a member's run without a task puts him on the task it wakes a run for, and the next run counts him", async () => {
    const a = await startRun({ user: MEMBER });
    const unblocked = await task();
    const b = await startRun({ wokenBy: a, task: unblocked });
    expect(await people(unblocked)).toContain(MEMBER);
    expect(await countsMember(await startRun({ wokenBy: b }))).toBe(true);
  });

  it("15. two sources that hold one task with different marks store it once, as passing on", async () => {
    const shared = await task();
    const holdsTrue = await startRun({ user: OWNER, task: shared });
    const holdsFalse = await startRun({ user: OWNER });
    await touch(holdsFalse, shared);
    expect(await marks(await startRun({ retryOf: holdsFalse, wokenBy: holdsTrue }))).toEqual({ [shared]: true });
    expect(await marks(await startRun({ retryOf: holdsTrue, wokenBy: holdsFalse }))).toEqual({ [shared]: true });
    // Both of these hand over every link, so the false one is merged too, in either order.
    expect(await marks(await startRun({ retryOf: holdsTrue, parent: holdsFalse }))).toEqual({ [shared]: true });
    expect(await marks(await startRun({ retryOf: holdsFalse, parent: holdsTrue }))).toEqual({ [shared]: true });
  });

  it("16. a source's current wake task passes on, also when it was never classed or holds only a touched link to it", async () => {
    for (const source of ["retryOf", "parent", "wokenBy"] as const) {
      const wakeTask = await memberTask();
      const neverClassed = await wake({ user: OWNER, task: wakeTask });
      expect(await marks(neverClassed)).toEqual({});
      const first = await startRun({ [source]: neverClassed });
      expect(await marks(first), source).toEqual({ [wakeTask]: true });

      await touch(neverClassed, wakeTask);
      expect(await marks(neverClassed)).toEqual({ [wakeTask]: false });
      const second = await startRun({ [source]: neverClassed });
      expect(await marks(second), source).toEqual({ [wakeTask]: true });
      expect(await countsMember(second), source).toBe(true);
    }
  });

  // PAR-22389: two wakes folded into one run that is not classed yet. The run
  // that is not kept as the wake cause still counts as a causing run.
  describe("17. a second wake folds into an unclassed run", () => {
    /** The member sits on the wake task of the causing run, or is only its class person. */
    const carriers = {
      "on its wake task": async () => {
        const issueId = await memberTask();
        return { runId: await startRun({ user: OWNER, task: issueId }), links: { [issueId]: true } };
      },
      "as its class person": async () => ({ runId: await startRun({ user: MEMBER }), links: {} }),
    };

    async function expectCountedNotAttached(runId: string, ownTask: string, links: Record<string, boolean>) {
      expect(await marks(runId)).toEqual({ ...links, [ownTask]: true });
      expect(await countsMember(runId)).toBe(true);
      // He limits the run, but the run does not work for him: no task gets him.
      expect((await runWorksFor(db, { companyId, runId })).userIds).not.toContain(MEMBER);
      expect(await people(ownTask)).not.toContain(MEMBER);
      const touched = await task();
      await touch(runId, touched);
      expect(await people(touched)).not.toContain(MEMBER);
    }

    it.each(Object.entries(carriers))("keeps the replaced earlier causing run (member %s)", async (_name, carrier) => {
      const [ownTask, otherTask] = [await task(), await task()];
      const { runId: earlier, links } = await carrier();
      const later = await startRun({ user: OWNER, task: otherTask });
      const run = await wake({ wokenBy: earlier, task: ownTask });
      await foldWake(run, agentCause(later));
      await classRun(run);
      await expectCountedNotAttached(run, ownTask, { ...links, [otherTask]: true });
    });

    it.each(Object.entries(carriers))("keeps the dropped incoming causing run on a person's run (member %s)", async (_name, carrier) => {
      const ownTask = await task();
      const { runId: incoming, links } = await carrier();
      const run = await wake({ user: OWNER, task: ownTask });
      await setContext(run, { [WAKE_CAUSE_CONTEXT_KEY]: { type: "user", userId: OWNER } });
      await foldWake(run, agentCause(incoming));
      await classRun(run);
      await expectCountedNotAttached(run, ownTask, links);
    });

    it("takes over only the links that pass on, and counts a causing run it cannot read", async () => {
      const [ownTask, wakeTask] = [await task(), await task()];
      const earlier = await startRun({ user: OWNER, task: wakeTask });
      await touch(earlier, await memberTask());
      const run = await wake({ wokenBy: earlier, task: ownTask });
      await foldWake(run, { type: "user", userId: OWNER });
      await classRun(run);
      expect(await marks(run)).toEqual({ [wakeTask]: true, [ownTask]: true });
      expect(await countsMember(run)).toBe(false);
      expect((await runPeopleAtCall(db, { companyId, runId: run }))!.unreadableSourceRun).toBe(false);

      await foldWake(run, agentCause(randomUUID()));
      expect((await runPeopleAtCall(db, { companyId, runId: run }))!.unreadableSourceRun).toBe(true);
    });
  });
});

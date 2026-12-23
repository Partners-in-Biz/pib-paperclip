import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issueAccessPeople,
  issues,
  routines,
  routineTriggers,
} from "@paperclipai/db";
import { documentAnnotationService } from "../services/document-annotations.js";
import { documentService } from "../services/documents.js";
import { WAKE_CAUSE_CONTEXT_KEY, type ClassedWakeCausingActor } from "../services/heartbeat/causing-actor.js";
import {
  addTaskPeople,
  addTaskPersonForAction,
  listTaskPeople,
  recordAgentTaskWrite,
  runPeopleAtCall,
  runWorksFor,
  takeOverTaskPeople,
} from "../services/issue-access-people.js";
import { issueService } from "../services/issues.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { routineService } from "../services/routines.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-23134 (plan PAR-23102 rev 5, stage 1): `issue_access_people.passes_on`.
 * A run copies from its wake task only the people who pass on, and a copy on a
 * task it only wrote on takes them no further. The numbers are those of the
 * plan's "Verification". The member sits only in task rows unless a test says
 * otherwise; a "system run" is one nobody's click or run caused.
 */

const support = await getEmbeddedPostgresTestSupport();

const eventBusStub = {
  forPlugin() { return { emit: async () => {}, subscribe: () => {}, clear: () => {} }; },
} as unknown as Parameters<typeof buildHostServices>[3];

describe("people passes_on database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("which people a run's write passes on (PAR-23102 stage 1)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let issueSvc: ReturnType<typeof issueService>;
  let routineSvc: ReturnType<typeof routineService>;
  const OWNER = `owner-${randomUUID()}`;
  const MEMBER = `member-${randomUUID()}`;
  const UNPROVEN = "unproven write";
  const companyId = randomUUID();
  let agentId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-people-passes-on-");
    db = createDb(tempDb.connectionString);
    issueSvc = issueService(db);
    routineSvc = routineService(db, {
      runtimeEnv: {},
      heartbeat: {
        // Dispatch deletes a task whose wake was not queued, so the wake leaves a queued run.
        wakeup: async (_agentId, opts) => {
          const issueId = opts.payload?.issueId as string;
          const [run] = await db.insert(heartbeatRuns).values({
            companyId, agentId, invocationSource: "assignment", status: "queued", contextSnapshot: { issueId },
          }).returning();
          await db.update(issues).set({ executionRunId: run!.id, executionLockedAt: new Date() }).where(eq(issues.id, issueId));
          return { id: run!.id };
        },
      },
    });
    await db.insert(companies).values({ id: companyId, name: "People pass on",
      issuePrefix: `Q${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, defaultResponsibleUserId: OWNER });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: MEMBER, status: "active", membershipRole: "member" },
    ]);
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

  const actsOn = (issueId: string, userId = MEMBER) => addTaskPersonForAction(db, { companyId, issueId, userId });

  /** A task the member acted on. */
  async function memberTask() {
    const issueId = await task();
    await actsOn(issueId);
    return issueId;
  }

  /** A task that has the member (or an unproven write) only as a copy that does not pass on. */
  async function copiedTask(who: string = MEMBER) {
    const issueId = await task();
    await db.insert(issueAccessPeople).values(who === UNPROVEN
      ? { companyId, issueId, userId: null, kind: "unproven_write", source: "from_run", passesOn: false }
      : { companyId, issueId, userId: who, kind: "person", source: "from_run", passesOn: false });
    return issueId;
  }

  type RunInput = { user?: string; wokenBy?: string; task?: string };

  /** A classed run. Neither `user` nor `wokenBy`: a system run. */
  async function startRun(input: RunInput) {
    const [request] = input.user
      ? await db.insert(agentWakeupRequests).values({
          companyId, agentId, source: "on_demand", status: "claimed", requestedByActorType: "user", requestedByActorId: input.user,
        }).returning()
      : [];
    const cause: ClassedWakeCausingActor | null = input.user ? null
      : input.wokenBy ? { type: "agent", agentId, runId: input.wokenBy } : { type: "system", origin: "recovery_liveness" };
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, invocationSource: "on_demand", status: "running", startedAt: new Date(),
      wakeupRequestId: request?.id ?? null,
      contextSnapshot: { ...(input.task ? { issueId: input.task } : {}), ...(cause ? { [WAKE_CAUSE_CONTEXT_KEY]: cause } : {}) },
    }).returning();
    await initializeRunIdentity(db, { companyId, runId: run!.id, responsibleUserId: OWNER, cause: "company_default" });
    return run!.id;
  }

  /** Test 14 (PAR-20421): everyone the run may put on a task is counted for it at call time. */
  async function countedPeople(runId: string) {
    const atCall = (await runPeopleAtCall(db, { companyId, runId }))!;
    const worksFor = await runWorksFor(db, { companyId, runId });
    const mayAttach: Array<string | null> = [...worksFor.userIds];
    for (const issueId of worksFor.wakeTaskIds) {
      mayAttach.push(...(await listTaskPeople(db, { companyId, issueId })).map((row) => row.userId));
    }
    for (const userId of mayAttach) if (userId) expect(atCall.userIds).toContain(userId);
    return atCall;
  }
  const countsMember = async (runId: string) => (await countedPeople(runId)).userIds.includes(MEMBER);

  /** The run writes on an existing task (a new one when none is named), by its own run token. */
  async function writes(runId: string, issueId?: string) {
    const target = issueId ?? await task();
    await db.transaction((tx) => recordAgentTaskWrite(tx, { companyId, issueId: target, write: { runId, proven: true } }));
    await countedPeople(runId);
    return target;
  }

  /** The live mark of one person (default the member) or of the unproven write; undefined: no live row. */
  async function mark(issueId: string, who: string = MEMBER): Promise<boolean | undefined> {
    const rows = await db.select({ passesOn: issueAccessPeople.passesOn }).from(issueAccessPeople).where(and(
      eq(issueAccessPeople.issueId, issueId), isNull(issueAccessPeople.removedAt),
      who === UNPROVEN ? eq(issueAccessPeople.kind, "unproven_write") : eq(issueAccessPeople.userId, who),
    ));
    expect(rows.length).toBeLessThanOrEqual(1);
    return rows[0]?.passesOn;
  }

  const takeOver = (issueId: string) => db.transaction((tx) =>
    takeOverTaskPeople(tx, { companyId, issueId, removedByUserId: OWNER }));

  /** The owner's scheduled routine under a standing task. */
  async function routineUnder(parentIssueId: string) {
    const routine = await routineSvc.create(companyId, {
      projectId: null, goalId: null, parentIssueId, title: `Nightly ${randomUUID()}`, description: "Clean up",
      assigneeAgentId: agentId, priority: "medium", status: "active",
      concurrencyPolicy: "always_enqueue", catchUpPolicy: "skip_missed", variables: [],
    }, { userId: OWNER });
    await routineSvc.createTrigger(routine.id, {
      kind: "schedule", enabled: true, cronExpression: "0 1 * * *", timezone: "UTC",
    }, { userId: OWNER });
    return routine.id;
  }

  /** The schedule fires; returns the task the routine made. */
  async function fires(routineId: string) {
    const due = new Date(Date.now() - 60_000);
    await db.update(routineTriggers).set({ nextRunAt: due }).where(eq(routineTriggers.routineId, routineId));
    await routineSvc.tickScheduledTriggers(new Date());
    const children = await db.select({ id: issues.id, parentId: issues.parentId }).from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.originId, routineId)));
    expect(children).toHaveLength(1);
    return children[0]!.id;
  }

  /** PAR-2035 to PAR-22062: the nightly child's run writes X, and a run it wakes on X writes Y. */
  async function nightlyChain(standing: string) {
    const child = await fires(await routineUnder(standing));
    const first = await startRun({ task: child });
    const x = await writes(first);
    const second = await startRun({ wokenBy: first, task: x });
    const y = await writes(second);
    return { child, first, x, y };
  }

  async function expectIncidentStopped(standing: string) {
    const { child, first, x, y } = await nightlyChain(standing);
    expect({ x: await mark(x), y: await mark(y) }).toEqual({ x: undefined, y: undefined });
    // He still limits the nightly run itself, and the standing row is not changed.
    expect(await mark(child)).toBe(false);
    expect(await countsMember(first)).toBe(true);
    expect(await mark(standing)).toBe(true);
  }

  it("1. the incident: a standing task's member does not spread through its nightly routine", async () => {
    const standing = await task();
    await db.insert(issueAccessPeople).values({ companyId, issueId: standing, userId: MEMBER, kind: "person", source: "from_run", passesOn: true });
    await expectIncidentStopped(standing);
  });

  /** A row as code from before the migration writes it: the column is not named. */
  const insertOldRow = (issueId: string) => db.execute(sql`
    INSERT INTO issue_access_people (company_id, issue_id, user_id, kind, source)
    VALUES (${companyId}, ${issueId}, ${MEMBER}, 'person', 'from_run')`);

  it("2. the same with a standing row from before the migration", async () => {
    const standing = await task();
    await insertOldRow(standing);
    await expectIncidentStopped(standing);
  });

  it("3. the same after he comments on the standing task", async () => {
    const standing = await task();
    await issueSvc.addComment(standing, "Please look at this", { userId: MEMBER });
    await expectIncidentStopped(standing);
  });

  describe("4. a routine that is partly his passes him on", () => {
    const parts = {
      "he saved a revision and someone else edited afterwards": async (routineId: string) => {
        await routineSvc.update(routineId, { description: "His text" }, { userId: MEMBER });
        await routineSvc.update(routineId, { title: `Renamed ${randomUUID()}` }, { userId: OWNER });
        return { updatedByUserId: OWNER, responsibleUserId: OWNER };
      },
      "he is the last updater without a revision": async (routineId: string) => {
        await db.update(routines).set({ updatedByUserId: MEMBER }).where(eq(routines.id, routineId));
        return { updatedByUserId: MEMBER, responsibleUserId: OWNER };
      },
      "he is only the responsible user": async (routineId: string) => {
        // The run takes it from the latest revision, so it is set as an owner's edit does.
        await routineSvc.update(routineId, { responsibleUserId: MEMBER }, { userId: OWNER });
        return { updatedByUserId: OWNER, responsibleUserId: MEMBER };
      },
    };
    it.each(Object.entries(parts))("%s", async (name, makeHis) => {
      const routineId = await routineUnder(await memberTask());
      const expected = await makeHis(routineId);
      const [row] = await db.select({ updatedByUserId: routines.updatedByUserId, responsibleUserId: routines.responsibleUserId })
        .from(routines).where(eq(routines.id, routineId));
      expect(row).toEqual(expected);
      const savers = (await routineSvc.listRevisions(routineId)).map((revision) => revision.createdByUserId);
      expect(savers.includes(MEMBER)).toBe(name.startsWith("he saved"));

      const child = await fires(routineId);
      expect(await mark(child)).toBe(true);
      expect(await mark(await writes(await startRun({ task: child })))).toBe(false);
    });
  });

  it("5. a run woken for a task he acted on puts him on the task it writes on, and a run there counts him", async () => {
    const x = await writes(await startRun({ task: await memberTask() }));
    expect(await mark(x)).toBe(false);
    expect(await countsMember(await startRun({ task: x }))).toBe(true);
  });

  it("6. a follow-up, a subtask and an unblock task carry him on", async () => {
    const wakeTask = await memberTask();
    const runId = await startRun({ task: wakeTask });
    const made = { status: "todo" as const, createdByAgentId: agentId, actorRunId: runId, agentWrite: { runId, proven: true } };
    const followUp = await issueSvc.create(companyId, { ...made, title: "Follow-up" });
    const subtask = await issueSvc.create(companyId, { ...made, title: "Subtask", parentId: wakeTask });
    const { issue: unblock } = await issueSvc.createChild(wakeTask, { ...made, title: "Unblock", blockParentUntilDone: true });
    for (const { id, title } of [followUp, subtask, unblock]) {
      expect(await mark(id), title).toBe(true);
      const next = await startRun({ task: id });
      expect(await countsMember(next), title).toBe(true);
      expect(await mark(await writes(next)), title).toBe(false);
    }
  });

  describe("7. a copied row takes him no further until he acts there", () => {
    const comments = {
      "a comment": async (issueId: string) => {
        await issueSvc.addComment(issueId, "My answer", { userId: MEMBER });
      },
      "a new thread on a document": async (issueId: string) => {
        await startThread(issueId, MEMBER);
      },
      "a reply in a document thread": async (issueId: string) => {
        const thread = await startThread(issueId, OWNER);
        expect(await mark(issueId)).toBe(false);
        await documentAnnotationService(db).addComment(issueId, "plan", thread.id, { body: "My reply" },
          { actorType: "user", actorId: MEMBER, userId: MEMBER });
      },
    };

    async function startThread(issueId: string, userId: string) {
      const { document } = await documentService(db).upsertIssueDocument({
        issueId, key: "plan", title: "Plan", format: "markdown", body: "Alpha selected text omega", createdByUserId: OWNER,
      });
      return documentAnnotationService(db).createThread(issueId, "plan", {
        baseRevisionId: document.latestRevisionId!,
        baseRevisionNumber: document.latestRevisionNumber,
        selector: {
          quote: { exact: "selected text", prefix: "Alpha ", suffix: " omega" },
          position: { normalizedStart: 6, normalizedEnd: 19, markdownStart: 6, markdownEnd: 19 },
        },
        body: "Please change this",
      }, { actorType: "user", actorId: userId, userId });
    }

    it.each(Object.entries(comments))("%s", async (_name, commentOn) => {
      const x = await writes(await startRun({ task: await memberTask() }));
      expect(await mark(x)).toBe(false);
      expect(await mark(await writes(await startRun({ task: x })))).toBeUndefined();

      await commentOn(x);
      expect(await mark(x)).toBe(true);
      expect(await mark(await writes(await startRun({ task: x })))).toBe(false);
    });
  });

  it("8. a run he caused, or whose class person he is, puts him on every task it writes on", async () => {
    for (const wakeTask of [await task(), undefined]) {
      const caused = await startRun({ user: MEMBER, task: wakeTask });
      const memberClass = await startRun({ wokenBy: caused });
      for (const runId of [caused, memberClass]) {
        for (let write = 0; write < 2; write++) expect(await mark(await writes(runId))).toBe(true);
      }
    }
  });

  it("9. a subtask takes the parent row's mark, and a re-parent only raises it", async () => {
    const subtaskOf = async (parentId: string) =>
      (await issueSvc.create(companyId, { title: "Subtask", status: "todo", parentId, createdByUserId: OWNER })).id;
    const [passing, copied] = [await memberTask(), await copiedTask()];
    const subtask = await subtaskOf(copied);
    expect(await mark(subtask)).toBe(false);
    await issueSvc.update(subtask, { parentId: passing, actorUserId: OWNER });
    expect(await mark(subtask)).toBe(true);
    await issueSvc.update(subtask, { parentId: copied, actorUserId: OWNER });
    expect(await mark(subtask)).toBe(true);
    expect(await mark(await subtaskOf(passing))).toBe(true);
  });

  it("a plugin cannot stop the parent's people from passing on", async () => {
    const parentId = await memberTask();
    const host = buildHostServices(db, randomUUID(), "paperclip.passes-on-test", eventBusStub);
    try {
      // The field is not in the plugin contract, but the host spreads what the plugin sends.
      const input = { companyId, title: "Plugin subtask", parentId, parentPeoplePassOnOnlyFor: [] };
      const child = await host.issues.create(input as Parameters<typeof host.issues.create>[0]);
      expect(await mark(child.id)).toBe(true);
    } finally {
      host.dispose();
    }
  });

  describe("10. raising a mark", () => {
    it("stores one true row from a true and a false source, in either order", async () => {
      const [passing, copied] = [await memberTask(), await copiedTask()];
      for (const fromIssueIds of [[passing, copied], [copied, passing]]) {
        const target = await task();
        await addTaskPeople(db, { companyId, issueId: target, source: "from_parent", fromIssueIds });
        expect(await mark(target)).toBe(true);
      }
    });

    it("never lowers a true mark", async () => {
      const target = await memberTask();
      await writes(await startRun({ task: await memberTask() }), target);
      expect(await mark(target)).toBe(true);
    });

    it("lets concurrent writers of the same people finish", async () => {
      const others = Array.from({ length: 6 }, () => `person-${randomUUID()}`);
      for (let round = 0; round < 5; round++) {
        const target = await copiedTask(others[0]);
        await Promise.all([others, [...others].reverse(), others, [...others].reverse()].map((userIds) =>
          db.transaction((tx) => addTaskPeople(tx, { companyId, issueId: target, source: "user_action", userIds }))));
        for (const userId of others) expect(await mark(target, userId)).toBe(true);
      }
    }, 30_000);

    /** Until some session waits for a lock on this test's database. */
    async function untilOneWaits() {
      for (let attempt = 0; attempt < 200; attempt++) {
        const [row] = await db.execute<{ waiting: number }>(sql`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        if (row!.waiting > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("the writer never waited for the task lock");
    }

    const callers = {
      "in a transaction that updates the task later": (issueId: string) => db.transaction(async (tx) => {
        await addTaskPersonForAction(tx, { companyId, issueId, userId: MEMBER });
        await tx.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, issueId));
      }),
      "on the plain database": (issueId: string) => actsOn(issueId),
    };
    it.each(Object.entries(callers))("keeps him when a take-over removes the false row in between, %s", async (_name, act) => {
      const target = await copiedTask();
      let writer: Promise<void> | undefined;
      await db.transaction(async (tx) => {
        // The take-over holds the task; the writer passes its first insert and waits here.
        await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, target)).for("no key update");
        writer = act(target);
        writer.catch(() => undefined);
        await untilOneWaits();
        const [result] = await takeOverTaskPeople(tx, { companyId, issueId: target, removedByUserId: OWNER });
        expect(result!.removedUserIds).toEqual([MEMBER]);
      });
      await writer;
      expect(await mark(target)).toBe(true);
    }, 30_000);
  });

  it("11. an unproven write follows the same marks", async () => {
    const unprovenWrite = (issueId: string, runId: string | null = null) =>
      recordAgentTaskWrite(db, { companyId, issueId, write: { runId, proven: runId !== null } });
    const source = await task();
    await unprovenWrite(source);
    expect(await mark(source, UNPROVEN)).toBe(true);
    const unreadable = await task();
    await unprovenWrite(unreadable, randomUUID());
    expect(await mark(unreadable, UNPROVEN)).toBe(true);

    const runId = await startRun({ task: source });
    const x = await writes(runId);
    expect(await mark(x, UNPROVEN)).toBe(false);
    expect((await countedPeople(await startRun({ task: x }))).unprovenTask).toBe(true);
    expect(await mark(await writes(await startRun({ task: x })), UNPROVEN)).toBeUndefined();
    await unprovenWrite(x);
    expect(await mark(x, UNPROVEN)).toBe(true);
    expect(await mark(await writes(await startRun({ task: x })), UNPROVEN)).toBe(false);

    const followUp = await issueSvc.create(companyId, {
      title: "Follow-up", status: "todo", createdByAgentId: agentId, actorRunId: runId, agentWrite: { runId, proven: true },
    });
    expect(await mark(followUp.id, UNPROVEN)).toBe(true);
    expect(await mark(await fires(await routineUnder(source)), UNPROVEN)).toBe(false);
  });

  it("12. a take-over removes passing and copied rows alike, and a later action adds him again", async () => {
    const other = `member-${randomUUID()}`;
    const target = await copiedTask();
    await actsOn(target, other);
    await takeOver(target);
    expect([await mark(target), await mark(target, other)]).toEqual([undefined, undefined]);
    await actsOn(target);
    expect(await mark(target)).toBe(true);
  });

  it("13. an insert that does not name the mark passes on", async () => {
    const target = await task();
    await insertOldRow(target);
    expect(await mark(target)).toBe(true);
  });

  // 14 is asserted in `countedPeople`, on every write of every test here.

  it("15. copies are false: a system run's write takes him one task further, not two", async () => {
    const x = await writes(await startRun({ task: await memberTask() }));
    const y = await writes(await startRun({ task: x }));
    expect({ x: await mark(x), y: await mark(y) }).toEqual({ x: false, y: undefined });
  });

  it("16. his own run passes him on from the task it writes on, not from one it only started on", async () => {
    for (const y of [await task(), await copiedTask()]) {
      await writes(await startRun({ user: MEMBER }), y);
      expect(await mark(y)).toBe(true);
      expect(await mark(await writes(await startRun({ task: y })))).toBe(false);
    }
    const started = await task();
    const runId = await startRun({ user: MEMBER, task: started });
    expect(await mark(started)).toBe(false);
    await writes(runId, started);
    expect(await mark(started)).toBe(true);
  });
});

import { and, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import {
  companyMemberships,
  heartbeatRuns,
  issueAccessPeople,
  issues,
  runAccessTasks,
  runIdentityContexts,
  type Db,
  type IssueAccessPeopleSource,
} from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { readOtherCausingRunIds } from "./heartbeat/causing-actor.js";
import { loadRunBoundIssue } from "./issue-creation-source.js";
import { wakeCauseOfRun } from "./run-plugin-caller.js";

/**
 * The people of a task (PAR-16697 plan rev 4, "Target design" 1 and 2).
 *
 * `addTaskPeople` is the only live writer of `issue_access_people` (the
 * one-off backfill, `issue-access-people-backfill.ts`, is the other). It only ever
 * adds: a live row is never replaced, and it removes none; the owner
 * take-over (`takeOverTaskPeople`, stage 2) is the only remover. Callers run
 * it inside the transaction of the action that caused it, so a failed people
 * write fails the action (fail closed).
 *
 * Stage 1a calls it from the person-action write functions of the census
 * (PAR-17364, section 3): create, assign, comment, title or description edit,
 * document or attachment write, interaction answer, reopen, re-parent. A status,
 * label or priority change adds nobody (D3).
 */

type PeopleTx = Pick<Db, "select" | "selectDistinct" | "insert">;
type LinkTx = PeopleTx & Pick<Db, "execute">;

function distinctIds(values: ReadonlyArray<string | null | undefined> | undefined): string[] {
  return [...new Set((values ?? []).map((value) => value?.trim() ?? "").filter((value) => value.length > 0))];
}

export async function addTaskPeople(
  tx: PeopleTx,
  input: {
    companyId: string;
    issueId: string;
    source: IssueAccessPeopleSource;
    /** People who acted on the task. */
    userIds?: ReadonlyArray<string | null | undefined>;
    /** Tasks whose live rows (people and unproven writes) the task takes over. */
    fromIssueIds?: ReadonlyArray<string | null | undefined>;
  },
): Promise<void> {
  const userIds = distinctIds(input.userIds);
  if (userIds.length > 0) {
    await tx.insert(issueAccessPeople).values(userIds.map((userId) => ({
      companyId: input.companyId, issueId: input.issueId, userId, kind: "person" as const, source: input.source,
    }))).onConflictDoNothing();
  }
  const fromIssueIds = distinctIds(input.fromIssueIds).filter((id) => id !== input.issueId);
  if (fromIssueIds.length === 0) return;
  // Company-scoped: a task of another company passes nobody on.
  const inherited = await tx.selectDistinct({ userId: issueAccessPeople.userId, kind: issueAccessPeople.kind })
    .from(issueAccessPeople)
    .where(and(
      eq(issueAccessPeople.companyId, input.companyId),
      inArray(issueAccessPeople.issueId, fromIssueIds),
      isNull(issueAccessPeople.removedAt),
    ));
  if (inherited.length === 0) return;
  await tx.insert(issueAccessPeople).values(inherited.map((row) => ({
    companyId: input.companyId, issueId: input.issueId, userId: row.userId, kind: row.kind, source: input.source,
  }))).onConflictDoNothing();
}

/**
 * F13 (PAR-16697 census, D3): the one funnel for an interaction answer. Every
 * resolved row whose resolver is a person puts that person on its task, in the
 * answer's transaction. Callers pass the rows their resolving update returned.
 */
export async function resolveTaskInteraction<T extends {
  companyId: string; issueId: string; status: string; resolvedByUserId: string | null; resolvedByAgentId: string | null;
}>(tx: LinkTx, rows: T[], agentWrite: AgentTaskWrite | null = null): Promise<T[]> {
  for (const row of rows) {
    if (row.status === "pending") continue;
    // Stage 1b: an agent's answer links its proven run, else marks the task unproven.
    if (row.resolvedByAgentId) {
      await recordAgentTaskWrite(tx, { companyId: row.companyId, issueId: row.issueId, write: agentWrite });
      continue;
    }
    await addTaskPersonForAction(tx, { companyId: row.companyId, issueId: row.issueId, userId: row.resolvedByUserId });
  }
  return rows;
}

/** A person's action on a task (D3): puts that person on the task. */
export async function addTaskPersonForAction(
  tx: PeopleTx,
  input: { companyId: string; issueId: string; userId: string | null | undefined },
): Promise<void> {
  if (!input.userId) return;
  await addTaskPeople(tx, { companyId: input.companyId, issueId: input.issueId, source: "user_action", userIds: [input.userId] });
}

/**
 * The tasks a run works on: its links (`run_access_tasks`, written from stage
 * 1b) and the task it was woken for. Pass only a run proven by the caller's own
 * run token; a run id from a request body or a long-lived key's header is audit
 * data and never names a list. Company-scoped: a run of another company has no tasks.
 */
export async function runAccessTaskIds(
  tx: Pick<Db, "select">,
  input: { companyId: string; runId: string | null | undefined },
): Promise<string[]> {
  return distinctIds((await runLinksWithMarks(tx, input)).map((link) => link.issueId));
}

/** The links of a run with their marks, then its current wake task, which always passes on. A task can be listed twice. */
async function runLinksWithMarks(
  tx: Pick<Db, "select">,
  input: { companyId: string; runId: string | null | undefined },
): Promise<Array<{ issueId: string; passesOn: boolean }>> {
  if (!input.runId) return [];
  const [run] = await tx.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
  if (!run) return [];
  const linked = await tx.select({ issueId: runAccessTasks.issueId, passesOn: runAccessTasks.passesOn }).from(runAccessTasks)
    .where(and(eq(runAccessTasks.companyId, input.companyId), eq(runAccessTasks.runId, input.runId)));
  const bound = await loadRunBoundIssue(tx as Db, run);
  return bound ? [...linked, { issueId: bound.id, passesOn: true }] : linked;
}

/**
 * The caller's run when its own run token proved it (`agent_jwt`), else null.
 * A long-lived key's `X-Paperclip-Run-Id` header and any run id in a body are
 * not proof (plan rev 4, F2).
 */
export function provenActorRunId(actor: { type: string; source?: string; runId?: string | null }): string | null {
  return actor.type === "agent" && actor.source === "agent_jwt" ? actor.runId?.trim() || null : null;
}

/**
 * An agent's write to a task (PAR-16697 stage 1b, "Target design" 2).
 * `proven` only when the run is the caller's own: its run token
 * (`agent_jwt`), the plugin host's proven tool run, or core acting for the run
 * it executes. A long-lived key (with or without a run header), a run id in a
 * body and a plugin-named run are not proven.
 */
export type AgentTaskWrite = { runId: string | null; proven: boolean };

/** The agent write of a request actor; null for a person or the system. */
export function agentTaskWriteFromActor(
  actor: { type: string; source?: string; runId?: string | null },
): AgentTaskWrite | null {
  if (actor.type !== "agent") return null;
  const proven = provenActorRunId(actor);
  return proven ? { runId: proven, proven: true } : { runId: actor.runId?.trim() || null, proven: false };
}


/**
 * Call in the write's transaction. A proven run is linked to the task and puts
 * its people on it; any other agent write leaves an unproven write row, which
 * makes the task unclassed until an owner takes it over. Null: not an agent
 * write, nothing to record.
 */
export async function recordAgentTaskWrite(
  tx: LinkTx,
  input: { companyId: string; issueId: string; write: AgentTaskWrite | null | undefined },
): Promise<void> {
  if (!input.write) return;
  if (input.write.proven && input.write.runId) {
    await linkRunToTask(tx, { companyId: input.companyId, runId: input.write.runId, issueId: input.issueId, passesOn: false });
    return;
  }
  await addUnprovenWrite(tx, input);
}

async function addUnprovenWrite(tx: PeopleTx, input: { companyId: string; issueId: string }): Promise<void> {
  await tx.insert(issueAccessPeople).values({
    companyId: input.companyId, issueId: input.issueId, userId: null, kind: "unproven_write", source: "from_run",
  }).onConflictDoNothing();
}

/**
 * The people a run carries now: the live rows of every task it is linked to
 * (and its wake's task), its class person and the person who caused its wake.
 * Company-scoped: a run of another company carries nobody.
 */
export async function runPeople(
  tx: LinkTx,
  input: { companyId: string; runId: string },
): Promise<{ userIds: string[]; taskIds: string[] }> {
  const [run] = await tx.select({
    id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
    wakeupRequestId: heartbeatRuns.wakeupRequestId, contextSnapshot: heartbeatRuns.contextSnapshot,
    classKind: runIdentityContexts.pluginCallerKind, classUserId: runIdentityContexts.pluginCallerUserId,
  }).from(heartbeatRuns)
    .leftJoin(runIdentityContexts, and(
      eq(runIdentityContexts.id, heartbeatRuns.activeIdentityContextId),
      eq(runIdentityContexts.companyId, heartbeatRuns.companyId),
    ))
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
  if (!run) return { userIds: [], taskIds: [] };
  const cause = await wakeCauseOfRun(tx, { ...run, contextSnapshot: (run.contextSnapshot ?? null) as Record<string, unknown> | null });
  return {
    userIds: distinctIds([run.classKind === "person" ? run.classUserId : null, cause.type === "user" ? cause.userId : null]),
    taskIds: await runAccessTaskIds(tx, input),
  };
}

/** What the one reader needs of a run's people at call time (stage 1c). */
export interface RunPeopleAtCall {
  /** The people of every task linked to the run, read now, the person who caused its wake and the people stored at classing. */
  userIds: string[];
  /** A linked task carries a live unproven write row. */
  unprovenTask: boolean;
  /** A run the classing took links over from (retried, helper parent, causing run) cannot be read now. */
  unreadableSourceRun: boolean;
}

/**
 * The people of a run at call time (PAR-16697 plan rev 4, "Target design" 3).
 * People = the live person rows of every task linked to the run (its links and
 * its wake's task), the person who caused its wake, and the people stored at
 * classing: the run's own class person and the class person and wake person of
 * each run it took links over from (retried run, helper parent, causing agent
 * run), so that runWorksFor is always a subset (PAR-20421). The causing runs of
 * other wakes that folded into this run count as causing runs (PAR-22389).
 * Company-scoped: a run of another company is null (no people). An agent wake
 * that names no causing run counts as an unreadable causing run.
 */
export async function runPeopleAtCall(
  tx: Pick<Db, "select" | "execute">,
  input: { companyId: string; runId: string },
): Promise<RunPeopleAtCall | null> {
  const [run] = await tx.select({
    id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
    wakeupRequestId: heartbeatRuns.wakeupRequestId, retryOfRunId: heartbeatRuns.retryOfRunId,
    contextSnapshot: heartbeatRuns.contextSnapshot,
    classKind: runIdentityContexts.pluginCallerKind, classUserId: runIdentityContexts.pluginCallerUserId,
  }).from(heartbeatRuns)
    .leftJoin(runIdentityContexts, and(
      eq(runIdentityContexts.id, heartbeatRuns.activeIdentityContextId),
      eq(runIdentityContexts.companyId, heartbeatRuns.companyId),
    ))
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
  if (!run) return null;
  const context = (run.contextSnapshot ?? null) as Record<string, unknown> | null;
  const cause = await wakeCauseOfRun(tx, { ...run, contextSnapshot: context });

  let unreadableSourceRun = cause.type === "agent" && !cause.runId;
  const sourcePeople: Array<string | null> = [];
  for (const sourceId of countedSourceRunIds(run, context, cause)) {
    const [source] = isUuidLike(sourceId)
      ? await tx.select({
          id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
          wakeupRequestId: heartbeatRuns.wakeupRequestId, contextSnapshot: heartbeatRuns.contextSnapshot,
          kind: runIdentityContexts.pluginCallerKind, userId: runIdentityContexts.pluginCallerUserId,
        })
          .from(heartbeatRuns)
          .leftJoin(runIdentityContexts, and(
            eq(runIdentityContexts.id, heartbeatRuns.activeIdentityContextId),
            eq(runIdentityContexts.companyId, heartbeatRuns.companyId),
          ))
          .where(and(eq(heartbeatRuns.id, sourceId), eq(heartbeatRuns.companyId, input.companyId)))
      : [];
    if (!source) {
      unreadableSourceRun = true;
      continue;
    }
    // PAR-20421: also the person who caused the source run's wake, as runWorksFor counts it.
    const sourceCause = await wakeCauseOfRun(tx, {
      ...source, contextSnapshot: (source.contextSnapshot ?? null) as Record<string, unknown> | null,
    });
    sourcePeople.push(source.kind === "person" ? source.userId : null, sourceCause.type === "user" ? sourceCause.userId : null);
  }

  const taskIds = await runAccessTaskIds(tx, input);
  const rows = taskIds.length === 0 ? [] : await tx.select({ userId: issueAccessPeople.userId, kind: issueAccessPeople.kind })
    .from(issueAccessPeople)
    .where(and(
      eq(issueAccessPeople.companyId, input.companyId),
      inArray(issueAccessPeople.issueId, taskIds),
      isNull(issueAccessPeople.removedAt),
    ));
  return {
    userIds: distinctIds([
      run.classKind === "person" ? run.classUserId : null,
      cause.type === "user" ? cause.userId : null,
      ...sourcePeople,
      ...rows.filter((row) => row.kind === "person").map((row) => row.userId),
    ]).sort(),
    unprovenTask: rows.some((row) => row.kind === "unproven_write"),
    unreadableSourceRun,
  };
}

/**
 * Who a run works for, and so the only people its writes may put on a task
 * (PAR-20405): its class person, the person who caused its wake, the live rows
 * of the task it was woken for (people and an unproven write), and the same of
 * each run its classing took links over from (retried run, helper parent,
 * causing agent run). Not the rows of the other tasks it is linked to: a run
 * that works for the owner and touches a task a member sits on must not carry
 * that member to every task it writes next. A run woken for the member's task
 * still carries him to a follow-up or unblock task it makes elsewhere.
 * Company-scoped: a run of another company works for nobody.
 */
export async function runWorksFor(
  tx: Pick<Db, "select" | "execute">,
  input: { companyId: string; runId: string },
): Promise<{ userIds: string[]; wakeTaskIds: string[] }> {
  const own = async (runId: string) => {
    const [row] = await tx.select({
      run: heartbeatRuns,
      classKind: runIdentityContexts.pluginCallerKind, classUserId: runIdentityContexts.pluginCallerUserId,
    }).from(heartbeatRuns)
      .leftJoin(runIdentityContexts, and(
        eq(runIdentityContexts.id, heartbeatRuns.activeIdentityContextId),
        eq(runIdentityContexts.companyId, heartbeatRuns.companyId),
      ))
      .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, input.companyId)));
    if (!row) return null;
    const { run } = row;
    const context = (run.contextSnapshot ?? null) as Record<string, unknown> | null;
    const cause = await wakeCauseOfRun(tx, { ...run, contextSnapshot: context });
    const wakeTask = await loadRunBoundIssue(tx as Db, run);
    return {
      userIds: [row.classKind === "person" ? row.classUserId : null, cause.type === "user" ? cause.userId : null],
      wakeTaskId: wakeTask?.id ?? null,
      sources: classingSourceRunIds(run, context, cause),
    };
  };
  const self = await own(input.runId);
  if (!self) return { userIds: [], wakeTaskIds: [] };
  const userIds = [...self.userIds];
  const wakeTaskIds = [self.wakeTaskId];
  for (const sourceId of self.sources) {
    if (!isUuidLike(sourceId)) continue;
    const source = await own(sourceId);
    if (!source) continue;
    userIds.push(...source.userIds);
    wakeTaskIds.push(source.wakeTaskId);
  }
  return { userIds: distinctIds(userIds), wakeTaskIds: distinctIds(wakeTaskIds) };
}

/**
 * `linkRunToTask` (plan rev 4, "Target design" 2): links the run to the task
 * and puts who the run works for on it (`from_run`, see `runWorksFor`), in
 * the caller's transaction. A run core cannot read in the task's company
 * proves nothing: the task gets an unproven write row instead.
 *
 * PAR-20405: the rows of the run's other linked tasks are not copied. They
 * still count while the run works (`runPeopleAtCall` reads them at call
 * time), but they do not spread: before, one write to a client task put that
 * client's restricted member on every task the run wrote afterwards.
 *
 * `passesOn` (PAR-22315): true for the run's own wake task, false for a task
 * it writes on. See `linkRunAtClassing`.
 */
export async function linkRunToTask(
  tx: LinkTx,
  input: { companyId: string; runId: string; issueId: string; passesOn: boolean },
): Promise<void> {
  const [run] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
  if (!run) {
    await addUnprovenWrite(tx, input);
    return;
  }
  await insertRunLinks(tx, [input]);
  const worksFor = await runWorksFor(tx, input);
  await addTaskPeople(tx, {
    companyId: input.companyId, issueId: input.issueId, source: "from_run", userIds: worksFor.userIds, fromIssueIds: worksFor.wakeTaskIds,
  });
}

/**
 * Writes links of one run. A mark is only ever raised: a link that is already
 * there turns from false to true, never back. Pass each task once, sorted by id.
 */
async function insertRunLinks(
  tx: LinkTx,
  links: Array<{ companyId: string; runId: string; issueId: string; passesOn: boolean }>,
): Promise<void> {
  const insert = tx.insert(runAccessTasks).values(links);
  if (links.every((link) => !link.passesOn)) {
    await insert.onConflictDoNothing();
    return;
  }
  await insert.onConflictDoUpdate({
    target: [runAccessTasks.runId, runAccessTasks.issueId],
    set: { passesOn: true },
    setWhere: sql`excluded.passes_on and not ${runAccessTasks.passesOn}`,
  });
}

/** The runs a run continues: the run it retries and the run that started it as a helper. */
function continuedRunIds(
  run: { id: string; retryOfRunId: string | null },
  context: Record<string, unknown> | null,
): string[] {
  return distinctIds([run.retryOfRunId, context?.retryOfRunId, context?.parentRunId]
    .map((id) => (typeof id === "string" ? id : null))).filter((id) => id !== run.id);
}

/**
 * The runs a run takes its links over from at classing: the runs it continues
 * and the agent run that caused its wake.
 */
function classingSourceRunIds(
  run: { id: string; retryOfRunId: string | null },
  context: Record<string, unknown> | null,
  cause: Awaited<ReturnType<typeof wakeCauseOfRun>>,
): string[] {
  return distinctIds([...continuedRunIds(run, context), cause.type === "agent" ? cause.runId : null])
    .filter((id) => id !== run.id);
}

/**
 * `classingSourceRunIds` plus the causing runs of the wakes that folded into
 * this run and are not its wake cause (PAR-22389). For classing and the reader
 * at call time only: they limit the run, but it does not work for their
 * people, so `runWorksFor` must not read them.
 */
function countedSourceRunIds(
  run: { id: string; retryOfRunId: string | null },
  context: Record<string, unknown> | null,
  cause: Awaited<ReturnType<typeof wakeCauseOfRun>>,
): string[] {
  return distinctIds([...classingSourceRunIds(run, context, cause), ...readOtherCausingRunIds(context)])
    .filter((id) => id !== run.id);
}

/**
 * F21, run classing: in the classing transaction the run takes over the links
 * of the run it continues or retries and of the agent run that caused its
 * wake (a helper run inherits), then links its wake's task.
 *
 * PAR-22315: a run it continues hands over every link with its mark; the
 * causing agent run hands over only the links that pass on, so a task that run
 * only wrote on does not limit the runs it wakes. The current wake task of
 * every source always passes on, also when that source was never classed.
 *
 * PAR-22389: the causing run of another wake that folded into this run hands
 * over its links as the causing agent run does.
 */
export async function linkRunAtClassing(
  tx: LinkTx,
  input: { companyId: string; runId: string },
): Promise<void> {
  const [run] = await tx.select().from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
  if (!run) return;
  const context = (run.contextSnapshot ?? null) as Record<string, unknown> | null;
  const cause = await wakeCauseOfRun(tx, { ...run, contextSnapshot: context });
  const sources = countedSourceRunIds(run, context, cause).filter((id) => isUuidLike(id));
  const continued = new Set(continuedRunIds(run, context));
  // One entry per task over all sources: an upsert cannot hit the same row twice.
  const inherited = new Map<string, boolean>();
  for (const sourceRunId of sources) {
    for (const link of await runLinksWithMarks(tx, { companyId: input.companyId, runId: sourceRunId })) {
      if (!link.passesOn && !continued.has(sourceRunId)) continue;
      inherited.set(link.issueId, link.passesOn || inherited.get(link.issueId) === true);
    }
  }
  // Insert in canonical issueId order so FK KEY SHARE locks are acquired deterministically.
  const links = [...inherited.keys()].sort().map((issueId) => ({
    companyId: input.companyId, runId: run.id, issueId, passesOn: inherited.get(issueId)!,
  }));
  if (links.length > 0) await insertRunLinks(tx, links);
  const bound = await loadRunBoundIssue(tx as Db, run);
  if (bound) await linkRunToTask(tx, { companyId: input.companyId, runId: run.id, issueId: bound.id, passesOn: true });
}

/** The live people of a task, for tests and the stage 1c reader. */
export async function listTaskPeople(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string },
): Promise<Array<{ userId: string | null; kind: string; source: string }>> {
  return db.select({ userId: issueAccessPeople.userId, kind: issueAccessPeople.kind, source: issueAccessPeople.source })
    .from(issueAccessPeople)
    .where(and(
      eq(issueAccessPeople.companyId, input.companyId),
      eq(issueAccessPeople.issueId, input.issueId),
      isNull(issueAccessPeople.removedAt),
    ));
}

const CLOSED_STATUSES = new Set(["done", "cancelled"]);

export interface TaskTakeOverResult {
  issueId: string;
  removedUserIds: string[];
  removedUnprovenWrites: number;
  /** The task's inherited identity contexts the take-over cleared (PAR-18224); null where it kept or had none. */
  clearedIdentityContexts: { continuation: string | null; origin: string | null };
}

/**
 * Owner take-over (PAR-16697 plan rev 4, "Target design" 5, stage 2). The only
 * remover of `issue_access_people`: on the task and its open subtasks (any
 * depth, reached through closed ones too), it marks every live row of a person
 * who is not an active owner of the company, and every live unproven write
 * row, as removed (`removed_at`, `removed_by_user_id`). Owner rows stay. Rows
 * are never deleted, so a take-over is undone by clearing `removed_at` on the
 * rows it stamped. A member who acts afterwards is added again by
 * `addTaskPeople` (the live unique index ignores removed rows).
 *
 * PAR-18224: the next wake of a task inherits its continuation identity
 * context (else its origin one), and classing that context would put its
 * person back on the task though he did nothing. So on the same tasks the
 * take-over also clears each of the two whose person (responsible or class
 * person) is not an active owner. An owner's context, and a context with no
 * person, stay. The cleared ids are returned for the activity entry, so an
 * undo can write them back.
 *
 * Lock order: the task rows first (ordered by id), then the people rows, as
 * run classing does (`lockIdentityTask`, then `linkRunAtClassing`).
 *
 * The caller checks that `removedByUserId` is a signed-in owner (D2) and runs
 * this in the transaction that writes the activity entries.
 */
export async function takeOverTaskPeople(
  tx: Pick<Db, "execute" | "select" | "update">,
  input: { companyId: string; issueId: string; removedByUserId: string },
): Promise<TaskTakeOverResult[]> {
  // Company-scoped tree walk; UNION (not UNION ALL) stops on a parent cycle.
  const treeRows = await tx.execute<{ id: string; status: string }>(sql`
    WITH RECURSIVE tree(id, status) AS (
      SELECT ${issues.id}, ${issues.status} FROM ${issues}
       WHERE ${issues.companyId} = ${input.companyId} AND ${issues.id} = ${input.issueId}
      UNION
      SELECT child.id, child.status FROM ${issues} child
        JOIN tree ON child.parent_id = tree.id
       WHERE child.company_id = ${input.companyId}
    )
    SELECT id, status FROM tree
  `);
  const issueIds = [...treeRows]
    .filter((row) => row.id === input.issueId || !CLOSED_STATUSES.has(row.status))
    .map((row) => row.id);
  if (!issueIds.includes(input.issueId)) return [];

  const tasks = await tx.select({
    id: issues.id,
    continuation: issues.continuationIdentityContextId,
    origin: issues.originIdentityContextId,
  }).from(issues)
    .where(and(eq(issues.companyId, input.companyId), inArray(issues.id, issueIds)))
    .orderBy(issues.id)
    .for("no key update");

  const owners = await tx.select({ userId: companyMemberships.principalId }).from(companyMemberships)
    .where(and(
      eq(companyMemberships.companyId, input.companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.status, "active"),
      eq(companyMemberships.membershipRole, "owner"),
    ));
  const ownerIds = owners.map((row) => row.userId);

  const removed = await tx.update(issueAccessPeople)
    .set({ removedAt: new Date(), removedByUserId: input.removedByUserId })
    .where(and(
      eq(issueAccessPeople.companyId, input.companyId),
      inArray(issueAccessPeople.issueId, issueIds),
      isNull(issueAccessPeople.removedAt),
      ownerIds.length > 0
        ? or(eq(issueAccessPeople.kind, "unproven_write"), notInArray(issueAccessPeople.userId, ownerIds))
        : undefined,
    ))
    .returning({ issueId: issueAccessPeople.issueId, userId: issueAccessPeople.userId, kind: issueAccessPeople.kind });

  const cleared = await clearInheritedIdentityContexts(tx, input.companyId, tasks, new Set(ownerIds));

  // Root first, then the subtasks in a stable order.
  const ordered = [input.issueId, ...issueIds.filter((id) => id !== input.issueId).sort()];
  return ordered.map((issueId) => {
    const rows = removed.filter((row) => row.issueId === issueId);
    return {
      issueId,
      removedUserIds: rows.filter((row) => row.kind === "person" && row.userId).map((row) => row.userId!).sort(),
      removedUnprovenWrites: rows.filter((row) => row.kind === "unproven_write").length,
      clearedIdentityContexts: cleared.get(issueId) ?? { continuation: null, origin: null },
    };
  });
}

/** PAR-18224: see `takeOverTaskPeople`. The caller holds the task rows. */
async function clearInheritedIdentityContexts(
  tx: Pick<Db, "select" | "update">,
  companyId: string,
  tasks: ReadonlyArray<{ id: string; continuation: string | null; origin: string | null }>,
  ownerIds: ReadonlySet<string>,
): Promise<Map<string, TaskTakeOverResult["clearedIdentityContexts"]>> {
  const contextIds = distinctIds(tasks.flatMap((task) => [task.continuation, task.origin]));
  const contexts = contextIds.length > 0
    ? await tx.select({
        id: runIdentityContexts.id,
        responsibleUserId: runIdentityContexts.responsibleUserId,
        classUserId: runIdentityContexts.pluginCallerUserId,
      }).from(runIdentityContexts)
        .where(and(eq(runIdentityContexts.companyId, companyId), inArray(runIdentityContexts.id, contextIds)))
    : [];
  const removedPerson = new Set(contexts
    .filter((context) => [context.responsibleUserId, context.classUserId].some((userId) => userId && !ownerIds.has(userId)))
    .map((context) => context.id));

  const cleared = new Map<string, TaskTakeOverResult["clearedIdentityContexts"]>();
  for (const task of tasks) {
    const continuation = task.continuation && removedPerson.has(task.continuation) ? task.continuation : null;
    const origin = task.origin && removedPerson.has(task.origin) ? task.origin : null;
    if (!continuation && !origin) continue;
    // The row is locked: writing back the kept value changes nothing.
    await tx.update(issues)
      .set({
        continuationIdentityContextId: continuation ? null : task.continuation,
        originIdentityContextId: origin ? null : task.origin,
      })
      .where(and(eq(issues.id, task.id), eq(issues.companyId, companyId)));
    cleared.set(task.id, { continuation, origin });
  }
  return cleared;
}

type IssuePeopleRow = {
  id: string;
  companyId: string;
  parentId: string | null;
  title: string;
  description: string | null;
  status: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};

/**
 * F2 (census section 3): an update puts its person on the task for a title or
 * description edit, an assignment, a reopen or a re-parent. A status, label or
 * priority change adds nobody (D3). A re-parent also adds the new parent's
 * list, whoever moved the task.
 */
export async function addTaskPeopleForIssueUpdate(
  tx: PeopleTx,
  before: IssuePeopleRow,
  after: IssuePeopleRow,
  actorUserId: string | null,
): Promise<void> {
  const reparented = Boolean(after.parentId) && after.parentId !== before.parentId;
  if (reparented) {
    await addTaskPeople(tx, { companyId: after.companyId, issueId: after.id, source: "from_parent", fromIssueIds: [after.parentId] });
  }
  if (!actorUserId) return;
  const personAction = reparented
    || after.title !== before.title
    || after.description !== before.description
    || (after.assigneeAgentId !== null && after.assigneeAgentId !== before.assigneeAgentId)
    || (after.assigneeUserId !== null && after.assigneeUserId !== before.assigneeUserId)
    || (CLOSED_STATUSES.has(before.status) && !CLOSED_STATUSES.has(after.status));
  if (personAction) await addTaskPersonForAction(tx, { companyId: after.companyId, issueId: after.id, userId: actorUserId });
}

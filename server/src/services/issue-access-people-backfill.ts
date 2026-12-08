import { and, asc, count, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import {
  activityLog,
  companies,
  companyMemberships,
  heartbeatRuns,
  issueAccessPeople,
  issueComments,
  issues,
  runIdentityContexts,
  type Db,
} from "@paperclipai/db";
import { LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH } from "./trust-preset-resolver.js";

/**
 * PAR-16697 plan rev 4, "Stages" 1: the one-off backfill of
 * `issue_access_people` for tasks from before stage 1a (PAR-17370).
 *
 * For every task of every status it finds the people from the creator, the
 * task's person (`issues.responsible_user_id`, core's old person source), the
 * comment authors, the users who assigned it, the creating run's person and
 * the old 12-level creator search, then copies each task's list down its tree
 * (no depth limit). Rows are `kind = 'person'`, `source = 'backfill'`.
 *
 * Insert-only and rerunnable: a pair that has any row, live or removed, is
 * skipped, so a second run adds nothing and a person an owner took off a task
 * (stage 2) is never put back. Only live rows are copied down. Unproven-write
 * rows are not copied: the backfill only names people. Each batch is one short
 * INSERT; no transaction spans the run. A dry run reads only.
 */

export const BACKFILL_FINDERS = [
  "creator",
  "responsible_user",
  "comment_author",
  "assigning_user",
  "creating_run",
  "old_creator_search",
  "copied_down",
] as const;
export type BackfillFinder = (typeof BACKFILL_FINDERS)[number];

export type IssueAccessPeopleBackfillReport = {
  dryRun: boolean;
  companies: number;
  tasks: number;
  /** Live person rows per `source`, before the run. */
  before: Record<string, number>;
  /** Live person rows per `source`, after the run (a dry run: as before). */
  after: Record<string, number>;
  /** New (task, person) pairs each finder found; one pair can be found by several. */
  found: Record<BackfillFinder, number>;
  /** New rows the run would add (dry run) or set out to add. */
  planned: number;
  inserted: number;
  /** New pairs whose person is not an active member of the task's company. */
  notActiveMember: { people: number; rows: number };
};

type TaskRow = {
  id: string;
  parentId: string | null;
  createdByUserId: string | null;
  responsibleUserId: string | null;
  originRunId: string | null;
};

const READ_PAGE = 5_000;
const ID_CHUNK = 1_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function chunks<T>(values: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size) out.push(values.slice(index, index + size));
  return out;
}

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as T[];
}

async function liveRowsBySource(db: Db, companyId: string | undefined): Promise<Record<string, number>> {
  const rows = await db.select({ source: issueAccessPeople.source, rows: count() })
    .from(issueAccessPeople)
    .where(and(
      companyId ? eq(issueAccessPeople.companyId, companyId) : undefined,
      eq(issueAccessPeople.kind, "person"),
      isNull(issueAccessPeople.removedAt),
    ))
    .groupBy(issueAccessPeople.source);
  return Object.fromEntries(rows.filter((row) => Number(row.rows) > 0).sort((a, b) => a.source.localeCompare(b.source))
    .map((row) => [row.source, Number(row.rows)]));
}

async function loadTasks(db: Db, companyId: string): Promise<TaskRow[]> {
  const tasks: TaskRow[] = [];
  let after: string | null = null;
  for (;;) {
    const page: TaskRow[] = await db.select({
      id: issues.id, parentId: issues.parentId, createdByUserId: issues.createdByUserId,
      responsibleUserId: issues.responsibleUserId, originRunId: issues.originRunId,
    }).from(issues)
      .where(and(eq(issues.companyId, companyId), after ? gt(issues.id, after) : undefined))
      .orderBy(asc(issues.id))
      .limit(READ_PAGE);
    tasks.push(...page);
    if (page.length < READ_PAGE) return tasks;
    after = page[page.length - 1]!.id;
  }
}

/** The people one company's tasks would get: new pairs only, with the finders that found each. */
async function planCompany(db: Db, companyId: string) {
  const tasks = await loadTasks(db, companyId);
  const byId = new Map(tasks.map((task) => [task.id, task]));

  // Existing rows: live person rows are the start of each list; any row (live or removed) blocks a pair.
  const existing = await db.select({ issueId: issueAccessPeople.issueId, userId: issueAccessPeople.userId,
    removedAt: issueAccessPeople.removedAt })
    .from(issueAccessPeople)
    .where(and(eq(issueAccessPeople.companyId, companyId), eq(issueAccessPeople.kind, "person")));
  const blocked = new Set<string>();
  const lists = new Map<string, Set<string>>();
  const listOf = (issueId: string) => {
    let list = lists.get(issueId);
    if (!list) lists.set(issueId, list = new Set());
    return list;
  };
  for (const row of existing) {
    if (!row.userId) continue;
    blocked.add(`${row.issueId}\u0000${row.userId}`);
    if (!row.removedAt) listOf(row.issueId).add(row.userId);
  }

  const planned = new Map<string, { issueId: string; userId: string; finders: Set<BackfillFinder> }>();
  /** Adds a new pair; false when the pair is blocked or the task is not this company's. */
  const propose = (issueId: string, userId: string | null | undefined, finder: BackfillFinder): boolean => {
    const user = nonEmpty(userId);
    if (!user || !byId.has(issueId)) return false;
    const key = `${issueId}\u0000${user}`;
    if (blocked.has(key)) return false;
    const entry = planned.get(key);
    if (entry) {
      entry.finders.add(finder);
      return false;
    }
    planned.set(key, { issueId, userId: user, finders: new Set([finder]) });
    listOf(issueId).add(user);
    return true;
  };

  for (const task of tasks) {
    propose(task.id, task.createdByUserId, "creator");
    propose(task.id, task.responsibleUserId, "responsible_user");
    // The old creator search: the nearest creator on the task and its first 11 ancestors.
    let cursor: TaskRow | undefined = task;
    const seen = new Set<string>();
    for (let depth = 0; cursor && depth < LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH && !seen.has(cursor.id); depth += 1) {
      seen.add(cursor.id);
      const creator = nonEmpty(cursor.createdByUserId);
      if (creator) {
        propose(task.id, creator, "old_creator_search");
        break;
      }
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
  }

  const commenters = await db.selectDistinct({ issueId: issueComments.issueId, userId: issueComments.authorUserId })
    .from(issueComments)
    .where(and(eq(issueComments.companyId, companyId), isNotNull(issueComments.authorUserId)));
  for (const row of commenters) propose(row.issueId, row.userId, "comment_author");

  // A user who set an assignee (an update naming one) or checked the task out to an agent. Unassigning adds nobody (D3).
  const assigners = rowsOf<{ issue_id: string; user_id: string }>(await db.execute(sql`
    SELECT DISTINCT ${activityLog.entityId} AS issue_id, ${activityLog.actorId} AS user_id
    FROM ${activityLog}
    WHERE ${activityLog.companyId} = ${companyId}
      AND ${activityLog.actorType} = 'user'
      AND ${activityLog.entityType} = 'issue'
      AND (
        ${activityLog.action} = 'issue.checked_out'
        OR (${activityLog.action} = 'issue.updated' AND (
          jsonb_typeof(${activityLog.details} -> 'assigneeAgentId') = 'string'
          OR jsonb_typeof(${activityLog.details} -> 'assigneeUserId') = 'string'
        ))
      )
  `));
  for (const row of assigners) propose(row.issue_id, row.user_id, "assigning_user");

  // The creating run's person: core's person of the run and its classed plugin caller.
  const tasksByRun = new Map<string, string[]>();
  for (const task of tasks) {
    const runId = nonEmpty(task.originRunId);
    if (!runId || !UUID.test(runId)) continue;
    tasksByRun.set(runId, [...(tasksByRun.get(runId) ?? []), task.id]);
  }
  for (const runIds of chunks([...tasksByRun.keys()], ID_CHUNK)) {
    const runs = await db.select({ runId: heartbeatRuns.id, userId: heartbeatRuns.responsibleUserId })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, runIds)));
    const classed = await db.selectDistinct({ runId: runIdentityContexts.runId, userId: runIdentityContexts.pluginCallerUserId })
      .from(runIdentityContexts)
      .where(and(
        eq(runIdentityContexts.companyId, companyId),
        inArray(runIdentityContexts.runId, runIds),
        eq(runIdentityContexts.pluginCallerKind, "person"),
      ));
    for (const row of [...runs, ...classed]) {
      for (const issueId of tasksByRun.get(row.runId) ?? []) propose(issueId, row.userId, "creating_run");
    }
  }

  // Copy each list down its tree, without a depth limit, until nothing changes (a cycle ends too).
  const children = new Map<string, string[]>();
  for (const task of tasks) {
    if (task.parentId && byId.has(task.parentId)) children.set(task.parentId, [...(children.get(task.parentId) ?? []), task.id]);
  }
  const queue = [...lists.keys()];
  while (queue.length > 0) {
    const parentId = queue.pop()!;
    const parentList = lists.get(parentId);
    if (!parentList || parentList.size === 0) continue;
    for (const childId of children.get(parentId) ?? []) {
      let changed = false;
      for (const userId of parentList) {
        if (listOf(childId).has(userId)) {
          planned.get(`${childId}\u0000${userId}`)?.finders.add("copied_down");
          continue;
        }
        if (propose(childId, userId, "copied_down")) changed = true;
      }
      if (changed) queue.push(childId);
    }
  }

  return { tasks: tasks.length, pairs: [...planned.values()] };
}

async function activeMemberIds(db: Db, companyId: string): Promise<Set<string>> {
  const rows = await db.select({ userId: companyMemberships.principalId }).from(companyMemberships)
    .where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.status, "active"),
    ));
  return new Set(rows.map((row) => row.userId));
}

/**
 * Inserts one batch. A pair that gained any row since the plan was read (a live
 * write, or an owner's removal) is skipped, and so is a task deleted meanwhile.
 */
async function insertBatch(db: Db, companyId: string, batch: Array<{ issueId: string; userId: string }>): Promise<number> {
  const issueIds = sql.join(batch.map((pair) => sql`${pair.issueId}`), sql`, `);
  const userIds = sql.join(batch.map((pair) => sql`${pair.userId}`), sql`, `);
  const inserted = rowsOf<{ id: string }>(await db.execute(sql`
    INSERT INTO issue_access_people (company_id, issue_id, user_id, kind, source)
    SELECT ${companyId}::uuid, pair.issue_id, pair.user_id, 'person', 'backfill'
    FROM unnest(ARRAY[${issueIds}]::uuid[], ARRAY[${userIds}]::text[]) AS pair(issue_id, user_id)
    WHERE EXISTS (SELECT 1 FROM issues WHERE issues.id = pair.issue_id AND issues.company_id = ${companyId}::uuid)
      AND NOT EXISTS (
        SELECT 1 FROM issue_access_people existing
        WHERE existing.issue_id = pair.issue_id AND existing.user_id = pair.user_id AND existing.kind = 'person'
      )
    ON CONFLICT DO NOTHING
    RETURNING id
  `));
  return inserted.length;
}

export async function backfillIssueAccessPeople(
  db: Db,
  options: { companyId?: string; dryRun?: boolean; batchSize?: number; log?: (line: string) => void } = {},
): Promise<IssueAccessPeopleBackfillReport> {
  const dryRun = options.dryRun === true;
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 500));
  const log = options.log ?? ((line: string) => console.log(line));
  const companyIds = options.companyId
    ? [options.companyId]
    : (await db.select({ id: companies.id }).from(companies).orderBy(asc(companies.id))).map((row) => row.id);

  const before = await liveRowsBySource(db, options.companyId);
  const found = Object.fromEntries(BACKFILL_FINDERS.map((finder) => [finder, 0])) as Record<BackfillFinder, number>;
  let tasks = 0;
  let planned = 0;
  let inserted = 0;
  const outsiders = new Set<string>();
  let outsiderRows = 0;

  log(`issue_access_people backfill${dryRun ? " (dry run: nothing is written)" : ""}: ${companyIds.length} compan${companyIds.length === 1 ? "y" : "ies"}`);
  log(`before (live person rows per source): ${JSON.stringify(before)}`);
  for (const companyId of companyIds) {
    const plan = await planCompany(db, companyId);
    const members = await activeMemberIds(db, companyId);
    tasks += plan.tasks;
    planned += plan.pairs.length;
    const companyFound = Object.fromEntries(BACKFILL_FINDERS.map((finder) => [finder, 0])) as Record<BackfillFinder, number>;
    for (const pair of plan.pairs) {
      for (const finder of pair.finders) {
        companyFound[finder] += 1;
        found[finder] += 1;
      }
      if (!members.has(pair.userId)) {
        outsiders.add(`${companyId}\u0000${pair.userId}`);
        outsiderRows += 1;
      }
    }
    let companyInserted = 0;
    if (!dryRun) {
      for (const batch of chunks(plan.pairs, batchSize)) companyInserted += await insertBatch(db, companyId, batch);
      inserted += companyInserted;
    }
    log(`- ${companyId}: ${plan.tasks} tasks, ${plan.pairs.length} new rows ${dryRun ? "would be added" : `planned, ${companyInserted} inserted`}; found per source ${JSON.stringify(companyFound)}`);
  }
  const after = dryRun ? before : await liveRowsBySource(db, options.companyId);
  const report: IssueAccessPeopleBackfillReport = {
    dryRun, companies: companyIds.length, tasks, before, after, found, planned, inserted,
    notActiveMember: { people: outsiders.size, rows: outsiderRows },
  };
  log(`found per source (new rows; one row can have several): ${JSON.stringify(found)}`);
  log(`people not active members of the task's company: ${outsiders.size} people, ${outsiderRows} rows`);
  log(`${dryRun ? "would add" : "inserted"} ${dryRun ? planned : inserted} rows (planned ${planned})`);
  log(`after (live person rows per source): ${JSON.stringify(after)}`);
  return report;
}

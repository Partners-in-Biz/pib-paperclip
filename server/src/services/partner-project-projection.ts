import { and, asc, desc, eq, ilike, inArray, lt, or, sql } from "drizzle-orm";
import { authUsers, companies, issueComments, issueExternalShares, issues, projects, type Db } from "@paperclipai/db";
import type {
  SharedProjectComment,
  SharedProjectDetail,
  SharedProjectTask,
  SharedProjectTaskPage,
} from "@paperclipai/shared";
import { listOwnPartnerComments, type OwnPartnerCommentRow } from "./partner-input.js";
import { partnerCommentCondition, partnerTaskCondition, partnerTaskJoin, type PartnerShareGrant } from "./partner-project-access.js";

/**
 * What a partner reads of a shared project (M4 stage 3, PAR-16431; plan
 * PAR-16416 5.4). Every query applies the predicate of
 * `partner-project-access.ts` and selects named columns only; every response is
 * built field by field here, never by spreading a row. Title and description of
 * a task come from its shared copy, never from the task row. No assignee,
 * agent, parent, label, goal, workspace, run, cost, document or attachment
 * field, and no person's id or email.
 */

export const SHARED_PROJECT_TASK_PAGE_SIZE = 50;
const COMMENT_LIMIT = 500;

/** The columns a partner task read selects; nothing else of the task or its mark. */
const taskColumns = {
  id: issues.id,
  identifier: issues.identifier,
  status: issues.status,
  priority: issues.priority,
  createdAt: issues.createdAt,
  // The shared copy's time, not the task row's: `issues.updated_at` moves on every internal edit (description,
  // assignee, labels) and would tell the partner that unshared work happened (plan section 6, "Text edited after
  // the mark": the response stays byte-identical). Status, priority and completedAt are live.
  updatedAt: issueExternalShares.updatedAt,
  completedAt: issues.completedAt,
  sharedTitle: issueExternalShares.sharedTitle,
  sharedDescription: issueExternalShares.sharedDescription,
  proposedByCompanyId: issueExternalShares.proposedByCompanyId,
};

type TaskRow = {
  id: string; identifier: string | null; status: string; priority: string; createdAt: Date; updatedAt: Date;
  completedAt: Date | null; sharedTitle: string; sharedDescription: string | null; proposedByCompanyId: string | null;
};

/** Keyset order at millisecond precision, the precision of the cursor's `Date`. */
const createdMs = sql<Date>`date_trunc('milliseconds', ${issues.createdAt})`;

export function projectSharedTask(row: TaskRow, callerCompanyId: string): SharedProjectTask {
  return {
    id: row.id,
    identifier: row.identifier ?? null,
    title: row.sharedTitle,
    description: row.sharedDescription ?? null,
    status: row.status,
    priority: row.priority,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    // `partner` only for the caller's own proposal; another partner's proposal shows as the host's.
    author: { kind: row.proposedByCompanyId && row.proposedByCompanyId === callerCompanyId ? "partner" : "host" },
  };
}

export function projectSharedComment(
  row: { id: string; body: string; createdAt: Date; authorAgentId: string | null; authorType: string | null; authorName: string | null },
  hostCompanyName: string,
): SharedProjectComment {
  // A host agent's comment shows as "<Host company> agent": no id, no name.
  const displayName = row.authorAgentId || row.authorType === "agent"
    ? `${hostCompanyName} agent`
    : row.authorName ?? hostCompanyName;
  return { id: row.id, body: row.body, createdAt: row.createdAt.toISOString(), author: { kind: "host", displayName } };
}

async function hostCompanyName(db: Db, grant: PartnerShareGrant) {
  const [row] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, grant.hostCompanyId));
  return row?.name ?? "";
}

/** `GET .../shared-projects/:shareId`. Null when the project is gone. */
export async function sharedProjectDetail(db: Db, grant: PartnerShareGrant): Promise<SharedProjectDetail | null> {
  const [row] = await db
    .select({ name: projects.name, description: projects.description, status: projects.status, hostName: companies.name })
    .from(projects)
    .innerJoin(companies, eq(companies.id, projects.companyId))
    .where(and(eq(projects.id, grant.projectId), eq(projects.companyId, grant.hostCompanyId)));
  if (!row) return null;
  return {
    shareId: grant.share.id,
    name: row.name,
    description: row.description ?? null,
    status: row.status,
    sharedFromCompanyName: row.hostName,
    partnerRole: grant.role,
  };
}

export interface SharedProjectTaskQuery {
  statuses?: string[];
  search?: string;
  cursor?: { createdAt: Date; id: string };
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Newest first, `SHARED_PROJECT_TASK_PAGE_SIZE` per page; search is on the shared title. */
export async function listSharedProjectTasks(db: Db, grant: PartnerShareGrant, query: SharedProjectTaskQuery = {}): Promise<SharedProjectTaskPage> {
  const conditions = [partnerTaskCondition(grant)];
  if (query.statuses?.length) conditions.push(inArray(issues.status, query.statuses));
  if (query.search) conditions.push(ilike(issueExternalShares.sharedTitle, `%${escapeLike(query.search)}%`));
  if (query.cursor) {
    conditions.push(or(
      sql`${createdMs} < ${query.cursor.createdAt.toISOString()}::timestamptz`,
      and(sql`${createdMs} = ${query.cursor.createdAt.toISOString()}::timestamptz`, lt(issues.id, query.cursor.id)),
    )!);
  }
  const rows = await db
    .select(taskColumns)
    .from(issueExternalShares)
    .innerJoin(issues, partnerTaskJoin())
    .where(and(...conditions))
    .orderBy(desc(createdMs), desc(issues.id))
    .limit(SHARED_PROJECT_TASK_PAGE_SIZE + 1);
  const page = rows.slice(0, SHARED_PROJECT_TASK_PAGE_SIZE);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => projectSharedTask(row, grant.partnerCompanyId)),
    nextCursor: rows.length > SHARED_PROJECT_TASK_PAGE_SIZE && last ? encodeTaskCursor(last.createdAt, last.id) : null,
  };
}

/** One shared task, or null when the predicate does not pass (the route answers the one 404). */
export async function getSharedProjectTask(db: Db, grant: PartnerShareGrant, issueId: string): Promise<SharedProjectTask | null> {
  const [row] = await db
    .select(taskColumns)
    .from(issueExternalShares)
    .innerJoin(issues, partnerTaskJoin())
    .where(and(partnerTaskCondition(grant), eq(issueExternalShares.issueId, issueId), eq(issues.id, issueId)))
    .limit(1);
  return row ? projectSharedTask(row, grant.partnerCompanyId) : null;
}

/** The caller company's own partner comment (B4b): its own people by display name, never an id. */
export function projectOwnPartnerComment(row: OwnPartnerCommentRow): SharedProjectComment {
  return {
    id: row.id,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    author: { kind: "partner", displayName: row.authorName?.trim() || "Partner member" },
  };
}

/**
 * The host's shared comments of one shared task merged by time with the caller company's own partner comments
 * (plan 5.4), oldest first; null when the task is not readable. Another partner's comments are never included.
 */
export async function listSharedProjectTaskComments(db: Db, grant: PartnerShareGrant, issueId: string): Promise<SharedProjectComment[] | null> {
  if (!(await getSharedProjectTask(db, grant, issueId))) return null;
  const rows = await db
    .select({
      id: issueComments.id,
      body: issueComments.body,
      createdAt: issueComments.createdAt,
      authorAgentId: issueComments.authorAgentId,
      authorType: issueComments.authorType,
      authorName: authUsers.name,
    })
    .from(issueComments)
    .innerJoin(issues, and(eq(issues.id, issueComments.issueId), eq(issues.companyId, issueComments.companyId)))
    .innerJoin(issueExternalShares, partnerTaskJoin())
    .leftJoin(authUsers, eq(authUsers.id, issueComments.authorUserId))
    .where(and(partnerCommentCondition(grant), eq(issueComments.issueId, issueId)))
    .orderBy(asc(issueComments.createdAt), asc(issueComments.id))
    .limit(COMMENT_LIMIT);
  const hostName = await hostCompanyName(db, grant);
  const own = await listOwnPartnerComments(db, grant, issueId, COMMENT_LIMIT);
  const merged: Array<{ at: number; id: string; comment: SharedProjectComment }> = [
    ...rows.map((row) => ({ at: row.createdAt.getTime(), id: row.id, comment: projectSharedComment(row, hostName) })),
    ...own.map((row) => ({ at: row.createdAt.getTime(), id: row.id, comment: projectOwnPartnerComment(row) })),
  ];
  merged.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return merged.map((entry) => entry.comment);
}

export function encodeTaskCursor(createdAt: Date, id: string) {
  return Buffer.from(JSON.stringify([createdAt.toISOString(), id])).toString("base64url");
}

/** The cursor, or undefined when it is not one this module wrote. */
export function decodeTaskCursor(value: string): { createdAt: Date; id: string } | undefined {
  try {
    const [at, id] = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown[];
    const createdAt = new Date(String(at));
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id) || Number.isNaN(createdAt.getTime())) return undefined;
    return { createdAt, id };
  } catch {
    return undefined;
  }
}

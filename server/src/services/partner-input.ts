import { and, asc, count, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import {
  agents,
  authUsers,
  companies,
  issueExternalShares,
  issuePartnerComments,
  projectPartnerShares,
  projectPartnerTaskRequests,
  type Db,
} from "@paperclipai/db";
import {
  PARTNER_SHARED_PROJECT_LIMITS,
  type AcceptProjectPartnerTaskRequest,
  type CreateProjectPartnerTaskRequest,
  type IssuePartnerComment,
  type IssuePriority,
  type ProjectPartnerTaskRequestStatus,
  type ProjectPartnerTaskRequestView,
  type SharedProjectTaskRequest,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { issueService } from "./issues.js";
import { activePartnerLink } from "./partner-links.js";
import { hostProject, projectShareable } from "./project-partner-shares.js";

/**
 * Partner-written input (M4 stage 4, PAR-16432; plan PAR-16416 5.9): comments
 * in `issue_partner_comments` and task proposals in
 * `project_partner_task_requests`. These two tables are read here and nowhere
 * else (a structural test holds that). No agent path, wake, mention grant,
 * export, plugin read or chat mirror reads them, so partner text never becomes
 * a host agent's instruction. A host person reads it through the routes in
 * `routes/partner-input.ts` and decides what to pass on. The partner's people,
 * and from stage 5 its agents (`author_agent_id`, PAR-16434), write it and read
 * back their own company's rows only, through
 * `routes/partner-shared-project-writes.ts` and the merged comments read (B4b).
 */

type DbTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// --- Plain text (plan 5.9). B4b runs this on every partner write and answers 422. ---

/** C0 and C1 controls other than tab and newline, and the line and paragraph separators. */
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/u;
/** Zero-width spaces and joiners, word joiner and invisible operators, byte-order mark. */
const ZERO_WIDTH = /[\u200B-\u200D\u2060-\u2065\uFEFF]/u;
/** Bidirectional marks, embeddings, overrides and isolates. */
const BIDI = /[\u200E\u200F\u202A-\u202E\u2066-\u2069\u061C]/u;

export type PartnerPlainTextProblem = { kind: "control" | "zero_width" | "bidi"; message: string };

/** Why `value` is not plain text, or null. Same character set as the shared schema's `partnerTextProblem`. */
export function partnerPlainTextProblem(value: string): PartnerPlainTextProblem | null {
  if (CONTROL.test(value)) return { kind: "control", message: "Text may not contain control characters other than newline and tab" };
  if (ZERO_WIDTH.test(value)) return { kind: "zero_width", message: "Text may not contain zero-width characters" };
  if (BIDI.test(value)) return { kind: "bidi", message: "Text may not contain bidirectional formatting characters" };
  return null;
}

/** Throws 422 when any string field of `fields` is not plain text. */
export function assertPartnerPlainText(fields: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(fields)) {
    if (typeof value !== "string") continue;
    const problem = partnerPlainTextProblem(value);
    if (problem) throw unprocessable(problem.message, { field, kind: problem.kind });
  }
}

// --- Partner comments, host side. ---

/** How the host sees a partner author: a person by display name, a partner agent (stage 5) by company only. */
function hostViewAuthorName(authorAgentId: string | null, authorName: string | null, partnerCompanyName: string | null): string {
  if (authorAgentId) return `${partnerCompanyName?.trim() || "Partner"} agent`;
  return authorName?.trim() || "Partner member";
}

/** The task's partner comments, oldest first, not removed. `companyId` is the host. */
export async function listIssuePartnerComments(db: Db, companyId: string, issueId: string): Promise<IssuePartnerComment[]> {
  const rows = await db
    .select({
      comment: issuePartnerComments,
      partnerCompanyId: projectPartnerShares.partnerCompanyId,
      partnerCompanyName: companies.name,
      authorName: authUsers.name,
    })
    .from(issuePartnerComments)
    .innerJoin(projectPartnerShares, and(
      eq(projectPartnerShares.id, issuePartnerComments.shareId),
      eq(projectPartnerShares.companyId, issuePartnerComments.companyId),
    ))
    .leftJoin(companies, eq(companies.id, projectPartnerShares.partnerCompanyId))
    .leftJoin(authUsers, eq(authUsers.id, issuePartnerComments.authorUserId))
    .where(and(
      eq(issuePartnerComments.companyId, companyId),
      eq(issuePartnerComments.issueId, issueId),
      isNull(issuePartnerComments.deletedAt),
    ))
    .orderBy(asc(issuePartnerComments.createdAt), asc(issuePartnerComments.id));
  return rows.map((row) => ({
    id: row.comment.id,
    issueId: row.comment.issueId,
    body: row.comment.body,
    createdAt: row.comment.createdAt.toISOString(),
    partnerCompanyId: row.partnerCompanyId,
    partnerCompanyName: row.partnerCompanyName ?? null,
    // Display name only: no email, no user id. A partner agent shows as "<Partner company> agent", no id or name.
    authorDisplayName: hostViewAuthorName(row.comment.authorAgentId, row.authorName, row.partnerCompanyName),
  }));
}

/** Soft delete for moderation. Null when the comment is not on this task or already removed. */
export async function removeIssuePartnerComment(
  db: Db,
  input: { companyId: string; issueId: string; commentId: string; userId: string },
): Promise<{ id: string } | null> {
  const [row] = await db
    .update(issuePartnerComments)
    .set({ deletedAt: new Date(), deletedByUserId: input.userId })
    .where(and(
      eq(issuePartnerComments.id, input.commentId),
      eq(issuePartnerComments.companyId, input.companyId),
      eq(issuePartnerComments.issueId, input.issueId),
      isNull(issuePartnerComments.deletedAt),
    ))
    .returning({ id: issuePartnerComments.id, shareId: issuePartnerComments.shareId });
  if (!row) return null;
  await logActivity(db, {
    companyId: input.companyId, actorType: "user", actorId: input.userId,
    action: "issue.partner_comment_removed", entityType: "issue", entityId: input.issueId, issueId: input.issueId,
    // Ids only: never the partner's text.
    details: { partnerCommentId: row.id, shareId: row.shareId },
  });
  return { id: row.id };
}

// --- Task proposals, host side. ---

function requestView(row: {
  request: typeof projectPartnerTaskRequests.$inferSelect;
  projectId: string;
  partnerCompanyId: string;
  partnerCompanyName: string | null;
  authorName: string | null;
}): ProjectPartnerTaskRequestView {
  return {
    id: row.request.id,
    projectId: row.projectId,
    shareId: row.request.shareId,
    partnerCompanyId: row.partnerCompanyId,
    partnerCompanyName: row.partnerCompanyName ?? null,
    authorDisplayName: hostViewAuthorName(row.request.authorAgentId, row.authorName, row.partnerCompanyName),
    title: row.request.title,
    description: row.request.description ?? null,
    priority: row.request.priority,
    status: row.request.status,
    createdAt: row.request.createdAt.toISOString(),
    decidedAt: row.request.decidedAt?.toISOString() ?? null,
    acceptedIssueId: row.request.acceptedIssueId ?? null,
  };
}

/** Proposals on shares of `projectId`; callers add the `where`, which must name `companyId`. */
function requestQuery(db: Db | DbTx, companyId: string, projectId: string) {
  return db
    .select({
      request: projectPartnerTaskRequests,
      projectId: projectPartnerShares.projectId,
      partnerCompanyId: projectPartnerShares.partnerCompanyId,
      partnerCompanyName: companies.name,
      authorName: authUsers.name,
    })
    .from(projectPartnerTaskRequests)
    .innerJoin(projectPartnerShares, and(
      eq(projectPartnerShares.id, projectPartnerTaskRequests.shareId),
      eq(projectPartnerShares.companyId, projectPartnerTaskRequests.companyId),
      eq(projectPartnerShares.companyId, companyId),
      eq(projectPartnerShares.projectId, projectId),
    ))
    .leftJoin(companies, eq(companies.id, projectPartnerShares.partnerCompanyId))
    .leftJoin(authUsers, eq(authUsers.id, projectPartnerTaskRequests.authorUserId))
    .$dynamic();
}

/** The project's proposals from every partner, newest first; `status` filters. */
export async function listProjectPartnerTaskRequests(
  db: Db,
  input: { companyId: string; projectId: string; statuses?: ProjectPartnerTaskRequestStatus[] },
): Promise<ProjectPartnerTaskRequestView[]> {
  const rows = await requestQuery(db, input.companyId, input.projectId)
    .where(and(
      eq(projectPartnerTaskRequests.companyId, input.companyId),
      input.statuses?.length ? inArray(projectPartnerTaskRequests.status, input.statuses) : undefined,
    ))
    .orderBy(desc(projectPartnerTaskRequests.createdAt), desc(projectPartnerTaskRequests.id));
  return rows.map(requestView);
}

async function requestInProject(db: Db | DbTx, input: { companyId: string; projectId: string; requestId: string }) {
  const [row] = await requestQuery(db, input.companyId, input.projectId)
    .where(and(eq(projectPartnerTaskRequests.companyId, input.companyId), eq(projectPartnerTaskRequests.id, input.requestId)));
  return row ?? null;
}

/** A refusal of accept or decline: `not_found` (404) or `conflict` (409, nothing written). */
export type PartnerTaskDecision<T> = { ok: true; value: T } | { ok: false; reason: "not_found" | "conflict"; message: string };

class AcceptRefused extends Error {
  constructor(readonly refusal: Extract<PartnerTaskDecision<never>, { ok: false }>) {
    super(refusal.message);
  }
}
const conflictRefusal = (message: string) => new AcceptRefused({ ok: false, reason: "conflict", message });

/** Decline a pending proposal: one conditional update, row count checked. */
export async function declineProjectPartnerTaskRequest(
  db: Db,
  input: { companyId: string; projectId: string; requestId: string; userId: string },
): Promise<PartnerTaskDecision<ProjectPartnerTaskRequestView>> {
  const found = await requestInProject(db, input);
  if (!found) return { ok: false, reason: "not_found", message: "Task proposal not found" };
  const now = new Date();
  const [updated] = await db
    .update(projectPartnerTaskRequests)
    .set({ status: "declined", decidedByUserId: input.userId, decidedAt: now, updatedAt: now })
    .where(and(
      eq(projectPartnerTaskRequests.id, found.request.id),
      eq(projectPartnerTaskRequests.companyId, input.companyId),
      eq(projectPartnerTaskRequests.status, "pending"),
    ))
    .returning();
  if (!updated) return { ok: false, reason: "conflict", message: "This task proposal was already decided" };
  await logActivity(db, {
    companyId: input.companyId, actorType: "user", actorId: input.userId,
    action: "project.partner_task_request_declined", entityType: "project", entityId: input.projectId,
    details: { requestId: updated.id, shareId: updated.shareId, partnerCompanyId: found.partnerCompanyId },
  });
  return { ok: true, value: requestView({ ...found, request: updated }) };
}

/**
 * Accept a pending proposal (plan 5.9), in one transaction: the conditional
 * `UPDATE ... WHERE status = 'pending'` (row count checked), the re-check of
 * what the partner resolver checks (share active, link active and the one the
 * share was made on, project in the host company, open, not archived), the task
 * through the ordinary `create` service as the accepting person (unassigned,
 * `shared`), its `issue_external_shares` row with the accepted text and the
 * proposing company, and one activity entry with ids only. Any refusal rolls
 * all of it back.
 *
 * It calls no route-layer code, so it queues no wake, runs no mention handling,
 * mirrors nothing to chat or Slack and notifies nobody.
 */
export async function acceptProjectPartnerTaskRequest(
  db: Db,
  input: { companyId: string; projectId: string; requestId: string; userId: string; edits?: AcceptProjectPartnerTaskRequest },
): Promise<PartnerTaskDecision<{ request: ProjectPartnerTaskRequestView; issueId: string; identifier: string | null }>> {
  const publications: ActivityPublication[] = [];
  try {
    const result = await db.transaction(async (tx) => {
      const found = await requestInProject(tx, input);
      if (!found) throw new AcceptRefused({ ok: false, reason: "not_found", message: "Task proposal not found" });
      const now = new Date();
      const [claimed] = await tx
        .update(projectPartnerTaskRequests)
        .set({ status: "accepted", decidedByUserId: input.userId, decidedAt: now, updatedAt: now })
        .where(and(
          eq(projectPartnerTaskRequests.id, found.request.id),
          eq(projectPartnerTaskRequests.companyId, input.companyId),
          eq(projectPartnerTaskRequests.status, "pending"),
        ))
        .returning();
      if (!claimed) throw conflictRefusal("This task proposal was already decided");

      // The share row is locked so a concurrent revoke orders before or after this accept, never inside it.
      const [share] = await tx.select().from(projectPartnerShares)
        .where(and(eq(projectPartnerShares.id, claimed.shareId), eq(projectPartnerShares.companyId, input.companyId)))
        .for("update");
      if (!share || share.status !== "active" || share.projectId !== input.projectId) {
        throw conflictRefusal("The project is no longer shared with this partner");
      }
      const link = await activePartnerLink(tx, input.companyId, share.partnerCompanyId);
      if (!link || link.linkId !== share.partnerLinkId) throw conflictRefusal("The partner link is no longer active");
      if (!projectShareable(await hostProject(tx as unknown as Db, input.companyId, input.projectId))) {
        throw conflictRefusal("The project can no longer be shared");
      }

      const title = input.edits?.title ?? claimed.title;
      const description = input.edits?.description !== undefined ? input.edits.description : claimed.description;
      const priority = (input.edits?.priority ?? claimed.priority) as IssuePriority;
      const issue = await issueService(db).create(input.companyId, {
        title,
        description: description ?? null,
        priority,
        projectId: input.projectId,
        externalVisibility: "shared",
        createdByUserId: input.userId,
        actorResponsibleUserId: input.userId,
        assigneeAgentId: null,
        assigneeUserId: null,
      }, tx);
      // `create` stores `internal` where the project or a parent turned private; then nothing is shared.
      if (issue.externalVisibility !== "shared" || issue.projectId !== input.projectId) {
        throw conflictRefusal("The project can no longer be shared");
      }
      await tx.insert(issueExternalShares).values({
        issueId: issue.id,
        companyId: input.companyId,
        projectId: input.projectId,
        sharedTitle: issue.title,
        sharedDescription: issue.description ?? null,
        sharedByUserId: input.userId,
        sharedAt: now,
        updatedAt: now,
        proposedByCompanyId: share.partnerCompanyId,
      });
      const [accepted] = await tx.update(projectPartnerTaskRequests).set({ acceptedIssueId: issue.id })
        .where(eq(projectPartnerTaskRequests.id, claimed.id)).returning();
      await logActivity(tx as unknown as Db, {
        companyId: input.companyId, actorType: "user", actorId: input.userId,
        action: "project.partner_task_request_accepted", entityType: "issue", entityId: issue.id, issueId: issue.id,
        // Ids only: never the proposed or accepted text.
        details: { requestId: claimed.id, shareId: share.id, projectId: input.projectId, partnerCompanyId: share.partnerCompanyId,
          edited: Boolean(input.edits && Object.keys(input.edits).length > 0) },
      }, publications);
      return { request: requestView({ ...found, request: accepted! }), issueId: issue.id, identifier: issue.identifier ?? null };
    });
    for (const publication of publications) publishActivity(publication);
    return { ok: true, value: result };
  } catch (err) {
    if (err instanceof AcceptRefused) return err.refusal;
    throw err;
  }
}

// --- Partner side (M4 B4b, PAR-16433; plan 5.4, 5.9). ---
//
// Every query is scoped by the share id and the host company: each partner of a project has its own share, so
// a second partner of the same project never reads or counts these rows. A partner write inserts one row and
// nothing else: no `issue_comments` row, no wake, no mention handling, no activity entry, no live event, no
// chat or Slack mirror. Callers resolve the grant (`resolvePartnerShare`) and the task predicate first.

/** What the partner side needs of a grant from `resolvePartnerShare`. */
export interface PartnerInputGrant {
  hostCompanyId: string;
  partnerCompanyId: string;
  share: { id: string };
  /** The person, or the person a partner agent acts for; null for an agent run with no person. */
  userId: string | null;
  /** Set when a partner agent writes (stage 5, PAR-16434): stored in `author_agent_id`. */
  agentId: string | null;
}

/** A refusal of a partner write: `refused` answers the one 404 of plan 5.2, the other two answer 429. */
export type PartnerWriteResult<T> = { ok: true; value: T } | { ok: false; reason: "refused" | "rate_limited" | "pending_cap" };

class PartnerWriteRefused extends Error {
  constructor(readonly reason: "refused" | "rate_limited" | "pending_cap") {
    super(reason);
  }
}

/** One of the caller company's own comments on a task, for the merged comments read. */
export interface OwnPartnerCommentRow {
  id: string;
  body: string;
  createdAt: Date;
  authorName: string | null;
}

/**
 * The author's name as the caller company sees its own rows: its own agent by name (stage 5), else the person.
 * Joined to the caller's own agents only, so a dangling or foreign id shows no name.
 */
type AuthorAgentColumn = typeof issuePartnerComments.authorAgentId | typeof projectPartnerTaskRequests.authorAgentId;

function ownAuthorName(authorAgentId: AuthorAgentColumn) {
  return sql<string | null>`case when ${authorAgentId} is not null
    then coalesce(${agents.name}, 'Partner agent') else ${authUsers.name} end`;
}

const ownAgentJoin = (grant: PartnerInputGrant, authorAgentId: AuthorAgentColumn) =>
  and(eq(agents.id, authorAgentId), eq(agents.companyId, grant.partnerCompanyId));

const ownCommentColumns = {
  id: issuePartnerComments.id,
  body: issuePartnerComments.body,
  createdAt: issuePartnerComments.createdAt,
  authorName: ownAuthorName(issuePartnerComments.authorAgentId),
};

/** The caller company's own partner comments on one task, oldest first, not removed. */
export async function listOwnPartnerComments(db: Db, grant: PartnerInputGrant, issueId: string, limit = 500): Promise<OwnPartnerCommentRow[]> {
  return db
    .select(ownCommentColumns)
    .from(issuePartnerComments)
    .leftJoin(authUsers, eq(authUsers.id, issuePartnerComments.authorUserId))
    .leftJoin(agents, ownAgentJoin(grant, issuePartnerComments.authorAgentId))
    .where(and(
      eq(issuePartnerComments.companyId, grant.hostCompanyId),
      eq(issuePartnerComments.shareId, grant.share.id),
      eq(issuePartnerComments.issueId, issueId),
      isNull(issuePartnerComments.deletedAt),
    ))
    .orderBy(asc(issuePartnerComments.createdAt), asc(issuePartnerComments.id))
    .limit(limit);
}

/**
 * Runs `write` in a transaction that holds the share row, so writes of one share run one at a time and the
 * limits below are exact; a share revoked or moved since the resolver read it refuses. The hourly limit counts
 * comments and proposals together, removed comments included.
 */
async function withShareWriteLock<T>(db: Db, grant: PartnerInputGrant, write: (tx: DbTx) => Promise<T>): Promise<PartnerWriteResult<T>> {
  const limits = PARTNER_SHARED_PROJECT_LIMITS;
  try {
    const value = await db.transaction(async (tx) => {
      const [share] = await tx.select({ id: projectPartnerShares.id }).from(projectPartnerShares)
        .where(and(
          eq(projectPartnerShares.id, grant.share.id),
          eq(projectPartnerShares.companyId, grant.hostCompanyId),
          eq(projectPartnerShares.partnerCompanyId, grant.partnerCompanyId),
          eq(projectPartnerShares.status, "active"),
        ))
        .for("update");
      if (!share) throw new PartnerWriteRefused("refused");
      const since = new Date(Date.now() - 60 * 60 * 1000);
      const [comments] = await tx.select({ n: count() }).from(issuePartnerComments).where(and(
        eq(issuePartnerComments.companyId, grant.hostCompanyId),
        eq(issuePartnerComments.shareId, grant.share.id),
        gte(issuePartnerComments.createdAt, since),
      ));
      const [requests] = await tx.select({ n: count() }).from(projectPartnerTaskRequests).where(and(
        eq(projectPartnerTaskRequests.companyId, grant.hostCompanyId),
        eq(projectPartnerTaskRequests.shareId, grant.share.id),
        gte(projectPartnerTaskRequests.createdAt, since),
      ));
      if ((comments?.n ?? 0) + (requests?.n ?? 0) >= limits.writesPerSharePerHour) throw new PartnerWriteRefused("rate_limited");
      return write(tx);
    });
    return { ok: true, value };
  } catch (err) {
    if (err instanceof PartnerWriteRefused) return { ok: false, reason: err.reason };
    throw err;
  }
}

/** A partner comment on a shared task the caller already passed the task predicate for. */
export async function createOwnPartnerComment(
  db: Db,
  grant: PartnerInputGrant,
  input: { issueId: string; body: string },
): Promise<PartnerWriteResult<OwnPartnerCommentRow>> {
  return withShareWriteLock(db, grant, async (tx) => {
    const [row] = await tx.insert(issuePartnerComments).values({
      companyId: grant.hostCompanyId,
      issueId: input.issueId,
      shareId: grant.share.id,
      authorUserId: grant.userId,
      authorAgentId: grant.agentId,
      body: input.body,
    }).returning({ id: issuePartnerComments.id });
    const [created] = await tx.select(ownCommentColumns).from(issuePartnerComments)
      .leftJoin(authUsers, eq(authUsers.id, issuePartnerComments.authorUserId))
      .leftJoin(agents, ownAgentJoin(grant, issuePartnerComments.authorAgentId))
      .where(eq(issuePartnerComments.id, row!.id));
    return created!;
  });
}

const ownRequestColumns = {
  id: projectPartnerTaskRequests.id,
  title: projectPartnerTaskRequests.title,
  description: projectPartnerTaskRequests.description,
  priority: projectPartnerTaskRequests.priority,
  status: projectPartnerTaskRequests.status,
  createdAt: projectPartnerTaskRequests.createdAt,
  decidedAt: projectPartnerTaskRequests.decidedAt,
  acceptedIssueId: projectPartnerTaskRequests.acceptedIssueId,
  authorName: ownAuthorName(projectPartnerTaskRequests.authorAgentId),
};

/** Built field by field: no host person's id, no share or company id. */
function ownRequestView(row: {
  id: string; title: string; description: string | null; priority: string; status: string; createdAt: Date;
  decidedAt: Date | null; acceptedIssueId: string | null; authorName: string | null;
}): SharedProjectTaskRequest {
  return {
    id: row.id,
    title: row.title,
    description: row.description ?? null,
    priority: row.priority,
    status: row.status as ProjectPartnerTaskRequestStatus,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    acceptedIssueId: row.status === "accepted" ? row.acceptedIssueId ?? null : null,
    authorDisplayName: row.authorName?.trim() || "Partner member",
  };
}

/** The caller company's own proposals on this share, newest first. */
export async function listOwnPartnerTaskRequests(db: Db, grant: PartnerInputGrant, limit = 200): Promise<SharedProjectTaskRequest[]> {
  const rows = await db
    .select(ownRequestColumns)
    .from(projectPartnerTaskRequests)
    .leftJoin(authUsers, eq(authUsers.id, projectPartnerTaskRequests.authorUserId))
    .leftJoin(agents, ownAgentJoin(grant, projectPartnerTaskRequests.authorAgentId))
    .where(and(
      eq(projectPartnerTaskRequests.companyId, grant.hostCompanyId),
      eq(projectPartnerTaskRequests.shareId, grant.share.id),
    ))
    .orderBy(desc(projectPartnerTaskRequests.createdAt), desc(projectPartnerTaskRequests.id))
    .limit(limit);
  return rows.map(ownRequestView);
}

/** A collaborator's task proposal: a `pending` row, not a task, until a host person accepts it. */
export async function createOwnPartnerTaskRequest(
  db: Db,
  grant: PartnerInputGrant,
  input: CreateProjectPartnerTaskRequest,
): Promise<PartnerWriteResult<SharedProjectTaskRequest>> {
  return withShareWriteLock(db, grant, async (tx) => {
    const [pending] = await tx.select({ n: count() }).from(projectPartnerTaskRequests).where(and(
      eq(projectPartnerTaskRequests.companyId, grant.hostCompanyId),
      eq(projectPartnerTaskRequests.shareId, grant.share.id),
      eq(projectPartnerTaskRequests.status, "pending"),
    ));
    if ((pending?.n ?? 0) >= PARTNER_SHARED_PROJECT_LIMITS.pendingTaskRequestsPerShare) throw new PartnerWriteRefused("pending_cap");
    const [row] = await tx.insert(projectPartnerTaskRequests).values({
      companyId: grant.hostCompanyId,
      shareId: grant.share.id,
      authorUserId: grant.userId,
      authorAgentId: grant.agentId,
      title: input.title,
      description: input.description ?? null,
      priority: input.priority,
    }).returning({ id: projectPartnerTaskRequests.id });
    const [created] = await tx.select(ownRequestColumns).from(projectPartnerTaskRequests)
      .leftJoin(authUsers, eq(authUsers.id, projectPartnerTaskRequests.authorUserId))
      .leftJoin(agents, ownAgentJoin(grant, projectPartnerTaskRequests.authorAgentId))
      .where(eq(projectPartnerTaskRequests.id, row!.id));
    return ownRequestView(created!);
  });
}

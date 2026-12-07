import { and, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { companies, issueComments, issueExternalShares, issues, type Db } from "@paperclipai/db";
import {
  normalizeIssueCommentVisibility,
  normalizeIssueExternalVisibility,
  type IssueCommentVisibility,
  type IssueExternalAuthor,
  type IssueExternalVisibility,
  type IssueSharedCopy,
} from "@paperclipai/shared";
import { logActivity } from "./activity-log.js";
import { canActorReadIssuePrivacy } from "./authorization.js";

/**
 * Host marking of tasks and comments as shared with a project's partners (M4
 * stage 2, PAR-16429; plan PAR-16416 5.1, 5.3, Q13). Who may call is decided by
 * the route (a signed-in, unrestricted, non-viewer member); this module owns the
 * rows and writes one activity entry per change.
 *
 * Marking a task stores the shared copy: the task's current project, title and
 * description in `issue_external_shares`. Partners read that copy, never the
 * live task, so a later edit by anyone changes nothing they see until a person
 * marks the task again ("Update shared copy"). Un-marking deletes the row.
 */

type IssueRow = typeof issues.$inferSelect;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DbOrTx = any;

type MarkableIssue = Pick<IssueRow, "id" | "companyId" | "projectId" | "visibility" | "conversationAgentId" |
  "privacyRootIssueId" | "responsibleUserId" | "createdByUserId">;

/** Why `issue` may not be marked shared (plan 5.3: 422), or null. */
export async function externalShareProblem(db: DbOrTx, issue: MarkableIssue): Promise<string | null> {
  if (issue.conversationAgentId) return "A chat cannot be shared with partners";
  if (issue.visibility !== "open") return "A private task cannot be shared with partners";
  if (!issue.projectId) return "A task without a project cannot be shared with partners";
  // What a host member with no grants may read: no private task above it, no private project.
  if (!(await canActorReadIssuePrivacy(db, { type: "none" }, issue as Parameters<typeof canActorReadIssuePrivacy>[2]))) {
    return "A task under a private task or in a private project cannot be shared with partners";
  }
  return null;
}

function sharedCopyView(row: typeof issueExternalShares.$inferSelect, issue: Pick<IssueRow, "title" | "description">): IssueSharedCopy {
  return {
    title: row.sharedTitle,
    description: row.sharedDescription ?? null,
    sharedAt: row.sharedAt.toISOString(),
    differsFromTask: row.sharedTitle !== issue.title || (row.sharedDescription ?? null) !== (issue.description ?? null),
  };
}

/** The host DTO fields of one task (plan 5.3): the mark, its shared copy, and who proposed it. */
export async function hostIssueExternalShareFields(
  db: DbOrTx,
  issue: Pick<IssueRow, "id" | "companyId" | "projectId" | "title" | "description" | "externalVisibility">,
): Promise<{ externalVisibility: IssueExternalVisibility; sharedCopy: IssueSharedCopy | null; externalAuthor?: IssueExternalAuthor }> {
  const externalVisibility = normalizeIssueExternalVisibility(issue.externalVisibility);
  const [row] = await db
    .select({ share: issueExternalShares, companyName: companies.name })
    .from(issueExternalShares)
    .leftJoin(companies, eq(companies.id, issueExternalShares.proposedByCompanyId))
    .where(and(eq(issueExternalShares.issueId, issue.id), eq(issueExternalShares.companyId, issue.companyId)));
  // A copy made for another project is not what any partner reads (plan 5.2): show none.
  const live = row && externalVisibility === "shared" && row.share.projectId === issue.projectId ? row.share : null;
  return {
    externalVisibility,
    sharedCopy: live ? sharedCopyView(live, issue) : null,
    ...(row?.share.proposedByCompanyId
      ? { externalAuthor: { companyId: row.share.proposedByCompanyId, companyName: row.companyName ?? null } }
      : {}),
  };
}

async function lockIssue(tx: DbOrTx, companyId: string, issueId: string): Promise<IssueRow | null> {
  const [row] = await tx.select().from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId))).for("update");
  return row ?? null;
}

export type ExternalMarkResult<T> = { ok: true; value: T } | { ok: false; problem: string } | null;

/**
 * Mark (`shared`) or un-mark (`internal`) a task, as the signed-in person
 * `userId`. `shared` on a task already shared replaces the shared copy with
 * the current title and description. Null when the task is not in `companyId`.
 */
export async function setIssueExternalVisibility(
  db: Db,
  input: { companyId: string; issueId: string; externalVisibility: IssueExternalVisibility; userId: string },
): Promise<ExternalMarkResult<{ externalVisibility: IssueExternalVisibility; sharedCopy: IssueSharedCopy | null }>> {
  return db.transaction(async (tx) => {
    // The row lock orders this mark with a concurrent project move or privacy change of the task.
    const issue = await lockIssue(tx, input.companyId, input.issueId);
    if (!issue) return null;
    const [previous] = await tx.select().from(issueExternalShares)
      .where(and(eq(issueExternalShares.issueId, issue.id), eq(issueExternalShares.companyId, issue.companyId)));
    const oldVisibility = normalizeIssueExternalVisibility(issue.externalVisibility);
    const activity = { companyId: issue.companyId, actorType: "user" as const, actorId: input.userId, entityType: "issue", entityId: issue.id, issueId: issue.id };

    if (input.externalVisibility === "internal") {
      if (previous) await tx.delete(issueExternalShares).where(eq(issueExternalShares.issueId, issue.id));
      if (issue.externalVisibility !== "internal") {
        await tx.update(issues).set({ externalVisibility: "internal" }).where(eq(issues.id, issue.id));
      }
      if (previous || oldVisibility !== "internal") {
        await logActivity(tx as unknown as Db, {
          ...activity,
          action: "issue.external_visibility_changed",
          details: { old: oldVisibility, new: "internal", sharedCopyRemoved: Boolean(previous), projectId: previous?.projectId ?? issue.projectId },
        });
      }
      return { ok: true, value: { externalVisibility: "internal", sharedCopy: null } };
    }

    const problem = await externalShareProblem(tx, issue);
    if (problem) return { ok: false, problem };
    const now = new Date();
    const copy = {
      projectId: issue.projectId!,
      sharedTitle: issue.title,
      sharedDescription: issue.description ?? null,
      sharedByUserId: input.userId,
      sharedAt: now,
      updatedAt: now,
    };
    // `proposed_by_company_id` is kept: it records where the task came from, not who shared this copy.
    const [row] = await tx.insert(issueExternalShares)
      .values({ issueId: issue.id, companyId: issue.companyId, ...copy })
      .onConflictDoUpdate({ target: issueExternalShares.issueId, set: copy })
      .returning();
    if (issue.externalVisibility !== "shared") {
      await tx.update(issues).set({ externalVisibility: "shared" }).where(eq(issues.id, issue.id));
    }
    const sameMark = oldVisibility === "shared" && previous?.projectId === issue.projectId;
    await logActivity(tx as unknown as Db, sameMark
      ? {
        ...activity,
        action: "issue.shared_copy_updated",
        details: {
          projectId: issue.projectId,
          old: { title: previous!.sharedTitle, sharedAt: previous!.sharedAt.toISOString(), sharedByUserId: previous!.sharedByUserId },
          new: { title: copy.sharedTitle, sharedAt: now.toISOString() },
          descriptionChanged: (previous!.sharedDescription ?? null) !== copy.sharedDescription,
        },
      }
      : {
        ...activity,
        action: "issue.external_visibility_changed",
        details: { old: oldVisibility, new: "shared", projectId: issue.projectId, sharedTitle: copy.sharedTitle },
      });
    return { ok: true, value: { externalVisibility: "shared", sharedCopy: sharedCopyView(row!, issue) } };
  });
}

/**
 * Mark or un-mark one comment of a task. `shared` stores the task's current
 * project with the comment (plan 5.1), so the mark does not follow the task
 * into another project. Null when the task or comment is not found.
 */
export async function setIssueCommentVisibility(
  db: Db,
  input: { companyId: string; issueId: string; commentId: string; visibility: IssueCommentVisibility; userId: string },
): Promise<ExternalMarkResult<{ commentId: string; issueId: string; visibility: IssueCommentVisibility; externalSharedProjectId: string | null }>> {
  return db.transaction(async (tx) => {
    const issue = await lockIssue(tx, input.companyId, input.issueId);
    if (!issue) return null;
    const [comment] = await tx
      .select({ id: issueComments.id, visibility: issueComments.visibility, externalSharedProjectId: issueComments.externalSharedProjectId })
      .from(issueComments)
      .where(and(
        eq(issueComments.id, input.commentId),
        eq(issueComments.issueId, issue.id),
        eq(issueComments.companyId, issue.companyId),
        isNull(issueComments.deletedAt),
      ));
    if (!comment) return null;
    if (input.visibility === "shared") {
      const problem = await externalShareProblem(tx, issue);
      if (problem) return { ok: false, problem };
    }
    const externalSharedProjectId = input.visibility === "shared" ? issue.projectId : null;
    const oldVisibility = normalizeIssueCommentVisibility(comment.visibility);
    if (comment.visibility !== input.visibility || comment.externalSharedProjectId !== externalSharedProjectId) {
      await tx.update(issueComments).set({ visibility: input.visibility, externalSharedProjectId })
        .where(eq(issueComments.id, comment.id));
      await logActivity(tx as unknown as Db, {
        companyId: issue.companyId,
        actorType: "user",
        actorId: input.userId,
        action: "issue.comment_visibility_changed",
        entityType: "issue",
        entityId: issue.id,
        issueId: issue.id,
        details: { commentId: comment.id, old: oldVisibility, new: input.visibility, projectId: externalSharedProjectId ?? comment.externalSharedProjectId },
      });
    }
    return { ok: true, value: { commentId: comment.id, issueId: issue.id, visibility: input.visibility, externalSharedProjectId } };
  });
}

/**
 * Reset the marks of `issueIds` (plan 5.3, "Rules that keep the mark honest"):
 * the tasks and all their comments back to `internal`, shared copies deleted.
 * Runs inside the caller's transaction: a project move or a change to private.
 * One activity entry per task that had anything marked.
 */
export async function resetIssueExternalShares(
  tx: DbOrTx,
  input: {
    companyId: string;
    issueIds: string[];
    reason: "project_changed" | "made_private";
    actor: { agentId?: string | null; userId?: string | null; runId?: string | null };
    /** Tasks known to have been `shared` before the caller already wrote `internal` on them. */
    previouslyShared?: ReadonlySet<string>;
  },
): Promise<void> {
  if (input.issueIds.length === 0) return;
  const tasks: Array<{ id: string }> = await tx.update(issues).set({ externalVisibility: "internal" })
    .where(and(eq(issues.companyId, input.companyId), inArray(issues.id, input.issueIds), ne(issues.externalVisibility, "internal")))
    .returning({ id: issues.id });
  const comments: Array<{ issueId: string }> = await tx.update(issueComments)
    .set({ visibility: "internal", externalSharedProjectId: null })
    .where(and(
      eq(issueComments.companyId, input.companyId),
      inArray(issueComments.issueId, input.issueIds),
      or(ne(issueComments.visibility, "internal"), isNotNull(issueComments.externalSharedProjectId)),
    ))
    .returning({ issueId: issueComments.issueId });
  const copies: Array<{ issueId: string; projectId: string }> = await tx.delete(issueExternalShares)
    .where(and(eq(issueExternalShares.companyId, input.companyId), inArray(issueExternalShares.issueId, input.issueIds)))
    .returning({ issueId: issueExternalShares.issueId, projectId: issueExternalShares.projectId });

  const wasShared = new Set([...(input.previouslyShared ?? []), ...tasks.map((t) => t.id)]);
  const commentCounts = new Map<string, number>();
  for (const c of comments) commentCounts.set(c.issueId, (commentCounts.get(c.issueId) ?? 0) + 1);
  const copyProject = new Map(copies.map((c) => [c.issueId, c.projectId]));
  const { agentId, userId, runId } = input.actor;
  for (const issueId of input.issueIds) {
    const commentsReset = commentCounts.get(issueId) ?? 0;
    if (!wasShared.has(issueId) && !copyProject.has(issueId) && commentsReset === 0) continue;
    await logActivity(tx as Db, {
      companyId: input.companyId,
      actorType: agentId ? "agent" : userId ? "user" : "system",
      actorId: agentId ?? userId ?? "issue_service",
      agentId: agentId ?? null,
      runId: runId ?? null,
      action: "issue.external_visibility_reset",
      entityType: "issue",
      entityId: issueId,
      issueId,
      details: {
        reason: input.reason,
        old: wasShared.has(issueId) ? "shared" : "internal",
        new: "internal",
        sharedCopyRemoved: copyProject.has(issueId),
        projectId: copyProject.get(issueId) ?? null,
        commentsReset,
      },
    });
  }
}

/** What a new comment stores (plan 5.3): `internal` unless a person asked for `shared` on a markable task. */
export function sharedCommentColumns(projectId: string | null | undefined) {
  return projectId ? { visibility: "shared" as const, externalSharedProjectId: projectId } : { visibility: "internal" as const, externalSharedProjectId: null };
}

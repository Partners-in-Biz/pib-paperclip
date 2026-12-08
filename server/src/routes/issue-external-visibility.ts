import { Router, type Request, type Response } from "express";
import { and, eq } from "drizzle-orm";
import { companyMemberships, type Db } from "@paperclipai/db";
import {
  setIssueCommentVisibilitySchema,
  setIssueExternalVisibilitySchema,
  type IssueCommentVisibilityResult,
  type IssueExternalVisibilityResult,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound, unprocessable } from "../errors.js";
import { accessService, issueService } from "../services/index.js";
import { setIssueCommentVisibility, setIssueExternalVisibility } from "../services/issue-external-shares.js";
import { getAccessibleResource } from "./authz.js";

/**
 * Host marking of M4 stage 2 (PAR-16429; plan PAR-16416 5.3): a task or a
 * comment is shared with the project's partners only when a person marks it.
 * The partner read surface does not exist yet; the switch does not gate these
 * routes (plan 5.6), the marks are inert until stage 3.
 *
 * Who may mark is decided here, not by the route table: a signed-in person
 * (session or board key) with an active, unrestricted, non-viewer membership
 * of the task's company, read from the membership row. The route table marks
 * the routes `closed`, but `report` and `off` modes let a restricted member
 * through, so the handler refuses him itself. Every agent credential (agent
 * key, run JWT, an agent acting for a person) gets 403.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MARKING_REFUSED = "Only a signed-in member who is not a viewer may share tasks and comments with partners";

/** Throws 403 unless the caller is a person who may mark items of `companyId` shared. Returns the user id. */
export async function assertExternalMarkingPerson(db: Db, req: Request, companyId: string): Promise<string> {
  const actor = req.actor;
  if (actor.type !== "board" || !actor.userId || (actor.source !== "session" && actor.source !== "board_key")) {
    throw forbidden(MARKING_REFUSED);
  }
  if (actor.memberRestrictedCompanyIds?.includes(companyId)) throw forbidden(MARKING_REFUSED);
  // The stored row, not the actor's copy: in `off` mode the actor does not carry the restriction.
  const [membership] = await db
    .select({ status: companyMemberships.status, role: companyMemberships.membershipRole, restricted: companyMemberships.restricted })
    .from(companyMemberships)
    .where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, actor.userId),
    ));
  if (!membership || membership.status !== "active" || membership.restricted || membership.role === "viewer") {
    throw forbidden(MARKING_REFUSED);
  }
  return actor.userId;
}

export function issueExternalVisibilityRoutes(db: Db) {
  const router = Router();
  const svc = issueService(db);
  const access = accessService(db);

  /** The task in the caller's company (else 404), the person check (403), then read access (404). */
  async function markableIssue(req: Request, res: Response) {
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue) return null;
    const userId = await assertExternalMarkingPerson(db, req, issue.companyId);
    const decision = await access.decide({
      actor: req.actor,
      action: "issue:read",
      resource: {
        type: "issue",
        companyId: issue.companyId,
        issueId: issue.id,
        projectId: issue.projectId ?? null,
        parentIssueId: issue.parentId ?? null,
        assigneeAgentId: issue.assigneeAgentId ?? null,
        assigneeUserId: issue.assigneeUserId ?? null,
        status: issue.status,
      },
    });
    if (!decision.allowed) {
      res.status(404).json({ error: "Issue not found" });
      return null;
    }
    return { issue, userId };
  }

  router.put("/issues/:id/external-visibility", async (req, res) => {
    const context = await markableIssue(req, res);
    if (!context) return;
    const parsed = setIssueExternalVisibilitySchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    const result = await setIssueExternalVisibility(db, {
      companyId: context.issue.companyId,
      issueId: context.issue.id,
      externalVisibility: parsed.data.externalVisibility,
      userId: context.userId,
    });
    if (!result) throw notFound("Issue not found");
    if (!result.ok) throw unprocessable(result.problem);
    const body: IssueExternalVisibilityResult = { issueId: context.issue.id, ...result.value };
    res.json(body);
  });

  router.put("/issues/:id/comments/:commentId/visibility", async (req, res) => {
    const context = await markableIssue(req, res);
    if (!context) return;
    const parsed = setIssueCommentVisibilitySchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    if (!UUID.test(String(req.params.commentId))) throw notFound("Comment not found");
    const result = await setIssueCommentVisibility(db, {
      companyId: context.issue.companyId,
      issueId: context.issue.id,
      commentId: req.params.commentId as string,
      visibility: parsed.data.visibility,
      userId: context.userId,
    });
    if (!result) throw notFound("Comment not found");
    if (!result.ok) throw unprocessable(result.problem);
    const body: IssueCommentVisibilityResult = result.value;
    res.json(body);
  });

  return router;
}

import { Router, type Request, type Response } from "express";
import { and, eq } from "drizzle-orm";
import { companyMemberships, type Db } from "@paperclipai/db";
import {
  acceptProjectPartnerTaskRequestSchema,
  PROJECT_PARTNER_TASK_REQUEST_STATUSES,
  type ProjectPartnerTaskRequestStatus,
} from "@paperclipai/shared";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { accessService, issueService } from "../services/index.js";
import {
  acceptProjectPartnerTaskRequest,
  declineProjectPartnerTaskRequest,
  listIssuePartnerComments,
  listProjectPartnerTaskRequests,
  removeIssuePartnerComment,
  type PartnerTaskDecision,
} from "../services/partner-input.js";
import { hostProject } from "../services/project-partner-shares.js";
import { assertCompanyAccess, getAccessibleResource } from "./authz.js";

/**
 * Host side of partner-written input (M4 stage 4, PAR-16432; plan PAR-16416 5.9).
 * People only: every agent credential (agent key, run JWT, an agent acting for
 * a person) gets 403, so no host agent reads partner text through these routes.
 * Who is refused is decided here from the membership row, not by the route
 * table, because `report` and `off` modes let a restricted member through it.
 *
 * - Partner comments: read by a person who may read the task; removed (soft
 *   delete) by an owner or admin.
 * - Task proposals: listed, accepted and declined by an unrestricted member who
 *   is not a viewer. Accept creates an ordinary host task; it queues no wake.
 *
 * Not behind the instance switch (plan 5.6): they only show a host person rows
 * already stored in their own company.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PEOPLE_ONLY = "Only a signed-in member may read or decide partner input";

type HostNeed = "reader" | "member" | "admin";

/** Throws 403 unless the caller is a person with an active, unrestricted membership of `companyId` meeting `need`. */
async function hostPerson(db: Db, req: Request, companyId: string, need: HostNeed): Promise<string> {
  const actor = req.actor;
  if (actor.type !== "board" || !actor.userId || (actor.source !== "session" && actor.source !== "board_key")) {
    throw forbidden(PEOPLE_ONLY);
  }
  if (actor.memberRestrictedCompanyIds?.includes(companyId)) throw forbidden(PEOPLE_ONLY);
  // The stored row, not the actor's copy: in `off` mode the actor does not carry the restriction.
  const [membership] = await db
    .select({ status: companyMemberships.status, role: companyMemberships.membershipRole, restricted: companyMemberships.restricted })
    .from(companyMemberships)
    .where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, actor.userId),
    ));
  if (!membership || membership.status !== "active" || membership.restricted) throw forbidden(PEOPLE_ONLY);
  const role = membership.role ?? "";
  if (need === "member" && role === "viewer") throw forbidden(PEOPLE_ONLY);
  if (need === "admin" && role !== "owner" && role !== "admin") throw forbidden("Only an owner or admin may remove partner comments");
  return actor.userId;
}

function decisionResult<T>(result: PartnerTaskDecision<T>): T {
  if (result.ok) return result.value;
  throw result.reason === "not_found" ? notFound(result.message) : conflict(result.message);
}

export function partnerInputRoutes(db: Db) {
  const router = Router();
  const svc = issueService(db);
  const access = accessService(db);

  /** The task in the caller's company (else 404), the person check (403), then read access (404). */
  async function readableIssue(req: Request, res: Response, need: HostNeed) {
    const issue = await getAccessibleResource(req, res, svc.getById(req.params.id as string), "Issue not found");
    if (!issue) return null;
    const userId = await hostPerson(db, req, issue.companyId, need);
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

  /** The company gate, the person check (unrestricted, not a viewer), then the project in the company and readable. */
  async function proposalProject(req: Request, res: Response) {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const userId = await hostPerson(db, req, companyId, "member");
    const projectId = req.params.projectId as string;
    const project = UUID.test(projectId) ? await hostProject(db, companyId, projectId) : null;
    const readable = project && (await access.decide({
      actor: req.actor, action: "project:read", resource: { type: "project", companyId, projectId: project.id },
    })).allowed;
    if (!project || !readable) {
      res.status(404).json({ error: "Project not found" });
      return null;
    }
    return { companyId, projectId: project.id, userId };
  }

  function requestIdParam(req: Request): string {
    const requestId = String(req.params.requestId);
    if (!UUID.test(requestId)) throw notFound("Task proposal not found");
    return requestId;
  }

  router.get("/issues/:id/partner-comments", async (req, res) => {
    const context = await readableIssue(req, res, "reader");
    if (!context) return;
    res.json(await listIssuePartnerComments(db, context.issue.companyId, context.issue.id));
  });

  router.delete("/issues/:id/partner-comments/:commentId", async (req, res) => {
    const context = await readableIssue(req, res, "admin");
    if (!context) return;
    const commentId = String(req.params.commentId);
    const removed = UUID.test(commentId)
      ? await removeIssuePartnerComment(db, { companyId: context.issue.companyId, issueId: context.issue.id, commentId, userId: context.userId })
      : null;
    if (!removed) throw notFound("Partner comment not found");
    res.json({ id: removed.id, removed: true });
  });

  router.get("/companies/:companyId/projects/:projectId/partner-task-requests", async (req, res) => {
    const context = await proposalProject(req, res);
    if (!context) return;
    const raw = typeof req.query.status === "string" ? req.query.status.split(",").filter(Boolean) : [];
    const statuses = raw.filter((value): value is ProjectPartnerTaskRequestStatus =>
      (PROJECT_PARTNER_TASK_REQUEST_STATUSES as readonly string[]).includes(value));
    if (statuses.length !== raw.length) throw badRequest("Unknown status filter");
    res.json(await listProjectPartnerTaskRequests(db, { companyId: context.companyId, projectId: context.projectId, statuses }));
  });

  router.post("/companies/:companyId/projects/:projectId/partner-task-requests/:requestId/accept", async (req, res) => {
    const context = await proposalProject(req, res);
    if (!context) return;
    const requestId = requestIdParam(req);
    const parsed = acceptProjectPartnerTaskRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    const result = decisionResult(await acceptProjectPartnerTaskRequest(db, { ...context, requestId, edits: parsed.data }));
    res.status(201).json(result);
  });

  router.post("/companies/:companyId/projects/:projectId/partner-task-requests/:requestId/decline", async (req, res) => {
    const context = await proposalProject(req, res);
    if (!context) return;
    const requestId = requestIdParam(req);
    res.json(decisionResult(await declineProjectPartnerTaskRequest(db, { ...context, requestId })));
  });

  return router;
}

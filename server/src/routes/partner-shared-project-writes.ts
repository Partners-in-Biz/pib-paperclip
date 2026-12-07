import { Router, type Request, type Response } from "express";
import type { ZodType } from "zod";
import type { Db } from "@paperclipai/db";
import {
  createIssuePartnerCommentSchema,
  createProjectPartnerTaskRequestSchema,
  PARTNER_SHARED_PROJECT_NOT_FOUND_ERROR,
} from "@paperclipai/shared";
import { badRequest, notFound, tooManyRequests } from "../errors.js";
import {
  assertPartnerPlainText,
  createOwnPartnerComment,
  createOwnPartnerTaskRequest,
  listOwnPartnerTaskRequests,
  type PartnerWriteResult,
} from "../services/partner-input.js";
import {
  resolvePartnerShare,
  type PartnerAccessOptions,
  type PartnerShareGrant,
  type PartnerShareNeed,
} from "../services/partner-project-access.js";
import { getSharedProjectTask, projectOwnPartnerComment } from "../services/partner-project-projection.js";

/**
 * Partner writes on a shared project (M4 stage 4, PAR-16433; plan PAR-16416
 * 5.4, 5.9). The caller's own company is in the path and `resolvePartnerShare`
 * is the only authorization: `comment` for viewers and collaborators, `create`
 * for collaborators. Every refusal, a task the partner cannot read included, is
 * the one 404 of plan 5.2, decided before the body is read.
 *
 * A comment is a partner comment row and a proposal a `pending` task request
 * row, both written by services/partner-input.ts, the one file that names the
 * two tables (partner-input-boundaries.test.ts). Nothing else
 * is written: no host comment, wake, mention, activity entry, live event or
 * chat mirror. Text is plain (422 for control, zero-width and bidirectional
 * characters); per-share limits answer 429.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const refused = () => notFound(PARTNER_SHARED_PROJECT_NOT_FOUND_ERROR);

/** The body as an object of fields: plain-text check first (422), then the schema (400). */
function parsePartnerBody<T>(req: Request, schema: ZodType<T>): T {
  const raw: unknown = req.body ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw badRequest("Validation error");
  assertPartnerPlainText(raw as Record<string, unknown>);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
  return parsed.data;
}

function written<T>(result: PartnerWriteResult<T>): T {
  if (result.ok) return result.value;
  if (result.reason === "refused") throw refused();
  throw tooManyRequests(result.reason === "pending_cap"
    ? "Too many task proposals are waiting for the host; wait until some are decided"
    : "Too many comments and task proposals on this shared project in the last hour");
}

export function partnerSharedProjectWriteRoutes(db: Db, opts: PartnerAccessOptions = {}) {
  const router = Router();

  const withGrant = (need: PartnerShareNeed, handler: (req: Request, res: Response, grant: PartnerShareGrant) => Promise<void>) =>
    async (req: Request, res: Response) => {
      const grant = await resolvePartnerShare(db, req.actor, req.params.companyId, req.params.shareId, need, opts);
      if (!grant) throw refused();
      await handler(req, res, grant);
    };

  router.post("/companies/:companyId/shared-projects/:shareId/issues/:issueId/comments", withGrant("comment", async (req, res, grant) => {
    const issueId = req.params.issueId;
    // The task predicate of plan 5.2: an internal, private, moved or unknown task is the same 404.
    if (typeof issueId !== "string" || !UUID.test(issueId) || !(await getSharedProjectTask(db, grant, issueId))) throw refused();
    const { body } = parsePartnerBody(req, createIssuePartnerCommentSchema);
    const row = written(await createOwnPartnerComment(db, grant, { issueId, body }));
    res.status(201).json(projectOwnPartnerComment(row));
  }));

  router.post("/companies/:companyId/shared-projects/:shareId/issues", withGrant("create", async (req, res, grant) => {
    const input = parsePartnerBody(req, createProjectPartnerTaskRequestSchema);
    res.status(201).json(written(await createOwnPartnerTaskRequest(db, grant, input)));
  }));

  router.get("/companies/:companyId/shared-projects/:shareId/task-requests", withGrant("read", async (_req, res, grant) => {
    res.json(await listOwnPartnerTaskRequests(db, grant));
  }));

  return router;
}

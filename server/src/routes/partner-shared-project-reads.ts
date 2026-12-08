import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import { PARTNER_SHARED_PROJECT_NOT_FOUND_ERROR } from "@paperclipai/shared";
import { badRequest, notFound } from "../errors.js";
import { resolvePartnerShare, type PartnerAccessOptions, type PartnerShareGrant } from "../services/partner-project-access.js";
import {
  decodeTaskCursor,
  getSharedProjectTask,
  listSharedProjectTaskComments,
  listSharedProjectTasks,
  sharedProjectDetail,
} from "../services/partner-project-projection.js";

/**
 * Partner read surface of a shared project (M4 stage 3, PAR-16431; plan
 * PAR-16416 5.4). The caller's own company is in the path. `resolvePartnerShare`
 * is the only authorization these routes call; every refusal, an unknown or
 * unreadable task included, is the one 404 of plan 5.2. Only an authorized
 * caller sees a 400 (bad query).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS = /^[a-z_]{1,32}$/;
const refused = () => notFound(PARTNER_SHARED_PROJECT_NOT_FOUND_ERROR);

function oneQueryValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw badRequest("Invalid query");
  return value;
}

export function partnerSharedProjectReadRoutes(db: Db, opts: PartnerAccessOptions = {}) {
  const router = Router();

  const read = (handler: (req: Request, res: Response, grant: PartnerShareGrant) => Promise<void>) =>
    async (req: Request, res: Response) => {
      const grant = await resolvePartnerShare(db, req.actor, req.params.companyId, req.params.shareId, "read", opts);
      if (!grant) throw refused();
      await handler(req, res, grant);
    };

  const issueIdOf = (req: Request) => {
    const id = req.params.issueId;
    if (typeof id !== "string" || !UUID.test(id)) throw refused();
    return id;
  };

  router.get("/companies/:companyId/shared-projects/:shareId", read(async (_req, res, grant) => {
    const detail = await sharedProjectDetail(db, grant);
    if (!detail) throw refused();
    res.json(detail);
  }));

  router.get("/companies/:companyId/shared-projects/:shareId/issues", read(async (req, res, grant) => {
    const status = oneQueryValue(req.query.status);
    const search = oneQueryValue(req.query.q)?.trim();
    const cursorText = oneQueryValue(req.query.cursor);
    const statuses = status ? status.split(",").map((value) => value.trim()).filter(Boolean) : [];
    if (statuses.length > 10 || statuses.some((value) => !STATUS.test(value))) throw badRequest("Invalid status filter");
    if (search && search.length > 200) throw badRequest("Search text is too long");
    const cursor = cursorText ? decodeTaskCursor(cursorText) : undefined;
    if (cursorText && !cursor) throw badRequest("Invalid cursor");
    res.json(await listSharedProjectTasks(db, grant, { statuses, search: search || undefined, cursor }));
  }));

  router.get("/companies/:companyId/shared-projects/:shareId/issues/:issueId", read(async (req, res, grant) => {
    const task = await getSharedProjectTask(db, grant, issueIdOf(req));
    if (!task) throw refused();
    res.json(task);
  }));

  router.get("/companies/:companyId/shared-projects/:shareId/issues/:issueId/comments", read(async (req, res, grant) => {
    const comments = await listSharedProjectTaskComments(db, grant, issueIdOf(req));
    if (!comments) throw refused();
    res.json(comments);
  }));

  return router;
}

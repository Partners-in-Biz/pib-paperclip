import { Router, type Request, type Response } from "express";
import { and, eq } from "drizzle-orm";
import { companyMemberships, type Db } from "@paperclipai/db";
import {
  PARTNER_SHARED_PROJECT_NOT_FOUND_ERROR,
  createProjectPartnerShareSchema,
  updateProjectPartnerShareSchema,
} from "@paperclipai/shared";
import { badRequest, conflict, notFound } from "../errors.js";
import { logActivity } from "../services/activity-log.js";
import { partnerSharedProjectsEnabled } from "../services/partner-shared-projects-switch.js";
import {
  acceptProjectPartnerShare,
  endProjectPartnerShare,
  hostProject,
  hostShareView,
  inviteProjectPartner,
  listSharedProjects,
  projectPartnerSharesOverview,
  projectShareable,
  revokeProjectPartnerShare,
  setProjectPartnerShareRole,
  type ProjectPartnerShareRow,
} from "../services/project-partner-shares.js";
import { getActorInfo } from "./authz.js";

/**
 * Share lifecycle routes of M4 stage 1 (PAR-16428; plan PAR-16416 5.3, 5.4).
 *
 * Host (`partner-shares`, host company in the path): list, invite, role,
 * revoke. Partner (`shared-projects`, the caller's own company in the path):
 * list, accept, decline, leave. Every route is a signed-in person's only
 * (session or board key), with an active, unrestricted membership of the
 * company in the path (read from the membership row); every write needs
 * owner or admin there. The route table marks them `closed`, but `report` and
 * `off` modes let a restricted member through to here, so the handler refuses
 * him itself.
 *
 * Every refusal, whatever the reason (switch off or unreadable, wrong caller,
 * no link, unknown or foreign id, project not shareable), is the one 404 of
 * plan 5.2. Only an authorized caller sees 400 (bad body) or 409 (already shared).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const refused = () => notFound(PARTNER_SHARED_PROJECT_NOT_FOUND_ERROR);

export interface PartnerShareRouteOptions {
  /** The instance switch; a throwing read is off. Tests pass their own. */
  enabled?: () => boolean;
}

type Caller = { userId: string; role: string; companyId: string };

/** The caller as a signed-in, active, unrestricted person of `companyId` (`admin`: owner or admin), else refused. */
async function personOf(db: Db, req: Request, companyId: unknown, need: "member" | "admin"): Promise<Caller> {
  const actor = req.actor;
  if (typeof companyId !== "string" || !UUID.test(companyId)) throw refused();
  if (actor.type !== "board" || !actor.userId || (actor.source !== "session" && actor.source !== "board_key")) throw refused();
  if (!(actor.companyIds ?? []).includes(companyId) || actor.memberRestrictedCompanyIds?.includes(companyId)) throw refused();
  // The stored row, not the actor's copy: the actor's `restricted` is false when the company's mode is `off`,
  // and plan 5.3 refuses a restricted member in every mode.
  const [membership] = await db
    .select({ status: companyMemberships.status, role: companyMemberships.membershipRole, restricted: companyMemberships.restricted })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, actor.userId),
      ),
    );
  if (!membership || membership.status !== "active" || membership.restricted) throw refused();
  const role = membership.role ?? "";
  if (need === "admin" && role !== "owner" && role !== "admin") throw refused();
  return { userId: actor.userId, role, companyId };
}

function idParam(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw refused();
  return value;
}

async function logShare(db: Db, req: Request, companyId: string, action: string, row: ProjectPartnerShareRow, details: Record<string, unknown> = {}) {
  const actor = getActorInfo(req);
  await logActivity(db, {
    companyId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    agentId: actor.agentId,
    runId: actor.runId,
    agentApiKeyId: actor.agentApiKeyId,
    action,
    entityType: "project_partner_share",
    entityId: row.id,
    // Ids only: no project or company names, no text.
    details: { projectId: row.projectId, hostCompanyId: row.companyId, partnerCompanyId: row.partnerCompanyId, role: row.role, status: row.status, ...details },
  });
}

export function partnerShareRoutes(db: Db, opts: PartnerShareRouteOptions = {}) {
  const router = Router();
  const enabled = opts.enabled ?? (() => partnerSharedProjectsEnabled());
  const gated = (handler: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
    let on = false;
    try {
      on = enabled() === true;
    } catch {
      on = false;
    }
    if (!on) throw refused();
    await handler(req, res);
  };

  /** Host owner or admin, and the project in the host company. */
  async function hostContext(req: Request) {
    const caller = await personOf(db, req, req.params.companyId, "admin");
    const project = await hostProject(db, caller.companyId, idParam(req.params.projectId));
    if (!project) throw refused();
    return { caller, project };
  }

  router.get("/companies/:companyId/projects/:projectId/partner-shares", gated(async (req, res) => {
    const { caller, project } = await hostContext(req);
    res.json(await projectPartnerSharesOverview(db, caller.companyId, project.id));
  }));

  router.post("/companies/:companyId/projects/:projectId/partner-shares", gated(async (req, res) => {
    const { caller, project } = await hostContext(req);
    if (!projectShareable(project)) throw refused();
    // Only the two known fields are read: a `partnerLinkId` or `partner_link_id` in the body is ignored.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = createProjectPartnerShareSchema.safeParse({ partnerCompanyId: body.partnerCompanyId, role: body.role });
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    const row = await inviteProjectPartner(db, { companyId: caller.companyId, projectId: project.id, ...parsed.data, userId: caller.userId });
    if (!row) throw refused();
    if (row === "exists") throw conflict("This project is already shared with this partner");
    await logShare(db, req, caller.companyId, "project.partner_share_invited", row);
    res.status(201).json(await hostShareView(db, row));
  }));

  router.patch("/companies/:companyId/projects/:projectId/partner-shares/:shareId", gated(async (req, res) => {
    const { caller, project } = await hostContext(req);
    const shareId = idParam(req.params.shareId);
    const parsed = updateProjectPartnerShareSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    const row = await setProjectPartnerShareRole(db, { companyId: caller.companyId, projectId: project.id, shareId }, parsed.data.role);
    if (!row) throw refused();
    await logShare(db, req, caller.companyId, "project.partner_share_role_changed", row);
    res.json(await hostShareView(db, row));
  }));

  router.delete("/companies/:companyId/projects/:projectId/partner-shares/:shareId", gated(async (req, res) => {
    const { caller, project } = await hostContext(req);
    const row = await revokeProjectPartnerShare(db, { companyId: caller.companyId, projectId: project.id, shareId: idParam(req.params.shareId) });
    if (!row) throw refused();
    await logShare(db, req, caller.companyId, "project.partner_share_revoked", row);
    res.json(await hostShareView(db, row));
  }));

  router.get("/companies/:companyId/shared-projects", gated(async (req, res) => {
    const caller = await personOf(db, req, req.params.companyId, "member");
    const admin = caller.role === "owner" || caller.role === "admin";
    res.json(await listSharedProjects(db, caller.companyId, { includePending: admin, capAtViewer: caller.role === "viewer" }));
  }));

  router.post("/companies/:companyId/shared-projects/:shareId/accept", gated(async (req, res) => {
    const caller = await personOf(db, req, req.params.companyId, "admin");
    const row = await acceptProjectPartnerShare(db, { partnerCompanyId: caller.companyId, shareId: idParam(req.params.shareId), userId: caller.userId });
    if (!row) throw refused();
    await logShare(db, req, caller.companyId, "project.partner_share_accepted", row);
    res.json({ shareId: row.id, status: row.status });
  }));

  router.post("/companies/:companyId/shared-projects/:shareId/decline", gated(async (req, res) => {
    const caller = await personOf(db, req, req.params.companyId, "admin");
    const row = await endProjectPartnerShare(db, { partnerCompanyId: caller.companyId, shareId: idParam(req.params.shareId), from: "pending" });
    if (!row) throw refused();
    await logShare(db, req, caller.companyId, "project.partner_share_declined", row);
    res.json({ shareId: row.id, status: row.status });
  }));

  router.delete("/companies/:companyId/shared-projects/:shareId", gated(async (req, res) => {
    const caller = await personOf(db, req, req.params.companyId, "admin");
    const row = await endProjectPartnerShare(db, { partnerCompanyId: caller.companyId, shareId: idParam(req.params.shareId), from: "active" });
    if (!row) throw refused();
    await logShare(db, req, caller.companyId, "project.partner_share_left", row);
    res.json({ shareId: row.id, status: row.status });
  }));

  return router;
}

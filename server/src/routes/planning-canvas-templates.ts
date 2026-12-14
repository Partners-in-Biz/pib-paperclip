import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  createPlanningCanvasTemplateSchema,
  planningCanvasFromTemplateSchema,
  planningCanvasTemplateListQuerySchema,
  updatePlanningCanvasTemplateSchema,
} from "@paperclipai/shared";
import { badRequest, forbidden } from "../errors.js";
import { logActivity } from "../services/activity-log.js";
import { planningCanvasTemplateCaller, planningCanvasTemplatesService } from "../services/planning-canvas-templates.js";
import { getActorInfo } from "./authz.js";
import { logPlanningCanvasActivity, planningCanvasCompany, planningCanvasForRequest, planningCanvasNotFound } from "./planning-canvases.js";

/**
 * Planning Canvas templates (PAR-19772; plan PAR-14257 D 7a). Mounted above
 * `planningCanvasRoutes` in `app.ts`: `GET .../planning-canvases/:boardId`
 * would otherwise catch `.../planning-canvases/templates`. Signed-in people
 * only (agents get 403); another company or a non-member gets the canvas
 * unknown-id answer, a template the caller may not see gets the template
 * unknown-id answer. Who sees and writes what: `services/planning-canvas-templates.ts`.
 */

export function planningCanvasTemplateRoutes(db: Db) {
  const router = Router();
  const svc = planningCanvasTemplatesService(db);

  router.use("/companies/:companyId/planning-canvases", (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });

  /** The signed-in member's template cell; `write` also refuses viewers (read-only access). */
  async function callerFor(req: Request, companyId: string, opts: { write: boolean }) {
    const userId = req.actor.type === "board" && req.actor.userId ? req.actor.userId : null;
    if (!userId) throw forbidden("Only a signed-in person can use planning canvas templates");
    const localImplicit = req.actor.source === "local_implicit";
    const membership = localImplicit ? null : req.actor.memberships?.find((m) => m.companyId === companyId && m.status === "active") ?? null;
    if (!localImplicit && !membership) throw planningCanvasNotFound();
    if (opts.write && membership?.membershipRole === "viewer") throw forbidden("Viewer access is read-only");
    return planningCanvasTemplateCaller(db, { userId, companyId, membership, localImplicit });
  }

  async function logTemplate(req: Request, companyId: string, templateId: string, action: string, details: Record<string, unknown>) {
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action,
      entityType: "planning_canvas_template",
      entityId: templateId,
      details,
    });
  }

  router.get("/companies/:companyId/planning-canvases/templates", async (req, res) => {
    const companyId = planningCanvasCompany(req);
    const caller = await callerFor(req, companyId, { write: false });
    const parsed = planningCanvasTemplateListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw badRequest("Invalid planning canvas template list query", parsed.error.issues);
    res.json({ templates: await svc.list(companyId, caller, parsed.data.scope) });
  });

  router.get("/companies/:companyId/planning-canvases/templates/:templateId", async (req, res) => {
    const companyId = planningCanvasCompany(req);
    const caller = await callerFor(req, companyId, { write: false });
    res.json(await svc.get(companyId, caller, req.params.templateId as string));
  });

  router.patch("/companies/:companyId/planning-canvases/templates/:templateId", async (req, res) => {
    const companyId = planningCanvasCompany(req);
    const caller = await callerFor(req, companyId, { write: true });
    const parsed = updatePlanningCanvasTemplateSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    const template = await svc.update(companyId, caller, req.params.templateId as string, parsed.data);
    await logTemplate(req, companyId, template.id, "planning_canvas_template.updated", { scope: template.scope, fields: Object.keys(parsed.data) });
    res.json(template);
  });

  router.post("/companies/:companyId/planning-canvases/templates/:templateId/archive", async (req, res) => {
    const companyId = planningCanvasCompany(req);
    const caller = await callerFor(req, companyId, { write: true });
    const { template, changed } = await svc.archive(companyId, caller, req.params.templateId as string);
    if (changed) await logTemplate(req, companyId, template.id, "planning_canvas_template.archived", { scope: template.scope });
    res.json(template);
  });

  /** Save a board, or one frame of it, as a template. View access to the board is enough to copy it. */
  router.post("/companies/:companyId/planning-canvases/:boardId/templates", async (req, res) => {
    const { board } = await planningCanvasForRequest(db, req, "view");
    const caller = await callerFor(req, board.companyId, { write: true });
    const parsed = createPlanningCanvasTemplateSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    const template = await svc.createFromBoard(caller, board, parsed.data);
    await logTemplate(req, board.companyId, template.id, "planning_canvas_template.created", {
      scope: template.scope,
      boardId: board.id,
      sourceScope: board.scope,
      frameKey: parsed.data.frameKey ?? null,
      itemCount: template.itemCount,
    });
    res.status(201).json(template);
  });

  /** Create a personal board from a template: the rights of `from-blueprint` (signed-in, active, not a viewer). */
  router.post("/companies/:companyId/planning-canvases/from-template", async (req, res) => {
    const companyId = planningCanvasCompany(req);
    const caller = await callerFor(req, companyId, { write: true });
    const parsed = planningCanvasFromTemplateSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    const result = await svc.createBoard(companyId, caller, parsed.data);
    if (!result.replayed) {
      await logPlanningCanvasActivity(db, req, { id: result.board.id, companyId }, "planning_canvas.created_from_template", {
        templateId: result.templateId,
        title: result.board.title,
        itemCount: result.itemCount,
      });
    }
    res.status(result.replayed ? 200 : 201).json({ ...result, access: "admin" });
  });

  return router;
}

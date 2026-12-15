import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { createPlanningCanvasSidekickSchema, updatePlanningCanvasSidekickSchema } from "@paperclipai/shared";
import { badRequest, forbidden } from "../errors.js";
import { logActivity } from "../services/activity-log.js";
import { planningCanvasTemplateCaller } from "../services/planning-canvas-templates.js";
import { planningCanvasSidekicksService } from "../services/planning-canvas-sidekicks.js";
import { getActorInfo } from "./authz.js";
import { planningCanvasCompany, planningCanvasNotFound } from "./planning-canvases.js";

/**
 * Planning Canvas Sidekick presets (PAR-19775; plan PAR-14257 D 17). Mounted
 * above `planningCanvasRoutes` in `app.ts`: `GET .../planning-canvases/:boardId`
 * would otherwise catch `.../planning-canvases/sidekicks`. Signed-in people
 * only (agents get 403); a non-member gets the canvas unknown-id answer. Every
 * member reads the list; only a company owner or admin who is not restricted
 * writes (403 otherwise). Rules: `services/planning-canvas-sidekicks.ts`.
 */

export function planningCanvasSidekickRoutes(db: Db) {
  const router = Router();
  const svc = planningCanvasSidekicksService(db);

  router.use("/companies/:companyId/planning-canvases/sidekicks", (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });

  async function callerFor(req: Request, companyId: string) {
    const userId = req.actor.type === "board" && req.actor.userId ? req.actor.userId : null;
    if (!userId) throw forbidden("Only a signed-in person can use planning canvas Sidekicks");
    const localImplicit = req.actor.source === "local_implicit";
    const membership = localImplicit ? null : req.actor.memberships?.find((m) => m.companyId === companyId && m.status === "active") ?? null;
    if (!localImplicit && !membership) throw planningCanvasNotFound();
    return planningCanvasTemplateCaller(db, { userId, companyId, membership, localImplicit });
  }

  async function logSidekick(req: Request, companyId: string, id: string, action: string, details: Record<string, unknown>) {
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action,
      entityType: "planning_canvas_sidekick",
      entityId: id,
      details,
    });
  }

  router.get("/companies/:companyId/planning-canvases/sidekicks", async (req, res) => {
    const companyId = planningCanvasCompany(req);
    await callerFor(req, companyId);
    res.json({ sidekicks: await svc.list(companyId) });
  });

  router.post("/companies/:companyId/planning-canvases/sidekicks", async (req, res) => {
    const companyId = planningCanvasCompany(req);
    const caller = await callerFor(req, companyId);
    const parsed = createPlanningCanvasSidekickSchema.safeParse(req.body);
    if (!parsed.success) {
      // Role first: a member never learns the field rules.
      if (!caller.admin) throw forbidden("Only a company owner or admin can write a Sidekick preset");
      throw badRequest("Validation error", parsed.error.issues);
    }
    const sidekick = await svc.create(companyId, caller, parsed.data);
    // Ids and field names only: the instruction is never copied into the activity log.
    await logSidekick(req, companyId, sidekick.id, "planning_canvas_sidekick.created", { icon: sidekick.icon, defaultFormat: sidekick.defaultFormat });
    res.status(201).json(sidekick);
  });

  router.patch("/companies/:companyId/planning-canvases/sidekicks/:sidekickId", async (req, res) => {
    const companyId = planningCanvasCompany(req);
    const caller = await callerFor(req, companyId);
    const parsed = updatePlanningCanvasSidekickSchema.safeParse(req.body);
    if (!parsed.success) {
      if (!caller.admin) throw forbidden("Only a company owner or admin can write a Sidekick preset");
      throw badRequest("Validation error", parsed.error.issues);
    }
    const sidekick = await svc.update(companyId, caller, req.params.sidekickId as string, parsed.data);
    await logSidekick(req, companyId, sidekick.id, "planning_canvas_sidekick.updated", { fields: Object.keys(parsed.data) });
    res.json(sidekick);
  });

  router.post("/companies/:companyId/planning-canvases/sidekicks/:sidekickId/archive", async (req, res) => {
    const companyId = planningCanvasCompany(req);
    const caller = await callerFor(req, companyId);
    const { sidekick, changed } = await svc.archive(companyId, caller, req.params.sidekickId as string);
    if (changed) await logSidekick(req, companyId, sidekick.id, "planning_canvas_sidekick.archived", {});
    res.json(sidekick);
  });

  return router;
}

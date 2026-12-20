import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  isEmptyPlanningCanvasTheme,
  parsePlanningCanvasTheme,
  planningCanvasThemeSourceSchema,
  type PlanningCanvasTheme,
} from "@paperclipai/shared";
import { badRequest, forbidden } from "../errors.js";
import { logActivity } from "../services/activity-log.js";
import { pluginRegistryService } from "../services/plugin-registry.js";
import { planningCanvasTemplateCaller } from "../services/planning-canvas-templates.js";
import { planningCanvasService } from "../services/planning-canvases.js";
import { getActorInfo } from "./authz.js";
import { logPlanningCanvasActivity, planningCanvasCompany, planningCanvasForRequest, planningCanvasNotFound } from "./planning-canvases.js";

/**
 * Board theme and company palette (PAR-21340, plan PAR-14257 D 8a, Q-10, Q-11).
 *
 * - `PUT|DELETE .../planning-canvases/:boardId/theme`: edit level through the resolver, so people
 *   and agents alike. The body is the shared `PlanningCanvasTheme` validator, strict, at most 2 KB.
 *   `x-canvas-theme-source` names the writer (`settings` or `plugin:<key>`); a plugin source must be
 *   a ready plugin that declares `canvas.theme.write`. Every write logs an activity row.
 * - `GET|PUT .../planning-canvas-palette`: any member reads; owner or admin writes.
 * Boards carry the theme only here: ops and the legacy PATCH cannot write it.
 */

const SOURCE_HEADER = "x-canvas-theme-source";

function parseTheme(body: unknown): PlanningCanvasTheme | null {
  const parsed = parsePlanningCanvasTheme(body);
  if (!parsed.success) throw badRequest(parsed.message);
  return isEmptyPlanningCanvasTheme(parsed.data) ? null : parsed.data;
}

async function themeSource(db: Db, req: Request): Promise<string> {
  const raw = req.header(SOURCE_HEADER);
  if (raw === undefined) return "settings";
  const parsed = planningCanvasThemeSourceSchema.safeParse(raw);
  if (!parsed.success) throw badRequest("Invalid theme source");
  if (parsed.data === "settings") return "settings";
  const plugin = await pluginRegistryService(db).getByKey(parsed.data.slice("plugin:".length));
  const capabilities = (plugin?.manifestJson?.capabilities ?? []) as string[];
  if (!plugin || plugin.status !== "ready" || !capabilities.includes("canvas.theme.write")) {
    throw forbidden("Plugin may not write a board theme", { code: "PLANNING_CANVAS_THEME_PLUGIN_NOT_ALLOWED" });
  }
  return parsed.data;
}

/** Unrestricted company owner or admin, a signed-in person only: the palette is company-wide. */
async function assertPaletteWriter(db: Db, req: Request, companyId: string) {
  const userId = req.actor.type === "board" && req.actor.userId ? req.actor.userId : null;
  if (!userId) throw forbidden("Company owner or admin access required");
  const localImplicit = req.actor.source === "local_implicit";
  const membership = localImplicit ? null : req.actor.memberships?.find((m) => m.companyId === companyId && m.status === "active") ?? null;
  if (!localImplicit && !membership) throw planningCanvasNotFound();
  const caller = await planningCanvasTemplateCaller(db, { userId, companyId, membership, localImplicit });
  if (!caller.admin) throw forbidden("Company owner or admin access required");
}

export function planningCanvasThemeRoutes(db: Db) {
  const router = Router();
  const svc = planningCanvasService(db);

  router.put("/companies/:companyId/planning-canvases/:boardId/theme", async (req, res) => {
    const { board } = await planningCanvasForRequest(db, req, "edit");
    const theme = parseTheme(req.body);
    const source = await themeSource(db, req);
    const written = await svc.putBoardTheme(board.companyId, board.id, theme);
    await logPlanningCanvasActivity(db, req, board, "planning_canvas.theme_changed", { source, cleared: theme === null, theme });
    res.json(written);
  });

  /** Reset to the default look: clears the board theme, so the company palette applies again. */
  router.delete("/companies/:companyId/planning-canvases/:boardId/theme", async (req, res) => {
    const { board } = await planningCanvasForRequest(db, req, "edit");
    const source = await themeSource(db, req);
    const written = await svc.putBoardTheme(board.companyId, board.id, null);
    await logPlanningCanvasActivity(db, req, board, "planning_canvas.theme_changed", { source, cleared: true, theme: null });
    res.json(written);
  });

  router.get("/companies/:companyId/planning-canvas-palette", async (req, res) => {
    const companyId = planningCanvasCompany(req);
    res.json({ theme: await svc.getCompanyPalette(companyId) });
  });

  router.put("/companies/:companyId/planning-canvas-palette", async (req, res) => {
    const companyId = planningCanvasCompany(req);
    await assertPaletteWriter(db, req, companyId);
    const theme = parseTheme(req.body);
    const actor = getActorInfo(req);
    await svc.putCompanyPalette(companyId, theme, actor.actorType === "user" ? actor.actorId : null);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "planning_canvas.palette_changed",
      entityType: "company",
      entityId: companyId,
      details: { cleared: theme === null, theme },
    });
    res.json({ theme });
  });

  return router;
}

import type { Request } from "express";
import { and, eq } from "drizzle-orm";
import { planningCanvases, type Db } from "@paperclipai/db";
import type { PluginPerformActionActorContext } from "@paperclipai/plugin-sdk";
import {
  CANVAS_BOARD_ACTION_PERSON_ONLY_CODE,
  type CanvasBoardActionBoard,
  type PaperclipPluginManifestV1,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound } from "../errors.js";
import { hasCompanyAccess } from "../routes/authz.js";
import { planningCanvasAccessAtLeast, planningCanvasAccessResolver } from "./planning-canvas-access.js";

/**
 * The core guard on board-bound plugin actions (PAR-21341, plan PAR-14257 D 8a, Q-9). Both plugin
 * action routes call it after the core plugin gate and the actor context, so a failed restriction
 * read has already answered 503. A key is board-bound when a `canvasPanel` slot lists it in
 * `boardActions`; every other key passes through unchanged.
 */

/**
 * The board routes' unknown-id text (`PLANNING_CANVAS_NOT_FOUND` in routes/planning-canvases.ts; the test pins
 * they match). Kept here so the plugin routes do not import the whole canvas route module.
 */
const BOARD_NOT_FOUND = "Planning canvas board not found";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `planningCanvasForRequest` at `edit` for ids from the body: none, unknown, malformed and another company's board share one 404. */
async function boardForCaller(db: Db, req: Request, companyId: string, boardId: string) {
  if (!UUID.test(companyId) || !UUID.test(boardId) || !hasCompanyAccess(req, companyId)) throw notFound(BOARD_NOT_FOUND);
  const [board] = await db.select().from(planningCanvases)
    .where(and(eq(planningCanvases.id, boardId), eq(planningCanvases.companyId, companyId))).limit(1);
  if (!board) throw notFound(BOARD_NOT_FOUND);
  const access = await planningCanvasAccessResolver(db, req.actor)(board);
  if (access === "none") throw notFound(BOARD_NOT_FOUND);
  if (!planningCanvasAccessAtLeast(access, "edit")) {
    throw forbidden("Planning canvas edit access required", { code: "PLANNING_CANVAS_ACCESS_TOO_LOW", access });
  }
  return { board, access };
}

export function pluginBoardActionKeys(manifest: Pick<PaperclipPluginManifestV1, "ui"> | null | undefined): Set<string> {
  const keys = new Set<string>();
  for (const slot of manifest?.ui?.slots ?? []) {
    if (slot.type === "canvasPanel") for (const key of slot.boardActions ?? []) keys.add(key);
  }
  return keys;
}

export interface CanvasBoardActionForward {
  params: Record<string, unknown> | undefined;
  actorContext: PluginPerformActionActorContext;
}

export async function canvasBoardActionGuard(
  db: Db,
  req: Request,
  input: {
    key: string;
    manifest: Pick<PaperclipPluginManifestV1, "ui"> | null | undefined;
    companyId: string | undefined;
    actorContext: PluginPerformActionActorContext;
    params: Record<string, unknown> | undefined;
  },
): Promise<CanvasBoardActionForward> {
  const { key, actorContext, params } = input;
  if (!pluginBoardActionKeys(input.manifest).has(key)) return { params, actorContext };
  // 1. Signed-in people only, checked before the board so a refused caller learns nothing about it.
  if (actorContext.type !== "user" || req.actor.type !== "board" || !req.actor.userId) {
    throw forbidden("Board actions are for signed-in people only", { code: CANVAS_BOARD_ACTION_PERSON_ONLY_CODE });
  }
  if (actorContext.onBehalfOfRestricted === true) {
    throw forbidden("Board actions are not open to restricted members", { code: CANVAS_BOARD_ACTION_PERSON_ONLY_CODE });
  }
  // 2. The board, as the caller: unknown, unreadable and another company's board share one 404.
  if (!input.companyId) throw badRequest('"companyId" is required for a board action');
  const scope = params?.boardScope;
  const boardId = scope && typeof scope === "object" && !Array.isArray(scope) ? (scope as Record<string, unknown>).boardId : undefined;
  if (typeof boardId !== "string" || !boardId) throw badRequest('"boardScope.boardId" is required for a board action');
  const { board, access } = await boardForCaller(db, req, input.companyId, boardId);
  // 3. Core's board replaces the browser's: the worker never sees the caller's `boardScope`.
  const canvasBoard: CanvasBoardActionBoard = {
    id: board.id,
    scope: board.scope as CanvasBoardActionBoard["scope"],
    projectId: board.scope === "project" ? board.projectId ?? null : null,
    access: access === "admin" ? "admin" : "edit",
  };
  const forwarded = { ...params };
  delete forwarded.boardScope;
  return { params: forwarded, actorContext: { ...actorContext, canvasBoard } };
}

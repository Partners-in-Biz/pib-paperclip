import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import {
  PLANNING_CANVAS_ENGAGE_ERROR_CODES as CODES,
  PLANNING_CANVAS_ENGAGE_LIMITS as LIMITS,
  createPlanningCanvasEngageSessionSchema,
  planningCanvasEngageAnswerSchema,
  planningCanvasReactionSchema,
} from "@paperclipai/shared";
import { HttpError } from "../errors.js";
import { createInviteRateLimiter } from "../services/invite-rate-limit.js";
import { assertPlanningCanvasBoardWritable } from "../services/planning-canvas-comments.js";
import { planningCanvasEngageService } from "../services/planning-canvas-engage.js";
import { PlanningCanvasEngageSecretError } from "../services/planning-canvas-engage-secret.js";
import { planningCanvasEngageOn } from "../services/planning-canvas-switches.js";
import { logPlanningCanvasActivity, planningCanvasForRequest } from "./planning-canvases.js";

/**
 * Engage (PAR-21337; plan PAR-14257 D 15a, wave 4 checks 2-6, Quinn Q-1 to Q-7).
 *
 * Every route: the board first (a denied board answers the unknown-id bytes),
 * then the caller, then `PLANNING_CANVAS_ENGAGE` (403 off), then an archived
 * board for writes. Only a signed-in person takes part: agent keys and run
 * JWTs (with or without a person) get 403, and so does a board caller naming
 * a run id; guest tokens never get past the auth middleware (401).
 *
 * Levels: create and close need edit; answer and reactions need comment;
 * results and the reaction list need view.
 *
 * Anonymity: answers are keyed by `voter_key`, an HMAC of the session and the
 * person under `PAPERCLIP_ENGAGE_VOTER_SECRET` (see
 * `services/planning-canvas-engage-secret.ts`). Create and answer refuse with
 * a 503 ("Engage voter secret not configured", no secret value) when the secret is missing, short, a dev default or
 * unreadable. Rotating the secret lets every person answer again and loses
 * `mine` on open sessions. No route returns voter keys, or any user id of an
 * anonymous session. Each handler first takes the request body off `req`, so request and error logs never hold the body with the user (Q-4b).
 */

/** First line of every handler: the body moves off `req`, so the http and error logs never see it (Q-4b). */
function takeBody(req: Request): unknown {
  const body: unknown = req.body;
  req.body = {};
  return body;
}

function personOf(req: Request) {
  if (req.actor.type === "agent") throw new HttpError(403, "Agents do not take part in engage sessions", { code: CODES.agentCaller });
  const userId = req.actor.type === "board" ? req.actor.userId?.trim() : "";
  if (!userId || req.actor.runId) throw new HttpError(403, "Engage needs a signed-in person", { code: CODES.personRequired });
  return userId;
}

function assertOn() {
  let on = false;
  try {
    on = planningCanvasEngageOn();
  } catch {
    // A switch read that throws counts as off.
  }
  if (!on) throw new HttpError(403, "Engage is switched off", { code: CODES.disabled });
}

/** After `planningCanvasForRequest`: the person, the switch, and (writes) a live board. */
function engageCaller(req: Request, board: { archivedAt: Date | null }, write: boolean) {
  const userId = personOf(req);
  assertOn();
  if (write) assertPlanningCanvasBoardWritable(board);
  return userId;
}

function parse<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } }, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, "Validation error", { code: CODES.invalidRequest });
  return parsed.data;
}

function secretSafe<T>(run: () => Promise<T>): Promise<T> {
  return run().catch((error: unknown) => {
    if (error instanceof PlanningCanvasEngageSecretError) throw new HttpError(503, "Engage voter secret not configured", { code: CODES.secretNotConfigured });
    throw error;
  });
}

export function planningCanvasEngageRoutes(db: Db) {
  const router = Router();
  const svc = planningCanvasEngageService(db);
  // In process, keyed on the person; nothing is written to any table (Q-4c).
  const limiter = createInviteRateLimiter({ windowMs: 60_000, maxRequests: LIMITS.writesPerMinuteMax });
  const limit = (res: Response, userId: string) => {
    const result = limiter.consume(userId);
    if (result.allowed) return;
    res.setHeader("Retry-After", String(result.retryAfterSeconds));
    throw new HttpError(429, "Too many engage writes; try again later", { code: CODES.rateLimited });
  };

  router.post("/companies/:companyId/planning-canvases/:boardId/engage/sessions", async (req, res) => {
    const body = takeBody(req);
    const { board } = await planningCanvasForRequest(db, req, "edit");
    const userId = engageCaller(req, board, true);
    const input = parse(createPlanningCanvasEngageSessionSchema, body);
    const session = await secretSafe(() => svc.createSession(board, userId, input));
    await logPlanningCanvasActivity(db, req, board, "planning_canvas.engage_session_created", {
      sessionId: session.id, itemKey: session.itemKey, mode: session.mode, anonymous: session.anonymous,
    });
    res.status(201).json({ session });
  });

  router.post("/companies/:companyId/planning-canvases/:boardId/engage/sessions/:sessionId/close", async (req, res) => {
    takeBody(req);
    const { board } = await planningCanvasForRequest(db, req, "edit");
    engageCaller(req, board, true);
    const { session, changed } = await svc.closeSession(board, req.params.sessionId as string);
    if (changed) await logPlanningCanvasActivity(db, req, board, "planning_canvas.engage_session_closed", { sessionId: session.id, itemKey: session.itemKey });
    res.json({ session });
  });

  router.post("/companies/:companyId/planning-canvases/:boardId/engage/sessions/:sessionId/answer", async (req, res) => {
    const body = takeBody(req);
    const { board } = await planningCanvasForRequest(db, req, "comment");
    const userId = engageCaller(req, board, true);
    limit(res, userId);
    const { answer } = parse(planningCanvasEngageAnswerSchema, body);
    const { created } = await secretSafe(() => svc.answer(board, req.params.sessionId as string, userId, answer));
    res.status(created ? 201 : 200).json({ ok: true });
  });

  router.get("/companies/:companyId/planning-canvases/:boardId/engage/sessions/:sessionId/results", async (req, res) => {
    takeBody(req);
    const { board } = await planningCanvasForRequest(db, req, "view");
    const userId = engageCaller(req, board, false);
    const results = await secretSafe(() => svc.results(board, req.params.sessionId as string, userId));
    // `mine` makes the body per caller (Q-4e).
    res.setHeader("Cache-Control", "private, no-store");
    res.json(results);
  });

  router.get("/companies/:companyId/planning-canvases/:boardId/engage/reactions", async (req, res) => {
    takeBody(req);
    const { board } = await planningCanvasForRequest(db, req, "view");
    engageCaller(req, board, false);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ reactions: await svc.listReactions(board) });
  });

  router.post("/companies/:companyId/planning-canvases/:boardId/engage/reactions", async (req, res) => {
    const body = takeBody(req);
    const { board } = await planningCanvasForRequest(db, req, "comment");
    const userId = engageCaller(req, board, true);
    limit(res, userId);
    const { itemKey, emoji } = parse(planningCanvasReactionSchema, body);
    const { added } = await svc.addReaction(board, userId, itemKey, emoji);
    res.status(added ? 201 : 200).json({ ok: true });
  });

  router.delete("/companies/:companyId/planning-canvases/:boardId/engage/reactions", async (req, res) => {
    const body = takeBody(req);
    const { board } = await planningCanvasForRequest(db, req, "comment");
    const userId = engageCaller(req, board, true);
    limit(res, userId);
    const { itemKey, emoji } = parse(planningCanvasReactionSchema, body);
    await svc.removeReaction(board, userId, itemKey, emoji);
    res.json({ ok: true });
  });

  return router;
}

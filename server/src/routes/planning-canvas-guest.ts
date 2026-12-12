import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  joinPlanningCanvasGuestSchema,
  planningCanvasReadQuerySchema,
  type PlanningCanvasGuestJoinResult,
} from "@paperclipai/shared";
import { badRequest, forbidden, unauthorized } from "../errors.js";
import { planningCanvasOpsService } from "../services/planning-canvas-ops.js";
import { redactPlanningCanvasItemForPartner } from "../services/planning-canvas-partner-access.js";
import {
  getPlanningCanvasIceServers,
  planningCanvasSessionsService,
  type ResolvedGuestSession,
} from "../services/planning-canvas-sessions.js";
import { planningCanvasService } from "../services/planning-canvases.js";

function bearerToken(req: Request): string | null {
  const auth = req.header("authorization");
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match ? match[1]!.trim() : null;
}

/**
 * Public routes for external clients/guests joining a Planning Canvas session
 * via an invite link (`/api/canvas-guest/*`). Mounted BEFORE `actorMiddleware`
 * so guest session tokens are never mistaken for agent API keys.
 *
 * Security boundary:
 * - Every read redacts items through `redactPlanningCanvasItemForPartner` so
 *   host-internal cards (issues, agents, CRM cards, connectors) stay private.
 * - Every write goes through `planningCanvasOpsService.applyBatch({ partner: true })`,
 *   refusing any internal/redacted node mutations with 403.
 */
export function planningCanvasGuestRoutes(db: Db) {
  const router = Router();
  const sessionsSvc = planningCanvasSessionsService(db);
  const canvasSvc = planningCanvasService(db);
  const opsSvc = planningCanvasOpsService(db);

  async function requireGuest(req: Request): Promise<ResolvedGuestSession> {
    const token = bearerToken(req);
    if (!token) throw unauthorized("Guest session token required");
    const resolved = await sessionsSvc.resolveGuestToken(token);
    if (!resolved) throw unauthorized("Guest session is invalid, expired, or revoked");
    return resolved;
  }

  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  // Public invite metadata (board title, host company name, access level).
  router.get("/invites/:token", async (req, res) => {
    const token = req.params.token as string;
    const { preview } = await sessionsSvc.inspectInviteToken(token);
    res.json(preview);
  });

  // Submit Name + Email to join the session and receive a scoped guest token.
  router.post("/invites/:token/join", async (req, res) => {
    const token = req.params.token as string;
    const parsed = joinPlanningCanvasGuestSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest("Please provide a valid name and email", parsed.error.issues);

    const inspected = await sessionsSvc.inspectInviteToken(token);
    if (!inspected.preview.valid || !inspected.row || !inspected.board) {
      res.status(404).json({ error: "This invite link is no longer valid", reason: inspected.preview.reason ?? "not_found" });
      return;
    }

    const { guestToken, attendee, session } = await sessionsSvc.joinAsGuest({
      inviteLink: inspected.row,
      board: inspected.board,
      name: parsed.data.name,
      email: parsed.data.email,
    });

    const result: PlanningCanvasGuestJoinResult = {
      guestToken,
      attendeeId: attendee.id,
      sessionId: session.id,
      boardId: inspected.board.id,
      boardTitle: inspected.board.title,
      companyName: inspected.companyName ?? "Workspace",
      access: inspected.row.access,
      allowVoice: inspected.row.allowVoice,
      guestName: attendee.guestName ?? parsed.data.name,
      guestEmail: attendee.guestEmail ?? parsed.data.email.trim().toLowerCase(),
      iceServers: getPlanningCanvasIceServers(),
    };
    res.status(201).json(result);
  });

  // Scoped board read for an authenticated guest (redacted via partner allowlist).
  router.get("/board", async (req, res) => {
    const guest = await requireGuest(req);
    const parsedQuery = planningCanvasReadQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) throw badRequest("Invalid query parameters", parsedQuery.error.issues);
    const result = await canvasSvc.readResolved(guest.board, parsedQuery.data, { partner: true });
    void sessionsSvc.touchAttendee(guest.attendee.id).catch(() => undefined);
    if (result.kind === "text") {
      res.setHeader("X-Planning-Canvas-Revision", String(result.revision));
      res.type(result.contentType).send(result.body);
      return;
    }
    const base = {
      id: guest.board.id,
      title: guest.board.title,
      companyName: guest.companyName,
      access: guest.access,
      allowVoice: guest.allowVoice,
      sessionId: guest.session.id,
      attendeeId: guest.attendee.id,
      guestName: guest.attendee.guestName,
      iceServers: getPlanningCanvasIceServers(),
    };
    res.json({ ...base, ...result.body });
  });

  // Scoped canvas op batch for a guest when invite access === "edit".
  router.post("/ops", async (req, res) => {
    const guest = await requireGuest(req);
    if (guest.access !== "edit") {
      throw forbidden("This invite link does not allow editing the board");
    }
    const result = await opsSvc.applyOps({
      companyId: guest.board.companyId,
      boardId: guest.board.id,
      actor: {
        type: "guest",
        id: guest.attendee.id,
        label: guest.attendee.guestName ?? "Guest",
      },
      batch: req.body,
      partner: true,
    });
    void sessionsSvc.touchAttendee(guest.attendee.id).catch(() => undefined);
    res.json({
      ...result,
      results: result.results.map((item) =>
        item.status === "conflict" ? { ...item, current: redactPlanningCanvasItemForPartner(item.current) } : item,
      ),
    });
  });

  // Mark guest as having left the session.
  router.post("/leave", async (req, res) => {
    const guest = await requireGuest(req);
    await sessionsSvc.markGuestLeft(guest.attendee.id);
    res.json({ ok: true });
  });

  return router;
}

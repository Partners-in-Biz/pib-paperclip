import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import type { Db } from "@paperclipai/db";
import {
  createPlanningCanvasInviteLinkSchema,
  endPlanningCanvasSessionSchema,
  linkPlanningCanvasAttendeeCrmSchema,
  startPlanningCanvasSessionSchema,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound, unprocessable } from "../errors.js";
import { normalizeContentType } from "../attachment-types.js";
import { assetService } from "../services/index.js";
import { publishPlanningCanvasEvent } from "../services/planning-canvas-events.js";
import {
  getPlanningCanvasIceServers,
  planningCanvasSessionsService,
} from "../services/planning-canvas-sessions.js";
import type { StorageService } from "../storage/types.js";
import { getActorInfo } from "./authz.js";
import { logPlanningCanvasActivity, planningCanvasForRequest } from "./planning-canvases.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_RECORDING_TYPES = new Set(["video/webm", "video/mp4", "audio/webm", "video/x-matroska"]);

export const CANVAS_RECORDING_MAX_BYTES =
  Number(process.env.PAPERCLIP_CANVAS_RECORDING_MAX_BYTES) || 500 * 1024 * 1024;

function callerUserId(req: Request): string | null {
  return req.actor.type === "board" && req.actor.userId ? req.actor.userId : null;
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export function planningCanvasSessionRoutes(db: Db, storage: StorageService) {
  const router = Router();
  const svc = planningCanvasSessionsService(db);
  const assetsSvc = assetService(db);

  const recordingUpload = multer({
    storage: multer.diskStorage({
      destination: os.tmpdir(),
      filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname || ".webm").slice(0, 12) || ".webm";
        cb(null, `paperclip-canvas-rec-${Date.now()}-${Math.random().toString(36).slice(2, 10)}${ext}`);
      },
    }),
    limits: { fileSize: CANVAS_RECORDING_MAX_BYTES, files: 1 },
  });

  // WebRTC ICE server config (default STUN + optional operator TURN).
  router.get("/companies/:companyId/planning-canvases/:boardId/ice-servers", async (req, res) => {
    await planningCanvasForRequest(db, req, "view", { partner: true });
    res.json({ iceServers: getPlanningCanvasIceServers() });
  });

  // --- Invite links (external clients / guests) ---

  router.get("/companies/:companyId/planning-canvases/:boardId/invite-links", async (req, res) => {
    const { board } = await planningCanvasForRequest(db, req, "admin");
    const links = await svc.listInviteLinks(board.companyId, board.id);
    res.json({ links });
  });

  router.post("/companies/:companyId/planning-canvases/:boardId/invite-links", async (req, res) => {
    const { board } = await planningCanvasForRequest(db, req, "admin");
    const userId = callerUserId(req);
    if (!userId && req.actor.source !== "local_implicit") {
      throw forbidden("Only a signed-in person can create a guest invite link");
    }
    const parsed = createPlanningCanvasInviteLinkSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    const created = await svc.createInviteLink({
      companyId: board.companyId,
      boardId: board.id,
      userId,
      data: parsed.data,
    });
    await logPlanningCanvasActivity(db, req, board, "planning_canvas.invite_link_created", {
      inviteLinkId: created.id,
      label: created.label,
      access: created.access,
      allowVoice: created.allowVoice,
      expiresAt: created.expiresAt,
    });
    res.status(201).json(created);
  });

  router.delete("/companies/:companyId/planning-canvases/:boardId/invite-links/:linkId", async (req, res) => {
    const { board } = await planningCanvasForRequest(db, req, "admin");
    const linkId = req.params.linkId as string;
    if (!UUID.test(linkId)) throw notFound("Invite link not found");
    const revoked = await svc.revokeInviteLink(board.companyId, board.id, linkId);
    if (!revoked) throw notFound("Invite link not found");
    await logPlanningCanvasActivity(db, req, board, "planning_canvas.invite_link_revoked", {
      inviteLinkId: linkId,
    });
    publishPlanningCanvasEvent({
      type: "access.changed",
      companyId: board.companyId,
      boardId: board.id,
      reason: "invite_link",
    });
    res.json(revoked);
  });

  // --- Collaboration sessions ---

  router.get("/companies/:companyId/planning-canvases/:boardId/sessions", async (req, res) => {
    const { board } = await planningCanvasForRequest(db, req, "view");
    const sessions = await svc.listSessions(board.companyId, board.id);
    res.json({ sessions });
  });

  router.post("/companies/:companyId/planning-canvases/:boardId/sessions", async (req, res) => {
    const { board } = await planningCanvasForRequest(db, req, "edit");
    const parsed = startPlanningCanvasSessionSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    const session = await svc.getOrStartActiveSession({
      companyId: board.companyId,
      boardId: board.id,
      boardTitle: board.title,
      title: parsed.data.title,
      startedByUserId: callerUserId(req),
      inviteLinkId: parsed.data.inviteLinkId ?? null,
    });
    res.status(201).json(session);
  });

  router.post("/companies/:companyId/planning-canvases/:boardId/sessions/:sessionId/end", async (req, res) => {
    const { board } = await planningCanvasForRequest(db, req, "edit");
    const sessionId = req.params.sessionId as string;
    if (!UUID.test(sessionId)) throw notFound("Session not found");
    const parsed = endPlanningCanvasSessionSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    const ended = await svc.endSession({
      companyId: board.companyId,
      boardId: board.id,
      sessionId,
      summary: parsed.data.summary,
    });
    if (!ended) throw notFound("Session not found");
    res.json(ended);
  });

  router.patch(
    "/companies/:companyId/planning-canvases/:boardId/sessions/:sessionId/attendees/:attendeeId/crm-link",
    async (req, res) => {
      const { board } = await planningCanvasForRequest(db, req, "edit");
      const sessionId = req.params.sessionId as string;
      const attendeeId = req.params.attendeeId as string;
      if (!UUID.test(sessionId) || !UUID.test(attendeeId)) throw notFound("Attendee not found");
      const parsed = linkPlanningCanvasAttendeeCrmSchema.safeParse(req.body ?? {});
      if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
      const updated = await svc.setAttendeeCrmLink({
        companyId: board.companyId,
        boardId: board.id,
        sessionId,
        attendeeId,
        userId: callerUserId(req),
        data: parsed.data,
      });
      if (!updated) throw notFound("Attendee not found");
      await logPlanningCanvasActivity(db, req, board, "planning_canvas.attendee_crm_linked", {
        sessionId,
        attendeeId,
        crmContactId: updated.crmContactId,
        crmCompanyId: updated.crmCompanyId,
        crmActivityId: updated.crmActivityId,
      });
      res.json(updated);
    },
  );

  // --- Screen + Voice Session Recordings (disk-streamed up to CANVAS_RECORDING_MAX_BYTES) ---

  router.post(
    "/companies/:companyId/planning-canvases/:boardId/sessions/:sessionId/recordings",
    async (req: Request, res: Response, next) => {
      try {
        const { board } = await planningCanvasForRequest(db, req, "edit");
        const sessionId = req.params.sessionId as string;
        if (!UUID.test(sessionId)) throw notFound("Session not found");
        const session = await svc.getSessionById(board.companyId, board.id, sessionId);
        if (!session) throw notFound("Session not found");

        await new Promise<void>((resolve, reject) => {
          recordingUpload.single("file")(req, res, (err) => {
            if (err) reject(err);
            else resolve();
          });
        });

        const file = (req as Request & { file?: { path: string; mimetype: string; originalname: string; size: number } }).file;
        if (!file) throw badRequest("Missing recording file field 'file'");

        try {
          const contentType = normalizeContentType(file.mimetype);
          if (!ALLOWED_RECORDING_TYPES.has(contentType)) {
            throw unprocessable(`Unsupported recording type: ${contentType}`);
          }
          const fileStat = await stat(file.path);
          if (fileStat.size <= 0) throw unprocessable("Recording file is empty");

          const sha256 = await sha256File(file.path);
          const stored = await storage.putFile({
            companyId: board.companyId,
            namespace: `assets/canvas-recordings/${board.id}`,
            originalFilename: file.originalname || `canvas-recording-${Date.now()}.webm`,
            contentType,
            body: createReadStream(file.path),
            byteSize: fileStat.size,
            sha256,
            sourceFile: file.path,
          });

          const actor = getActorInfo(req);
          const asset = await assetsSvc.create(board.companyId, {
            provider: stored.provider,
            objectKey: stored.objectKey,
            contentType: stored.contentType,
            byteSize: stored.byteSize,
            sha256: stored.sha256,
            originalFilename: stored.originalFilename,
            createdByAgentId: actor.agentId,
            createdByUserId: actor.actorType === "user" ? actor.actorId : req.actor.onBehalfOfUserId ?? null,
          });

          const rawDuration = typeof req.body?.durationMs === "string" ? Number(req.body.durationMs) : Number(req.body?.durationMs);
          const durationMs = Number.isFinite(rawDuration) && rawDuration >= 0 ? Math.round(rawDuration) : null;
          const title =
            typeof req.body?.title === "string" && req.body.title.trim().length > 0
              ? req.body.title.trim().slice(0, 200)
              : `${board.title} recording`;

          const recording = await svc.createRecording({
            companyId: board.companyId,
            sessionId: session.id,
            boardId: board.id,
            assetId: asset.id,
            title,
            mimeType: stored.contentType,
            byteSize: stored.byteSize,
            durationMs,
            recordedByUserId: callerUserId(req),
          });

          await logPlanningCanvasActivity(db, req, board, "planning_canvas.recording_saved", {
            sessionId: session.id,
            recordingId: recording.id,
            assetId: asset.id,
            byteSize: recording.byteSize,
            durationMs: recording.durationMs,
          });

          res.status(201).json(recording);
        } finally {
          await unlink(file.path).catch(() => undefined);
        }
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}

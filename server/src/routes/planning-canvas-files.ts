import { Router, type Request, type Response } from "express";
import multer from "multer";
import type { Db } from "@paperclipai/db";
import { badRequest, conflict, payloadTooLarge, unprocessable } from "../errors.js";
import {
  PLANNING_CANVAS_FILE_MAX_BYTES,
  PLANNING_CANVAS_FILE_TOO_LARGE,
  createPlanningCanvasFile,
  normalizePlanningCanvasFileType,
  planningCanvasFileType,
} from "../services/planning-canvas-files.js";
import type { StorageService } from "../storage/types.js";
import { getActorInfo } from "./authz.js";
import { logPlanningCanvasActivity, planningCanvasForRequest } from "./planning-canvases.js";

/** Control characters and path separators never reach a file card name. */
function fileName(raw: string | undefined) {
  const name = (raw ?? "").replace(/[\u0000-\u001f\u007f/\\]+/g, " ").trim().slice(0, 255);
  return name || "file";
}

/**
 * Board files (PAR-19767, plan D 13a). One multipart upload, field `file`.
 * Access is the board resolver at `edit` or more for every caller (people,
 * restricted members, agents as far as the resolver lets them); an unknown
 * board, another company or no access is the canvas 404 and stores nothing.
 * Partners and guests have no route here.
 */
export function planningCanvasFileRoutes(db: Db, storage: StorageService) {
  const router = Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: PLANNING_CANVAS_FILE_MAX_BYTES, files: 1 },
  });

  router.post("/companies/:companyId/planning-canvases/:boardId/files", async (req: Request, res: Response) => {
    const { board } = await planningCanvasForRequest(db, req, "edit");
    if (board.archivedAt) throw conflict("Planning canvas board is archived");
    try {
      await new Promise<void>((resolve, reject) => {
        upload.single("file")(req, res, (err: unknown) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          throw payloadTooLarge("File is larger than the 10 MB board file limit", {
            code: PLANNING_CANVAS_FILE_TOO_LARGE,
            limitBytes: PLANNING_CANVAS_FILE_MAX_BYTES,
          });
        }
        throw badRequest(err.message);
      }
      throw err;
    }
    const file = (req as Request & { file?: { mimetype: string; buffer: Buffer; originalname: string } }).file;
    if (!file) throw badRequest("Missing file field 'file'");
    if (file.buffer.length === 0) throw unprocessable("File is empty");
    const contentType = planningCanvasFileType(file.mimetype, file.buffer);
    if (!contentType) {
      throw unprocessable(`Unsupported board file type: ${normalizePlanningCanvasFileType(file.mimetype) || "unknown"}`);
    }

    const actor = getActorInfo(req);
    const name = fileName(file.originalname);
    const asset = await createPlanningCanvasFile(db, storage, {
      board,
      originalFilename: name,
      contentType,
      body: file.buffer,
      createdByAgentId: actor.agentId,
      createdByUserId: actor.actorType === "user" ? actor.actorId : req.actor.onBehalfOfUserId ?? null,
    });
    await logPlanningCanvasActivity(db, req, board, "planning_canvas.file_uploaded", {
      assetId: asset.id,
      contentType: asset.contentType,
      byteSize: asset.byteSize,
    });
    // The `file` node data shape (ids and facts, no URL), plus where to read it.
    res.status(201).json({
      assetId: asset.id,
      name,
      mime: asset.contentType,
      size: asset.byteSize,
      contentPath: `/api/assets/${asset.id}/content`,
    });
  });

  return router;
}

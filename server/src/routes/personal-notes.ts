import { Router } from "express";
import { eq } from "drizzle-orm";
import { companies, type Db } from "@paperclipai/db";
import {
  createPersonalNoteSchema,
  openDailyPersonalNoteSchema,
  recordPersonalNoteHandoffSchema,
  schedulePersonalNoteHandoffSchema,
  splitPersonalNoteChecklistSchema,
  updatePersonalNoteSchema,
} from "@paperclipai/shared";
import { badRequest, forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import { personalNoteService } from "../services/personal-notes.js";
import { canAgentAccessPersonalNoteForRun } from "../services/referenced-entity-context.js";
import { assertBoard, getActorInfo, hasCompanyAccess } from "./authz.js";

export function personalNoteRoutes(db: Db) {
  const router = Router();
  const svc = personalNoteService(db);

  async function assertPersonalNotesAccess(req: import("express").Request, companyId: string) {
    assertBoard(req);
    if (!req.actor.userId) throw forbidden("Board user access required");
    if (!hasCompanyAccess(req, companyId)) {
      throw forbidden("User does not have access to this company");
    }
    if (
      req.actor.source !== "local_implicit" &&
      !req.actor.isInstanceAdmin &&
      !req.actor.memberships?.some(
        (member) => member.companyId === companyId && member.status === "active",
      )
    ) {
      throw forbidden("User does not have active company access");
    }
    const company = await db.query.companies.findFirst({
      where: eq(companies.id, companyId),
      columns: { id: true },
    });
    if (!company) throw notFound("Company not found");
    return req.actor.userId;
  }

  router.use("/companies/:companyId/personal-notes", (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    next();
  });

  router.get("/companies/:companyId/personal-notes", async (req, res) => {
    const companyId = req.params.companyId as string;
    const userId = await assertPersonalNotesAccess(req, companyId);
    res.json(await svc.list(companyId, userId));
  });

  router.post(
    "/companies/:companyId/personal-notes",
    validate(createPersonalNoteSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const userId = await assertPersonalNotesAccess(req, companyId);
      const created = await svc.create(companyId, userId, req.body);
      res.status(201).json(created);
    },
  );

  router.post(
    "/companies/:companyId/personal-notes/daily",
    validate(openDailyPersonalNoteSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const userId = await assertPersonalNotesAccess(req, companyId);
      const note = await svc.openDaily(companyId, userId, req.body.date);
      res.json(note);
    },
  );

  router.get("/companies/:companyId/personal-notes/:noteId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const noteId = req.params.noteId as string;
    if (req.actor.type === "agent") {
      if (!req.actor.agentId || !hasCompanyAccess(req, companyId)) {
        throw notFound("Personal note not found");
      }
      const grant = await canAgentAccessPersonalNoteForRun(db, {
        companyId,
        noteId,
        agentId: req.actor.agentId,
        runId: req.actor.runId,
      });
      if (!grant.allowed) throw notFound("Personal note not found");
      res.json(await svc.getById(companyId, grant.ownerUserId, noteId));
      return;
    }
    const userId = await assertPersonalNotesAccess(req, companyId);
    res.json(await svc.getById(companyId, userId, noteId));
  });

  router.patch(
    "/companies/:companyId/personal-notes/:noteId",
    validate(updatePersonalNoteSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const noteId = req.params.noteId as string;
      if (req.actor.type === "agent") {
        if (!req.actor.agentId || !hasCompanyAccess(req, companyId)) {
          throw notFound("Personal note not found");
        }
        const grant = await canAgentAccessPersonalNoteForRun(db, {
          companyId,
          noteId,
          agentId: req.actor.agentId,
          runId: req.actor.runId,
        });
        if (!grant.allowed) throw notFound("Personal note not found");
        const allowedPatch: Record<string, unknown> = {};
        for (const key of ["title", "body", "tags", "color", "pinned"] as const) {
          if (req.body[key] !== undefined) allowedPatch[key] = req.body[key];
        }
        if (Object.keys(allowedPatch).length === 0) {
          throw badRequest("Agents may only update title, body, tags, color, or pinned on a referenced personal note");
        }
        const updated = await svc.update(companyId, grant.ownerUserId, noteId, allowedPatch);
        const actor = getActorInfo(req);
        await logActivity(db, {
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "personal_note.updated",
          entityType: "personal_note",
          entityId: noteId,
          details: { issueId: grant.issueId, fields: Object.keys(allowedPatch) },
        });
        res.json(updated);
        return;
      }
      const userId = await assertPersonalNotesAccess(req, companyId);
      res.json(await svc.update(companyId, userId, noteId, req.body));
    },
  );

  router.delete("/companies/:companyId/personal-notes/:noteId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const noteId = req.params.noteId as string;
    const userId = await assertPersonalNotesAccess(req, companyId);
    res.json(await svc.remove(companyId, userId, noteId));
  });

  router.post(
    "/companies/:companyId/personal-notes/:noteId/schedule-handoff",
    validate(schedulePersonalNoteHandoffSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const noteId = req.params.noteId as string;
      const userId = await assertPersonalNotesAccess(req, companyId);
      res.json(await svc.scheduleHandoff(companyId, userId, noteId, req.body));
    },
  );

  router.delete(
    "/companies/:companyId/personal-notes/:noteId/schedule-handoff",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const noteId = req.params.noteId as string;
      const userId = await assertPersonalNotesAccess(req, companyId);
      res.json(await svc.cancelScheduledHandoff(companyId, userId, noteId));
    },
  );

  router.post(
    "/companies/:companyId/personal-notes/:noteId/dispatch-now",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const noteId = req.params.noteId as string;
      const userId = await assertPersonalNotesAccess(req, companyId);
      res.json(await svc.dispatchNow(companyId, userId, noteId));
    },
  );

  router.post(
    "/companies/:companyId/personal-notes/:noteId/record-handoff",
    validate(recordPersonalNoteHandoffSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const noteId = req.params.noteId as string;
      const userId = await assertPersonalNotesAccess(req, companyId);
      res.json(
        await svc.recordHandoff(
          companyId,
          userId,
          noteId,
          req.body.issueId,
          req.body.sourceLine ?? null,
        ),
      );
    },
  );

  router.post(
    "/companies/:companyId/personal-notes/:noteId/split-tasks",
    validate(splitPersonalNoteChecklistSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const noteId = req.params.noteId as string;
      const userId = await assertPersonalNotesAccess(req, companyId);
      res.json(await svc.splitChecklistToTasks(companyId, userId, noteId, req.body));
    },
  );

  return router;
}

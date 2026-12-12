import { Router } from "express";
import type { Request } from "express";
import type { Db } from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "../services/activity-log.js";
import { takeOverTaskPeople } from "../services/issue-access-people.js";
import { issueService } from "../services/issues.js";
import { assertAuthenticated, assertCompanyOwner, getAccessibleResource, getActorInfo } from "./authz.js";

/** Sources of a person signed in to the board; never an agent, a board key or an MCP token. */
const SIGNED_IN_SOURCES = new Set(["session", "cloud_tenant", "local_implicit"]);

function assertSignedInPerson(req: Request): string {
  assertAuthenticated(req);
  const userId = req.actor.type === "board" ? req.actor.userId?.trim() : undefined;
  if (req.actor.type !== "board" || !userId || !SIGNED_IN_SOURCES.has(req.actor.source ?? "")) {
    throw forbidden("Only a signed-in owner can take a task over");
  }
  return userId;
}

/**
 * Owner take-over (PAR-16697 plan rev 4, "Target design" 5, stage 2; D2). A
 * signed-in owner of the task's company removes the people who are not owners,
 * and the unproven write rows, from the task and its open subtasks, and one
 * `issue.access_taken_over` activity entry is written per task, in the same
 * transaction. A member who acts on the task afterwards is on the list again.
 * The task's inherited identity context of a removed person is cleared too
 * (PAR-18224), so the next wake does not put him back.
 */
export function issueAccessTakeOverRoutes(db: Db) {
  const router = Router();
  const issuesSvc = issueService(db);

  router.post("/issues/:id/access-people/take-over", async (req, res) => {
    const userId = assertSignedInPerson(req);
    const issue = await getAccessibleResource(req, res, issuesSvc.getById(req.params.id as string), "Issue not found");
    if (!issue) return;
    assertCompanyOwner(req, issue.companyId);

    const actor = getActorInfo(req);
    const publications: ActivityPublication[] = [];
    const tasks = await db.transaction(async (tx) => {
      const results = await takeOverTaskPeople(tx as unknown as Db, {
        companyId: issue.companyId, issueId: issue.id, removedByUserId: userId,
      });
      for (const result of results) {
        await logActivity(tx as unknown as Db, {
          companyId: issue.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "issue.access_taken_over",
          entityType: "issue",
          entityId: result.issueId,
          issueId: result.issueId,
          details: {
            rootIssueId: issue.id,
            removedUserIds: result.removedUserIds,
            removedUnprovenWrites: result.removedUnprovenWrites,
            clearedIdentityContexts: result.clearedIdentityContexts,
          },
        }, publications);
      }
      return results;
    });
    for (const publication of publications) {
      try {
        publishActivity(publication);
      } catch (error) {
        logger.error({ err: error, companyId: publication.companyId }, "failed to publish task take-over activity");
      }
    }
    res.json({ issueId: issue.id, tasks });
  });

  return router;
}

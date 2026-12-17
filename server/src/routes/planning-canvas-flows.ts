import { Router, type Request } from "express";
import { eq } from "drizzle-orm";
import { companies, type Db } from "@paperclipai/db";
import { PLANNING_CANVAS_FLOW_ERROR_CODES as CODES, planningCanvasFlowRunSchema, planningCanvasItemKeySchema } from "@paperclipai/shared";
import { HttpError, badRequest } from "../errors.js";
import { restrictedTaskBody } from "../services/member-restriction/body-allowlist.js";
import { assertPlanningCanvasBoardWritable, type PlanningCanvasCommentsDeps } from "../services/planning-canvas-comments.js";
import { planningCanvasFlowsService } from "../services/planning-canvas-flows.js";
import { planningCanvasFlowsOn } from "../services/planning-canvas-switches.js";
import { assertCompanyAccess, hasCompanyAccess } from "./authz.js";
import { assertCanAssignTasks } from "./task-assignment-guard.js";
import { logPlanningCanvasActivity, planningCanvasForRequest, planningCanvasNotFound } from "./planning-canvases.js";

/**
 * Flow runs (plan PAR-14257 C "Flows", D 6; PAR-20550). Modelled on the board
 * chat route.
 *
 * `POST .../planning-canvases/:boardId/flows/:itemKey/run` needs `edit` (Q&A
 * 8). Order: the board (a denied board answers the unknown-id bytes), then
 * the caller (agents and board callers with no person are refused), then the
 * switch `PLANNING_CANVAS_FLOWS`, then an archived board. The runner is the
 * signed-in person only.
 *
 * `GET .../flows/:itemKey/runs` needs `view` and lists only the run issues the
 * caller may read. Cost per run: `GET /issues/:id/cost-summary`.
 */

function assertPersonPresent(req: Request) {
  if (req.actor.type === "board" && !req.actor.userId?.trim()) {
    throw new HttpError(403, "Running a flow needs a signed-in person", { code: CODES.personRequired });
  }
}

function runnerOf(req: Request) {
  if (req.actor.type === "agent") throw new HttpError(403, "Agents do not run flows", { code: CODES.agentCaller });
  const userId = req.actor.type === "board" ? req.actor.userId?.trim() : "";
  if (!userId) throw new HttpError(403, "Running a flow needs a signed-in person", { code: CODES.personRequired });
  return userId;
}

function itemKeyOf(req: Request) {
  const parsed = planningCanvasItemKeySchema.safeParse(req.params.itemKey);
  if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
  return parsed.data;
}

export function planningCanvasFlowRoutes(db: Db, deps: PlanningCanvasCommentsDeps = {}) {
  const router = Router();
  const svc = planningCanvasFlowsService(db, deps);

  router.post("/companies/:companyId/planning-canvases/:boardId/flows/:itemKey/run", async (req, res) => {
    assertPersonPresent(req);
    const { board } = await planningCanvasForRequest(db, req, "edit");
    const runnerUserId = runnerOf(req);
    if (!planningCanvasFlowsOn()) throw new HttpError(403, "Flows are switched off", { code: CODES.disabled });
    assertPlanningCanvasBoardWritable(board);
    const itemKey = itemKeyOf(req);
    const parsed = planningCanvasFlowRunSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Validation error", parsed.error.issues);
    const [company] = await db.select({ issuePrefix: companies.issuePrefix }).from(companies).where(eq(companies.id, board.companyId));
    if (!company) throw planningCanvasNotFound();
    const result = await svc.run(
      {
        board,
        itemKey,
        runnerUserId,
        runner: req.actor,
        issuePrefix: company.issuePrefix,
        // The guards of `POST /companies/:companyId/issues` on the run issue body (as chat).
        guard: async (body) => {
          // Existence-oracle gate (authz-existence-oracle-guard): planningCanvasForRequest already 404s non-members.
          if (!hasCompanyAccess(req, board.companyId)) throw planningCanvasNotFound();
          assertCompanyAccess(req, board.companyId);
          await restrictedTaskBody(db, req, board.companyId, "createIssue", body, null);
          await assertCanAssignTasks(db, req, board.companyId, {
            projectId: typeof body.projectId === "string" ? body.projectId : null,
            assigneeAgentId: typeof body.assigneeAgentId === "string" ? body.assigneeAgentId : null,
          });
        },
      },
      parsed.data,
    );
    if (!result.repeat) {
      // Ids only: no step text, and no run issue id of a personal board in the board's activity.
      await logPlanningCanvasActivity(db, req, board, "planning_canvas.flow_run", { itemKey, agentId: result.agentId });
    }
    res.status(result.repeat ? 200 : 201).json(result);
  });

  router.get("/companies/:companyId/planning-canvases/:boardId/flows/:itemKey/runs", async (req, res) => {
    const { board } = await planningCanvasForRequest(db, req, "view");
    const itemKey = itemKeyOf(req);
    res.json({ runs: await svc.listRuns(board, itemKey, req.actor) });
  });

  return router;
}

import { planningCanvasFlowRunSchema } from "@paperclipai/shared";
import type { PlanningCanvasOpenApiRoute } from "./core.js";

const FLOW = "/api/companies/{companyId}/planning-canvases/{boardId}/flows/{itemKey}";
const tags = ["planning-canvases"];

/** OpenAPI entries of `routes/planning-canvas-flows.ts` (6 Flows, PAR-20550). */
export const PLANNING_CANVAS_FLOWS_OPENAPI_ROUTES: PlanningCanvasOpenApiRoute[] = [
  {
    method: "post",
    path: `${FLOW}/run`,
    tags,
    summary: "Run a flow node: create a run issue for its agent and wake it for the runner",
    description:
      "Needs edit access and a signed-in person; agents are refused (`canvas_flow_agent_caller`). Off unless " +
      "`PLANNING_CANVAS_FLOWS` is on (`canvas_flow_disabled`, 403). `baseVersion` is the node version the runner confirmed: " +
      "when the flow's steps or agent changed after it, the answer is 409 `flow_changed` and nothing is written. The agent is " +
      "the node's; the body's `agentId` is used only when the node names none (`canvas_flow_agent_required`, 422). The " +
      "agent's run for the runner must get edit on the board (`canvas_agent_no_access`, `canvas_agent_read_only`). The run is " +
      "an issue with origin `planning_canvas_flow` and origin id `<boardId>:<itemKey>`, created by the runner and holding only " +
      "the confirmed steps and a board link: in the board's project, open on a company board, private on a personal board. " +
      "5 runs per person and 10 per board per hour (`canvas_flow_rate_limited`, 429). A repeat `clientRequestId` answers 200 " +
      "with `repeat: true` and the same issue.",
    body: planningCanvasFlowRunSchema,
  },
  {
    method: "get",
    path: `${FLOW}/runs`,
    tags,
    summary: "List a flow node's runs the caller may read",
    description:
      "Needs view access. Returns `{ runs }`, newest first (at most 50): `issueId`, `identifier`, `status`, `runnerUserId`, " +
      "`createdAt`. Only run issues the caller passes issue read on; a private run of someone else's personal board is not " +
      "listed. Cost of one run: `GET /api/issues/{issueId}/cost-summary` (a readout, not a cap).",
  },
];

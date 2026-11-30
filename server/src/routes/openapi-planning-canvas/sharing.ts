import { updatePlanningCanvasSharingSchema } from "@paperclipai/shared";
import type { PlanningCanvasOpenApiRoute } from "./core.js";

const BOARD = "/api/companies/{companyId}/planning-canvases/{boardId}";

/** OpenAPI entries of `routes/planning-canvas-sharing.ts`. C3 registers the paths; C3b writes the full descriptions. */
export const PLANNING_CANVAS_SHARING_OPENAPI_ROUTES: PlanningCanvasOpenApiRoute[] = [
  {
    method: "patch",
    path: `${BOARD}/sharing`,
    tags: ["planning-canvases"],
    summary: "Change who can open a planning canvas board",
    description: "Sets `scope` (personal, project, company), `projectId` for project scope, and `memberAccess` (edit, comment, view). Leaving personal needs an explicit `memberAccess`. Needs admin access.",
    body: updatePlanningCanvasSharingSchema,
  },
  {
    method: "get",
    path: `${BOARD}/agent-grants`,
    tags: ["planning-canvases"],
    summary: "List the agent grants of a personal planning canvas board",
    description: "An agent gets access to a personal board only through a grant tied to an issue (mention, handoff or board chat) made by the board owner. No route accepts a grant in its body. Owner only.",
  },
  {
    method: "delete",
    path: `${BOARD}/agent-grants/{grantId}`,
    tags: ["planning-canvases"],
    summary: "Revoke one agent grant of a planning canvas board",
    description: "Revokes the grant; the agent loses access to the personal board at once. Owner only.",
  },
  {
    method: "post",
    path: `${BOARD}/agent-grants/{grantId}/allow`,
    tags: ["planning-canvases"],
    summary: "Allow an agent again on a personal planning canvas board",
    description:
      "Clears the revoke of one grant, so the agent can open the board again while the grant's issue is open. " +
      "A revoked board chat grant stays revoked until this is called. Only the board owner, signed in as himself, " +
      "with agent grants switched on (`canvas_agent_grant_owner_session_only`).",
  },
];

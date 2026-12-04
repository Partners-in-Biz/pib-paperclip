import { putPlanningCanvasPartnerShareSchema, updatePlanningCanvasSharingSchema } from "@paperclipai/shared";
import type { PlanningCanvasOpenApiRoute } from "./core.js";

const COMPANY = "/api/companies/{companyId}/planning-canvases";
const BOARD = `${COMPANY}/{boardId}`;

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
  // M5 (PAR-16414): direct sharing with a linked partner company.
  {
    method: "get",
    path: `${COMPANY}/shared-with-us`,
    tags: ["planning-canvases"],
    summary: "List the canvases linked partner companies shared with this company",
    description:
      "For a signed-in, active, unrestricted member of the company: boards of other companies shared directly with it " +
      "through an active Partners link. A restricted member gets an empty list. Each entry names the host company and the access level.",
  },
  {
    method: "get",
    path: `${BOARD}/partner-shares`,
    tags: ["planning-canvases"],
    summary: "List the partner shares of a planning canvas board",
    description:
      "The board's direct shares with linked partner companies (active and revoked; `linkActive` is false when the link ended) " +
      "and the active partner companies it could be shared with. Needs admin access on the board.",
  },
  {
    method: "put",
    path: `${BOARD}/partner-shares/{partnerCompanyId}`,
    tags: ["planning-canvases"],
    summary: "Share a planning canvas board with a linked partner company",
    description:
      "Creates, updates or re-activates the share with `access` (view, comment, edit). Needs an active Partners link with the company (else 422). " +
      "Widening (a new share or a higher level) is the board owner's alone, signed in as a person; agents cannot share. " +
      "Partners read the board redacted and cannot write in this release.",
    body: putPlanningCanvasPartnerShareSchema,
  },
  {
    method: "delete",
    path: `${BOARD}/partner-shares/{partnerCompanyId}`,
    tags: ["planning-canvases"],
    summary: "Revoke the share of a planning canvas board with a partner company",
    description: "The partner loses access on its next request. Needs admin access on the board.",
  },
];

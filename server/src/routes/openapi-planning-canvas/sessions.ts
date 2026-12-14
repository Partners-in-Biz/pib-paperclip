import {
  createPlanningCanvasInviteLinkSchema,
  endPlanningCanvasSessionSchema,
  linkPlanningCanvasAttendeeCrmSchema,
  startPlanningCanvasSessionSchema,
} from "@paperclipai/shared";
import type { PlanningCanvasOpenApiRoute } from "./core.js";

const BOARD = "/api/companies/{companyId}/planning-canvases/{boardId}";
const tags = ["planning-canvases"];

/**
 * OpenAPI entries of `routes/planning-canvas-sessions.ts` (live sessions, PAR-19799). The guest side
 * (`routes/planning-canvas-guest.ts`, `/api/canvas-guest`) uses its own per-session guest token and is
 * left out of this document on purpose (see `openapi-routes.test.ts`).
 */
export const PLANNING_CANVAS_SESSIONS_OPENAPI_ROUTES: PlanningCanvasOpenApiRoute[] = [
  {
    method: "get",
    path: `${BOARD}/ice-servers`,
    tags,
    summary: "WebRTC ICE servers for a planning canvas voice or screen session",
    description: "Default STUN plus the operator's TURN servers, if set. Needs view access; a person of a linked partner company with a direct share may read it too.",
  },
  {
    method: "get",
    path: `${BOARD}/invite-links`,
    tags,
    summary: "List the guest invite links of a planning canvas board",
    description: "Active and revoked links that let an outside guest join the board's live session. Needs admin access.",
  },
  {
    method: "post",
    path: `${BOARD}/invite-links`,
    tags,
    summary: "Create a guest invite link for a planning canvas board",
    description:
      "Only a signed-in person with admin access. `access` (view, comment, edit) caps what the guest may do; guests read the board redacted. " +
      "`expiresInHours` sets a lifetime; omitted, the link lasts until revoked. The answer carries the token once.",
    body: createPlanningCanvasInviteLinkSchema,
  },
  {
    method: "delete",
    path: `${BOARD}/invite-links/{linkId}`,
    tags,
    summary: "Revoke a guest invite link of a planning canvas board",
    description: "Guests who joined through the link lose access at once. Needs admin access.",
  },
  {
    method: "get",
    path: `${BOARD}/sessions`,
    tags,
    summary: "List the live sessions of a planning canvas board",
    description: "Each session with its attendees (people and guests, with any CRM link) and its recordings. Needs view access.",
  },
  {
    method: "post",
    path: `${BOARD}/sessions`,
    tags,
    summary: "Start (or join) the live session of a planning canvas board",
    description: "Returns the board's active session, starting one if none runs. Needs edit access.",
    body: startPlanningCanvasSessionSchema,
  },
  {
    method: "post",
    path: `${BOARD}/sessions/{sessionId}/end`,
    tags,
    summary: "End a live session of a planning canvas board",
    description: "Ends the session with an optional `summary`. Needs edit access.",
    body: endPlanningCanvasSessionSchema,
  },
  {
    method: "patch",
    path: `${BOARD}/sessions/{sessionId}/attendees/{attendeeId}/crm-link`,
    tags,
    summary: "Link a session attendee to a CRM contact, company or activity",
    description: "Stores the CRM ids and names given on the attendee; reads nothing from the CRM. Needs edit access.",
    body: linkPlanningCanvasAttendeeCrmSchema,
  },
  {
    method: "post",
    path: `${BOARD}/sessions/{sessionId}/recordings`,
    tags,
    summary: "Save a screen or voice recording of a planning canvas session",
    description:
      "Multipart upload: field `file` (video/webm, video/mp4, audio/webm or video/x-matroska; size capped by the server), optional " +
      "`title` and `durationMs`. Stored as a company asset and listed on the session. Needs edit access.",
  },
];

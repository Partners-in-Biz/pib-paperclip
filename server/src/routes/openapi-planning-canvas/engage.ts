import {
  createPlanningCanvasEngageSessionSchema,
  planningCanvasEngageAnswerSchema,
  planningCanvasReactionSchema,
} from "@paperclipai/shared";
import type { PlanningCanvasOpenApiRoute } from "./core.js";

const ENGAGE = "/api/companies/{companyId}/planning-canvases/{boardId}/engage";
const tags = ["planning-canvases"];
const GATE =
  "Signed-in people only: agent keys and run tokens get 403 (`canvas_engage_agent_caller`), a board caller naming a run id " +
  "gets 403 (`canvas_engage_person_required`), guest tokens 401. Off unless `PLANNING_CANVAS_ENGAGE` is on " +
  "(`canvas_engage_disabled`, 403).";

/** OpenAPI entries of `routes/planning-canvas-engage.ts` (15a Engage, PAR-21337). */
export const PLANNING_CANVAS_ENGAGE_OPENAPI_ROUTES: PlanningCanvasOpenApiRoute[] = [
  {
    method: "post",
    path: `${ENGAGE}/sessions`,
    tags,
    summary: "Start an engage session on a poll node",
    description:
      `Needs edit access. ${GATE} The config (mode, anonymous, question, options, maxVotes, scaleMax) is a snapshot and never ` +
      "changes; only close does. Vote options are live item keys of the board. At most 20 open sessions per board and one " +
      "per item (409).",
    body: createPlanningCanvasEngageSessionSchema,
  },
  {
    method: "post",
    path: `${ENGAGE}/sessions/{sessionId}/close`,
    tags,
    summary: "Close an engage session",
    description: `Needs edit access. ${GATE} After close returns, no answer changes.`,
  },
  {
    method: "post",
    path: `${ENGAGE}/sessions/{sessionId}/answer`,
    tags,
    summary: "Answer, or change the answer, while the session is open",
    description:
      `Needs comment access. ${GATE} One answer per person per session; a second call replaces it (201 first, 200 after). ` +
      "Validated against the session: vote = up to maxVotes distinct option ids, poll = one option id, scale = 1..scaleMax, " +
      "ranking = every option id once, wordcloud = text of at most 40 characters. A closed session is 409.",
    body: planningCanvasEngageAnswerSchema,
  },
  {
    method: "get",
    path: `${ENGAGE}/sessions/{sessionId}/results`,
    tags,
    summary: "Read an engage session's results",
    description:
      `Needs view access. ${GATE} Counts, average, Borda points or word frequency, plus the caller's own answer as \`mine\` ` +
      "(`Cache-Control: private, no-store`). An anonymous open session with fewer than 3 answers returns only `answerCount`. " +
      "Names are returned only for named sessions. Never returns voter keys.",
  },
  { method: "get", path: `${ENGAGE}/reactions`, tags, summary: "List emoji reactions with who reacted", description: `Needs view access. ${GATE}` },
  {
    method: "post",
    path: `${ENGAGE}/reactions`,
    tags,
    summary: "Add an emoji reaction to a board item",
    description: `Needs comment access. ${GATE} One of 8 fixed emoji; the item must exist (404); at most 200 per person per board (409).`,
    body: planningCanvasReactionSchema,
  },
  {
    method: "delete",
    path: `${ENGAGE}/reactions`,
    tags,
    summary: "Remove your emoji reaction from a board item",
    description: `Needs comment access. ${GATE}`,
    body: planningCanvasReactionSchema,
  },
];

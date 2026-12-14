import {
  createPlanningCanvasTemplateSchema,
  planningCanvasFromTemplateSchema,
  planningCanvasTemplateListQuerySchema,
  updatePlanningCanvasTemplateSchema,
} from "@paperclipai/shared";
import type { PlanningCanvasOpenApiRoute } from "./core.js";

const COMPANY = "/api/companies/{companyId}/planning-canvases";
const TEMPLATE = `${COMPANY}/templates/{templateId}`;
const tags = ["planning-canvases"];
const WHO =
  "Signed-in people only (agents get 403). A personal template is visible to its owner only; anyone else, company admins " +
  "included, gets 404. A company template is visible to members who are not restricted; only a company owner or admin " +
  "who is not restricted creates, edits or archives one (403 for other members).";

/** OpenAPI entries of `routes/planning-canvas-templates.ts` (7a templates, PAR-19772). */
export const PLANNING_CANVAS_TEMPLATES_OPENAPI_ROUTES: PlanningCanvasOpenApiRoute[] = [
  {
    method: "get",
    path: `${COMPANY}/templates`,
    tags,
    summary: "List the planning canvas templates the caller can use",
    description: `${WHO} Returns \`{ templates }\`: the caller's personal templates and the company templates, without items. Archived templates are not listed.`,
    query: planningCanvasTemplateListQuerySchema,
  },
  {
    method: "get",
    path: TEMPLATE,
    tags,
    summary: "Read one planning canvas template with its items",
    description: `${WHO} An archived template is 404.`,
  },
  {
    method: "patch",
    path: TEMPLATE,
    tags,
    summary: "Rename a planning canvas template or change its description or tags",
    description: `${WHO} Viewers cannot write. The items never change.`,
    body: updatePlanningCanvasTemplateSchema,
  },
  {
    method: "post",
    path: `${TEMPLATE}/archive`,
    tags,
    summary: "Archive a planning canvas template",
    description: `${WHO} Archived templates are not listed and cannot be used. Archiving twice is a no-op.`,
  },
  {
    method: "post",
    path: `${COMPANY}/{boardId}/templates`,
    tags,
    summary: "Save a planning canvas board, or one frame of it, as a template",
    description:
      `${WHO} Needs view access to the board (an unknown board or one the caller cannot open is 404). With \`frameKey\`: ` +
      "the frame and the nodes whose centre lies inside it. Issue, agent, project and goal cards, files and embeds become " +
      "text cards; connector tables lose their source and rows; kanban and timeline queries lose their ids; web links lose " +
      "their preview; issue links, note ids and refs are dropped; connectors and charts follow new keys and are dropped when " +
      "their other end is not saved. Comments, chat, grants and shares are never copied. A company template cannot come from " +
      "a project board (422 `canvas_template_project_board`); over 10 MB of items is 422 `canvas_template_too_large`. " +
      "Answers 201 with the template.",
    body: createPlanningCanvasTemplateSchema,
  },
  {
    method: "post",
    path: `${COMPANY}/from-template`,
    tags,
    summary: "Create a planning canvas board from a template",
    description:
      "The same rights as from-blueprint: a signed-in person who is an active, non-viewer member and can see the template. " +
      "Creates a personal board owned by the caller; every item gets a new key and passes the normal item validator. " +
      "`idempotencyKey` is required: a second call by the same caller returns the same board (`replayed: true`, 200).",
    body: planningCanvasFromTemplateSchema,
  },
];

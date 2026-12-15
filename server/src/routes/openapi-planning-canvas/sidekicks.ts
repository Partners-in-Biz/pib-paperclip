import { createPlanningCanvasSidekickSchema, updatePlanningCanvasSidekickSchema } from "@paperclipai/shared";
import type { PlanningCanvasOpenApiRoute } from "./core.js";

const COMPANY = "/api/companies/{companyId}/planning-canvases";
const SIDEKICK = `${COMPANY}/sidekicks/{sidekickId}`;
const tags = ["planning-canvases"];
const WHO =
  "Signed-in people only (agents get 403). Every member reads the list, restricted members included. Only a company owner " +
  "or admin who is not restricted creates, edits or archives a preset (403 for other members).";

/** OpenAPI entries of `routes/planning-canvas-sidekicks.ts` (17 Sidekicks, PAR-19775). Chat takes `sidekickId`. */
export const PLANNING_CANVAS_SIDEKICKS_OPENAPI_ROUTES: PlanningCanvasOpenApiRoute[] = [
  {
    method: "get",
    path: `${COMPANY}/sidekicks`,
    tags,
    summary: "List the Sidekicks: built-in presets and the company's presets",
    description: `${WHO} Returns \`{ sidekicks }\`: the built-ins (planner, researcher, diagrammer, pm; \`builtIn: true\`, no row) then the company's presets that are not archived. A Sidekick never changes the agent, the access or the credentials.`,
  },
  {
    method: "post",
    path: `${COMPANY}/sidekicks`,
    tags,
    summary: "Create a company Sidekick preset",
    description: `${WHO} Name up to 60 characters on one line (a line break is 422 \`canvas_sidekick_invalid_name\`), instruction up to 2,000, icon and default format from fixed lists. Answers 201.`,
    body: createPlanningCanvasSidekickSchema,
  },
  {
    method: "patch",
    path: SIDEKICK,
    tags,
    summary: "Edit a company Sidekick preset",
    description: `${WHO} A built-in, another company's preset or an archived one is 404.`,
    body: updatePlanningCanvasSidekickSchema,
  },
  {
    method: "post",
    path: `${SIDEKICK}/archive`,
    tags,
    summary: "Archive a company Sidekick preset",
    description: `${WHO} Archived presets are not listed and chat refuses them (422). Archiving twice is a no-op.`,
  },
];

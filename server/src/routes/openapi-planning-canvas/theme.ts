import type { PlanningCanvasOpenApiRoute } from "./core.js";
import { planningCanvasThemeSchema } from "@paperclipai/shared";

const tags = ["planning-canvases"];
const BOARD_THEME = "/api/companies/{companyId}/planning-canvases/{boardId}/theme";
const PALETTE = "/api/companies/{companyId}/planning-canvas-palette";
const RULES =
  "Body is strict: `colors` keys only yellow, amber, blue, emerald, rose, violet, slate with values `#rrggbb` (lower-cased on save); `fonts.heading` and `fonts.body` from inter, merriweather, poppins, caveat; at most 2 KB. Anything else is 400. An empty theme clears it.";

/** OpenAPI entries of `routes/planning-canvas-theme.ts` (wave 4 8a, PAR-21340). */
export const PLANNING_CANVAS_THEME_OPENAPI_ROUTES: PlanningCanvasOpenApiRoute[] = [
  {
    method: "put",
    path: BOARD_THEME,
    tags,
    summary: "Set the theme of a planning canvas board",
    description: `Needs edit access on the board (people and agents, through the access resolver). ${RULES} Optional header \`x-canvas-theme-source\`: \`settings\` (default) or \`plugin:<pluginKey>\`; a plugin must be ready and declare \`canvas.theme.write\` (403 otherwise). Writes an activity row and sends a \`theme.changed\` board event. Answers \`{ theme, palette }\`.`,
    body: planningCanvasThemeSchema,
  },
  {
    method: "delete",
    path: BOARD_THEME,
    tags,
    summary: "Reset a planning canvas board to the default theme",
    description: "Needs edit access on the board. Clears the board theme, so the company palette (else the built-in look) applies. Writes an activity row.",
  },
  {
    method: "get",
    path: PALETTE,
    tags,
    summary: "Read the company planning canvas palette",
    description: "Any company member. Answers `{ theme }`, null when none is set.",
  },
  {
    method: "put",
    path: PALETTE,
    tags,
    summary: "Set the company planning canvas palette",
    description: `Signed-in company owner or admin who is not restricted (403 otherwise; agents are refused). ${RULES} Writes an activity row.`,
    body: planningCanvasThemeSchema,
  },
];

import type { PlanningCanvasOpenApiRoute } from "./core.js";

const BOARD = "/api/companies/{companyId}/planning-canvases/{boardId}";
const tags = ["planning-canvases"];

/** OpenAPI entries of `routes/planning-canvas-files.ts` (13a board files, PAR-19767). */
export const PLANNING_CANVAS_FILES_OPENAPI_ROUTES: PlanningCanvasOpenApiRoute[] = [
  {
    method: "post",
    path: `${BOARD}/files`,
    tags,
    summary: "Upload a file to a planning canvas board",
    description:
      "Multipart upload with one `file` field. Needs edit access to the board; an unknown board, another company's " +
      "board or one the caller cannot open is 404 and stores nothing; an archived board is 409. Allowed: PNG, JPEG, " +
      "WebP, GIF, PDF, Word/Excel/PowerPoint (OOXML and legacy), CSV and plain text; images, PDF and office files must " +
      "match their file signature. HTML, SVG and anything else is 422. At most 10 MB a file (413 " +
      "`canvas_file_too_large`) and 200 MB a board (413 `canvas_board_storage_full`). Answers 201 " +
      "`{ assetId, name, mime, size, contentPath }`: put `assetId`, `name`, `mime` and `size` in a `file` node's " +
      "`data` with POST .../ops. The ops refuse a `file` node whose `assetId` is not a file of this board " +
      "(`file_asset_not_allowed`). The content is read at `contentPath` by anyone with view access to the board.",
  },
];

/**
 * Board-bound plugin actions (PAR-21341, plan PAR-14257 D 8a, Q-9). A `canvasPanel` slot lists
 * action keys in `boardActions`. For those keys the core action route, not the plugin:
 * - answers signed-in people only (agent keys, run tokens and restricted members get 403);
 * - resolves `params.boardScope.boardId` as the caller through the board resolver, so an unknown
 *   board, a board the caller cannot read and another company's board give one 404;
 * - needs `edit`, and hands the worker the board it resolved in `actorContext.canvasBoard`.
 * The browser's `boardScope` never reaches the worker.
 */

/** 403 code for a board action called by anyone but a signed-in, unrestricted person. */
export const CANVAS_BOARD_ACTION_PERSON_ONLY_CODE = "CANVAS_BOARD_ACTION_PERSON_ONLY";

/** The board core resolved for a board action, as the worker receives it. */
export interface CanvasBoardActionBoard {
  id: string;
  scope: "personal" | "company" | "project";
  /** The board's project, for a project board only; null otherwise. */
  projectId: string | null;
  access: "edit" | "admin";
}

/** The one hex rule for theme colours: `#rrggbb`, lower case. Core's theme schema uses it too. */
export const PLANNING_CANVAS_THEME_HEX_PATTERN = /^#[0-9a-f]{6}$/;

/** A theme colour lower-cased (as core's theme gate does), or null when it is not `#rrggbb`. Never throws. */
export function planningCanvasThemeHex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const lowered = value.toLowerCase();
  return PLANNING_CANVAS_THEME_HEX_PATTERN.test(lowered) ? lowered : null;
}

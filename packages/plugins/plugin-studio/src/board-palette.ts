/**
 * The board's client palette (PAR-21341; plan PAR-14257 D 8a, Q-9, Q-10). A board panel reads the brand colours of
 * the board's client and the person applies them as the board theme through core.
 *
 * The board comes only from core: the action is listed in the panel slot's `boardActions`, so core resolves the
 * board as the caller at edit level and passes it in `actorContext.canvasBoard`. Nothing in the params is read: a
 * client or a project the browser sends is ignored. A company or personal board has no client here, and there is no
 * fallback to a default, last-used or picked client. Colours pass the shared theme hex rule; anything else is
 * dropped, so a value like `red;}x{` never reaches `setBoardTheme`. No fonts until plan 8b.
 */
import { planningCanvasThemeHex, type CanvasBoardActionBoard, type PluginContext, type PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import type { CrmClient } from "@partnersinbiz/pib-plugin-kit";
import { brandKitFor, type BrandKitReader, type BrandKitView } from "./brand-kit.js";
import { StudioError } from "./errors.js";
import { projectClientStrict, type ResolvedScope } from "./scope.js";

export const BOARD_BRAND_PALETTE_ACTION = "board-brand-palette";

/** The three brand-kit colours, each `#rrggbb` or null. */
export interface BrandPaletteColors {
  primaryColor: string | null;
  secondaryColor: string | null;
  accentColor: string | null;
}

export interface BoardBrandPalette {
  /** `no_client`: company or personal board, or a project with no client. `empty`: the kit has no valid colour. */
  status: "ok" | "no_client" | "empty";
  clientName: string | null;
  colors: BrandPaletteColors;
}

const NONE: BrandPaletteColors = { primaryColor: null, secondaryColor: null, accentColor: null };

export interface BoardPaletteDeps {
  projectClient?: (ctx: PluginContext, companyId: string, projectId: string) => Promise<CrmClient | null>;
  reader?: BrandKitReader;
}

/** The board core resolved; refuses when the host passed none (an older host, or a key core does not guard). */
export function resolvedBoard(context: Pick<PluginPerformActionContext, "actor">): CanvasBoardActionBoard {
  const board = context.actor.canvasBoard;
  if (!board) throw new StudioError("This Paperclip version can't check the board for Studio yet. Update Paperclip and try again.", "board_unresolved");
  return board;
}

export async function boardBrandPalette(
  ctx: PluginContext,
  companyId: string,
  board: CanvasBoardActionBoard,
  deps: BoardPaletteDeps = {},
): Promise<BoardBrandPalette> {
  if (board.scope !== "project" || !board.projectId) return { status: "no_client", clientName: null, colors: NONE };
  const client = await (deps.projectClient ?? projectClientStrict)(ctx, companyId, board.projectId);
  if (!client) return { status: "no_client", clientName: null, colors: NONE };
  const where: ResolvedScope = { scope: { kind: client.kind, id: client.id }, client };
  let view: BrandKitView;
  try {
    view = await brandKitFor(ctx, companyId, where, deps.reader);
  } catch (err) {
    // A client with no CRM profile has no colours: shown as an empty kit, not an error.
    if (err instanceof StudioError && err.code === "no_brand_kit") return { status: "empty", clientName: client.name ?? null, colors: NONE };
    throw err;
  }
  const colors: BrandPaletteColors = {
    primaryColor: planningCanvasThemeHex(view.kit?.primaryColor),
    secondaryColor: planningCanvasThemeHex(view.kit?.secondaryColor),
    accentColor: planningCanvasThemeHex(view.kit?.accentColor),
  };
  const empty = !colors.primaryColor && !colors.secondaryColor && !colors.accentColor;
  return { status: empty ? "empty" : "ok", clientName: client.name ?? null, colors };
}

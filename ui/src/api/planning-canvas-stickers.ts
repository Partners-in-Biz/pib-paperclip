import { pluginsApi } from "./plugins";

/** Studio's plugin key (`packages/plugins/plugin-studio/src/plugin-key.ts`). */
const STUDIO = "partnersinbiz.studio";

/** A Studio asset as `assetOut` returns it (no URL, no storage key). `tags` holds `sticker` for a cut-out. */
export interface StudioStickerAsset {
  id: string;
  name: string;
  mime: string;
  bytes: number;
  tags: string[];
  version: number;
}

/** What Studio shows before a prompt sticker runs. Matting itself adds no cost. */
export interface StudioStickerEstimate {
  creditsTotal: number;
  dailyLimit: number;
  usedToday: number;
  client: string | null;
  clientName: string | null;
}

export interface StudioBoardScope {
  projectId: string | null;
  boardId?: string;
}

const call = async <T>(companyId: string, key: string, params: Record<string, unknown>) =>
  (await pluginsApi.bridgePerformAction(STUDIO, key, params, companyId)).data as T;

/**
 * Stickers on a Planning Canvas board (PAR-21344; Studio worker actions). Prompt path: `estimate` first, then `generate`
 * with the confirmed `expectedCredits` and `expectedClient`; Studio cuts the result out after the provider's file is
 * stored. Photo path: `makeFromAsset` on an uploaded picture (no provider call, no credits). A viewer is refused.
 */
export const planningCanvasStickersApi = {
  estimate: (companyId: string, boardScope: StudioBoardScope, model: string, prompt: string) =>
    call<StudioStickerEstimate>(companyId, "estimate", { companyId, boardScope, model, prompt, sticker: true }),
  generate: (
    companyId: string,
    boardScope: StudioBoardScope,
    body: { model: string; prompt: string; expectedCredits: number; expectedClient: string | null },
  ) => call<{ generationIds: string[] }>(companyId, "generate", { companyId, boardScope, sticker: true, ...body }),
  makeFromAsset: (companyId: string, assetId: string, name?: string) =>
    call<{ asset: StudioStickerAsset }>(companyId, "make-sticker", { companyId, assetId, ...(name ? { name } : {}) }),
};

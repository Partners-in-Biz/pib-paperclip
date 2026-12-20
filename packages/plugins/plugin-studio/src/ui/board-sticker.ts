/**
 * The photo path of the board's generate card (PAR-21344): a picture from the person's computer becomes a sticker card.
 * Steps, all through Studio's own actions: `board-client` (whose work the board is), `upload-image` (the file as a
 * Studio asset in that client's work), `make-sticker` (cut out, tagged `sticker`). No provider call, no credits.
 */
import { embedNodeOp } from "./board-sign.js";
import { STUDIO_MEDIA_CARD, STUDIO_PLUGIN_KEY } from "../plugin-key.js";

/** The server's cut-off for a sticker's source; checked here first so a big file is never read into the page. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const PHOTO_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

type Act = (params?: Record<string, unknown>) => Promise<unknown>;
export interface PhotoDeps {
  boardClient: Act;
  uploadImage: Act;
  makeSticker: Act;
  readBase64: (file: Blob) => Promise<string>;
}

/** Why this file can't be a sticker, or null. */
export function photoProblem(file: { size: number; type: string }): string | null {
  if (!(PHOTO_TYPES as readonly string[]).includes(file.type)) return "Pick a PNG, JPEG or WebP picture.";
  if (file.size > MAX_PHOTO_BYTES) return `Pick a picture of ${MAX_PHOTO_BYTES / 1024 / 1024} MB or less.`;
  return null;
}

/** Runs the three steps; returns the board op that places the sticker as a Studio asset card. */
export async function stickerCardFromPhoto(
  deps: PhotoDeps,
  input: { file: File; companyId: string; boardScope: unknown; at: { x: number; y: number } },
) {
  const problem = photoProblem(input.file);
  if (problem) throw new Error(problem);
  const view = (await deps.boardClient({ companyId: input.companyId, boardScope: input.boardScope })) as { effective?: { ref?: string } | null };
  const client = view.effective?.ref;
  const base64 = await deps.readBase64(input.file);
  const name = input.file.name.replace(/\.[A-Za-z0-9]{1,5}$/, "").slice(0, 160) || "Photo";
  const up = (await deps.uploadImage({ companyId: input.companyId, base64, name, ...(client ? { client } : {}) })) as { asset?: { id?: string } };
  const photoId = up.asset?.id;
  if (!photoId) throw new Error("Studio didn't save the picture.");
  const made = (await deps.makeSticker({ companyId: input.companyId, assetId: photoId, name: `${name} (sticker)` })) as { asset?: { id?: string; name?: string } };
  const sticker = made.asset;
  if (!sticker?.id) throw new Error("Studio didn't make the sticker.");
  return embedNodeOp({ pluginKey: STUDIO_PLUGIN_KEY, type: STUDIO_MEDIA_CARD, assetId: sticker.id, name: sticker.name ?? `${name} (sticker)`, kind: "image", at: input.at });
}

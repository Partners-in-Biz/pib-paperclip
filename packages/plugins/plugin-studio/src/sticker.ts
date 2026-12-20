/**
 * Stickers (PAR-21344 part 2): a picture cut out of its background, saved as an asset tagged `sticker`.
 *
 *  - `matteSticker`: runner `matte-still` (u2netp, no provider, no credits) through `startRunner` (the two shared slots),
 *    in a render work folder. Input at most 10 MB; the answer is checked to be a PNG with an alpha channel.
 *  - `stickerFromAsset`: the photo path. The picture is already a Studio asset (`upload-image`); cut it out and save it.
 *    Same asset and version give the same sticker id, so a repeat writes the same rows.
 *  - The prompt path lives in generation.ts (`store`): the provider result is stored, then cut out by `runtime.matte`.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { scopeOfRow, type ActingRestriction } from "@partnersinbiz/pib-plugin-kit";
import { assetOut, getAssetRow, storeAsset, type StoreInput } from "./assets.js";
import { StudioConfig } from "./config.js";
import { num } from "./db.js";
import { StudioError } from "./errors.js";
import { assertOpenToPerson } from "./scope.js";
import { externalModelDir, externalModelPath, modelDirProblem, U2NETP } from "./ml/external-models.js";
import { fakeProviderOn } from "./provider.js";
import { startRunner, type StartRunnerOptions } from "./ml/slots.js";
import { assertOwnKey, extFor, getObject, sniffMime } from "./storage.js";
import { failureFromRun } from "./video-edit/matte-jobs.js";
import type { RunHandle } from "./video-edit/ffmpeg.js";
import { withRenderWorkdir } from "./video-edit/workdir.js";

export const STICKER_TAG = "sticker";
/** What the Sticker preset adds to the prompt. */
export const STICKER_PROMPT_SUFFIX = "die-cut sticker, plain background";
export const MAX_STICKER_INPUT_BYTES = 10 * 1024 * 1024;
export const STICKER_TIMEOUT_SEC = 180;
const INPUT_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

export const STICKERS_NOT_SET_UP = "Stickers aren't set up on this server yet (the cut-out model file is missing). Nothing was started; ask support to install it.";

const checked = new Map<string, { size: number; mtimeMs: number; ok: boolean }>();
/** u2netp sits in the models folder with its pinned size and SHA-256 (placed per host by `fetch-model.mjs u2netp`). The fake provider mode (tests) counts as ready. */
export function stickerModelReady(dir: string = externalModelDir()): boolean {
  if (fakeProviderOn()) return true;
  if (modelDirProblem(dir)) return false;
  const file = `${dir.replace(/\/+$/, "")}/${U2NETP.file}`;
  try {
    const st = statSync(file);
    const seen = checked.get(file);
    if (seen && seen.size === st.size && seen.mtimeMs === st.mtimeMs) return seen.ok;
    const ok = st.size === U2NETP.bytes && createHash("sha256").update(readFileSync(file)).digest("hex") === U2NETP.sha256;
    checked.set(file, { size: st.size, mtimeMs: st.mtimeMs, ok });
    return ok;
  } catch {
    return false;
  }
}

/** Before any price, reserve or provider call: a sticker with no model would spend credits and end with nothing. */
export function assertStickersReady(): void {
  if (!stickerModelReady()) throw new StudioError(STICKERS_NOT_SET_UP, "not_configured");
}

/** Codes a retry can't fix for this picture: the store step stops retrying and keeps the original. */
export const PERMANENT_STICKER_CODES: ReadonlySet<string> = new Set(["too_large", "unsupported_type", "model_missing", "bad_input", "rlimit", "not_configured"]);

const MESSAGES: Record<string, string> = {
  timeout: "The cut-out took too long. Try a smaller picture.",
  rlimit: "This picture is too large to cut out. Try a smaller one.",
  cancelled: "The cut-out was stopped.",
  model_missing: "The cut-out model is missing or damaged on this server.",
  bad_input: "Studio could not read this picture.",
};

export interface StickerDeps {
  startRunner?: (args: string[], opts: StartRunnerOptions) => Promise<RunHandle>;
  modelPath?: () => string;
}

/** True when the PNG's header says grey+alpha or RGBA. */
export function pngHasAlpha(bytes: Uint8Array): boolean {
  return bytes.length > 26 && sniffMime(bytes) === "image/png" && (bytes[25] === 4 || bytes[25] === 6);
}

/** The picture as a PNG with its background cut out. Throws `StudioError` with a message the person can read. */
export async function matteSticker(bytes: Uint8Array, id: string, deps: StickerDeps = {}): Promise<Uint8Array<ArrayBuffer>> {
  if (bytes.length > MAX_STICKER_INPUT_BYTES) throw new StudioError(`Stickers are made from pictures up to ${MAX_STICKER_INPUT_BYTES / 1024 / 1024} MB.`, "too_large");
  const mime = sniffMime(bytes);
  if (!mime || !INPUT_MIMES.has(mime)) throw new StudioError("Make stickers from a PNG, JPEG or WebP picture.", "unsupported_type");
  const run = deps.startRunner ?? startRunner;
  const model = (deps.modelPath ?? (() => externalModelPath(U2NETP)))();
  const safe = id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60) || "sticker";
  return withRenderWorkdir(`sticker-${safe}`, bytes.length, async (dir) => {
    const input = join(dir, `input.${extFor(mime)}`);
    const out = join(dir, "sticker.png");
    await writeFile(input, bytes);
    const handle = await run(["matte-still", "--model", model, "--in", input, "--out", out], { cwd: dir, timeoutSec: STICKER_TIMEOUT_SEC, killAfterSec: 10, captureStdout: true });
    const failure = failureFromRun(await handle.done);
    if (failure) throw new StudioError(MESSAGES[failure.code] ?? "The cut-out failed. Try again.", failure.code);
    const png = new Uint8Array(await readFile(out));
    if (!pngHasAlpha(png)) throw new StudioError("The cut-out came back without a see-through background.", "runner_failed");
    return png;
  });
}

/** A stable id per source and role, so a repeat overwrites the same key and rows. */
export function stickerId(sourceId: string, version: number): string {
  const h = createHash("sha256").update(`sticker:${sourceId}@${version}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The photo path: an asset the person can open becomes a sticker asset. No provider call, no credits. */
export async function stickerFromAsset(
  ctx: PluginContext,
  companyId: string,
  params: Record<string, unknown>,
  actor: { userId: string; restriction: ActingRestriction },
  deps: StickerDeps & { store?: (ctx: PluginContext, input: StoreInput) => Promise<string> } = {},
) {
  const assetId = String(params.assetId ?? "").trim();
  if (!assetId) throw new StudioError("assetId is required.", "bad_request");
  const row = await getAssetRow(ctx, companyId, assetId);
  const scope = scopeOfRow(row);
  assertOpenToPerson(scope, actor.restriction);
  if (row.status === "archived" || row.kind !== "image") throw new StudioError("Make stickers from a picture in the library.", "bad_asset");
  if (!INPUT_MIMES.has(row.mime)) throw new StudioError("Make stickers from a PNG, JPEG or WebP picture.", "unsupported_type");
  if (num(row.bytes) > MAX_STICKER_INPUT_BYTES) throw new StudioError(`Stickers are made from pictures up to ${MAX_STICKER_INPUT_BYTES / 1024 / 1024} MB.`, "too_large");
  assertOwnKey(companyId, row.r2_key);
  const config = new StudioConfig(ctx, companyId);
  const source = await getObject(await config.bucket(), companyId, row.r2_key);
  const version = num(row.current_version);
  const id = stickerId(row.id, version);
  const png = await matteSticker(source, id, deps);
  const rawName = typeof params.name === "string" ? params.name.trim() : "";
  const name = (rawName || `${row.name} (sticker)`).slice(0, 200);
  await (deps.store ?? ((c, input) => storeAsset(c, config, input)))(ctx, {
    id,
    companyId,
    scope,
    clientName: row.client_name,
    projectId: row.project_id,
    issueId: null,
    name,
    source: "edit",
    sourceRef: `sticker:${row.id}:v${version}`,
    userId: actor.userId,
    bytes: png,
    mime: "image/png",
    tags: [STICKER_TAG],
  });
  return { asset: assetOut(await getAssetRow(ctx, companyId, id)) };
}

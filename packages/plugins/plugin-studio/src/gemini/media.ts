/**
 * Gemini media jobs in the generation queue (PAR-16131, plan PAR-16114 T3): the Nano Banana 2.1 request body, its local
 * price, inline reference bytes, and the `GenerationProvider` the queue drives.
 *
 * - Image jobs run in background mode only (`background: true`, plan Q12). `status()` reads the interaction; `done`
 *   carries the marker `gemini:interaction/<id>` instead of a URL, and `fetchOutput()` reads the bytes again from
 *   Google. The marker is never downloaded as a URL (old code fails it closed: T1 AC9).
 * - Typed outcome (plan "Typed outcome"): create 4xx and 429 throw `rejected` (refunded); 5xx, timeout and network
 *   errors throw `unknown` (kept, never sent again). Never `unavailable` (re-queued: could pay twice) and never
 *   `out_of_credits` (pauses the company and marks the Higgsfield balance empty). A background `failed`, `cancelled`,
 *   `incomplete` or a finish without output is `failed` with `charged: "maybe"` (kept).
 * - Media `data` is untrusted: its length is checked against `MAX_ASSET_BYTES` before decoding, and the bytes are
 *   sniffed (rule PAR-9909); the `mime_type` label is never trusted.
 * - Reference images are read from the row's own company folder only (`storage.ts` `assertOwnKey`), must sniff as
 *   png, jpeg or webp, and together stay under 14 MB raw (Google's inline limit). Nothing here logs a key, a prompt or
 *   base64 data.
 */
import { StudioError } from "../errors.js";
import { findModel, NB21_RATIOS, NB21_SIZES, NB3_BACKGROUNDS, NB3_RATIOS, NB3_SIZES, NB3_TASKS, NB3_THINKING_LEVELS, OMNI_RATIOS, OMNI_RESOLUTIONS } from "../models.js";
import { ProviderError, type FetchedOutput, type GenerationProvider, type InlineImage, type JobState } from "../provider.js";
import { MAX_ASSET_BYTES, sanitizeSvg, sniffMime } from "../storage.js";
import { backgroundState, GeminiReadError, type GeminiClient, type GeminiCreateBody, type GeminiOutput } from "./client.js";
import { estimateCredits, GEMINI_MODELS, imageUsd, omniUsd, usageCost, type ImageSize, type OmniResolution } from "./price.js";

export const GEMINI_PROVIDER_KEY = "gemini";
/** The cap lock shared by every Gemini spend path (music.ts uses the same key). */
export const GEMINI_LOCK = "provider:gemini";
export const GEMINI_MARKER_PREFIX = "gemini:interaction/";
/** Google's inline input limit: about 14 MB of raw image bytes per request (image-generation doc, CLI note). */
export const MAX_REFERENCE_BYTES = 14 * 1024 * 1024;
export const REFERENCE_MIMES: readonly string[] = ["image/png", "image/jpeg", "image/webp"];

export type NB3Background = (typeof NB3_BACKGROUNDS)[number];
export type NB3ThinkingLevel = (typeof NB3_THINKING_LEVELS)[number];
export type NB3Task = (typeof NB3_TASKS)[number];

export const DEFAULT_DECOMPOSE_PROMPT =
  "Decompose this image into 4 separate full-canvas registered layers, keeping every element at its EXACT original pixel coordinates and scale (do not re-center, enlarge, or crop any layer): (1) the clean, fully inpainted background with all foreground subjects and text removed, and (2-4) each distinct foreground subject, prop, or graphic/text element isolated on its own transparent RGBA layer.";

/**
 * The fields a Nano Banana 2.1 request takes in Studio. Anything else (a URL field included) is refused. `licence` and
 * `synthid` are Studio's own record on the row (README "Gemini API terms"); they are never sent to Google.
 */
const NB21_IMAGE_FIELDS = new Set(["prompt", "aspect_ratio", "resolution", "licence", "synthid"]);
/** Nano Banana 3 adds native alpha transparency (`background`), `thinking_level`, and `task` (`upscale` | `svg_layering` | `decompose`). */
const NB3_IMAGE_FIELDS = new Set([...NB21_IMAGE_FIELDS, "background", "thinking_level", "task"]);
/** Omni video adds `duration` (whole seconds; sent as "<n>s"). */
const VIDEO_FIELDS = new Set([...NB21_IMAGE_FIELDS, "duration"]);
export const GEMINI_LICENCE = { licence: "gemini-api-terms", synthid: true } as const;

export const isNanoBanana3 = (model: string): boolean => model === GEMINI_MODELS.imageV3;
export const nb3TaskOf = (body: Record<string, unknown>): NB3Task | null =>
  typeof body.task === "string" && (NB3_TASKS as readonly string[]).includes(body.task) ? (body.task as NB3Task) : null;

export const markerFor = (jobId: string): string => `${GEMINI_MARKER_PREFIX}${jobId}`;
/** A provider marker in `output_url` (any `gemini:` value): never a URL to download. */
export const isProviderMarker = (url: string | null | undefined): boolean => typeof url === "string" && url.startsWith("gemini:");

/** A model routes to Gemini only through a catalog entry with `provider: "gemini"`. */
export function isGeminiModel(model: string): boolean {
  return findModel(model)?.provider === "gemini";
}

function label(model: string): string {
  return findModel(model)?.label ?? model;
}

const UPSCALE_SIZES: readonly ImageSize[] = ["2K", "4K", "8K"];
const LAYERED_SIZES: readonly ImageSize[] = ["1K", "2K", "4K"];

function imageSizeOf(model: string, body: Record<string, unknown>): ImageSize {
  const nb3 = isNanoBanana3(model);
  const task = nb3 ? nb3TaskOf(body) : null;
  const fallback: ImageSize = task === "upscale" || task === "svg_layering" || task === "decompose" ? "2K" : "1K";
  const size = body.resolution === undefined || body.resolution === null || body.resolution === "" ? fallback : body.resolution;
  const allowed: readonly string[] = !nb3
    ? NB21_SIZES
    : task === "upscale"
      ? UPSCALE_SIZES
      : task === "svg_layering" || task === "decompose"
        ? LAYERED_SIZES
        : NB3_SIZES;
  if (typeof size !== "string" || !allowed.includes(size)) {
    throw new StudioError(`${label(model)}${task ? ` (${task})` : ""} takes the resolution ${allowed.join(", ")}.`, "bad_request");
  }
  return size as ImageSize;
}

function backgroundOf(model: string, body: Record<string, unknown>): NB3Background | null {
  const raw = body.background;
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !(NB3_BACKGROUNDS as readonly string[]).includes(raw)) {
    throw new StudioError(`${label(model)} takes background auto, opaque or transparent.`, "bad_request");
  }
  return raw as NB3Background;
}

function thinkingLevelOf(model: string, body: Record<string, unknown>): NB3ThinkingLevel | null {
  const raw = body.thinking_level;
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !(NB3_THINKING_LEVELS as readonly string[]).includes(raw)) {
    throw new StudioError(`${label(model)} takes thinking_level minimal, medium or high.`, "bad_request");
  }
  return raw as NB3ThinkingLevel;
}

function taskOf(model: string, body: Record<string, unknown>): NB3Task | null {
  const raw = body.task;
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !(NB3_TASKS as readonly string[]).includes(raw)) {
    throw new StudioError(`${label(model)} takes task upscale, svg_layering or decompose.`, "bad_request");
  }
  return raw as NB3Task;
}

/** Refuses fields the Gemini image body has no place for, and ratios or sizes Google does not list. */
export function assertGeminiImageParams(model: string, body: Record<string, unknown>): void {
  const nb3 = isNanoBanana3(model);
  const allowedFields = nb3 ? NB3_IMAGE_FIELDS : NB21_IMAGE_FIELDS;
  const extra = Object.keys(body).filter((key) => !allowedFields.has(key));
  if (extra.length > 0) {
    const desc = nb3 ? "aspect_ratio, resolution (1K/2K/4K/8K), background, thinking_level and task" : "aspect_ratio and resolution (1K or 2K)";
    throw new StudioError(`${label(model)} takes only ${desc} in params, not ${extra.slice(0, 3).join(", ")}. Pass reference images as referenceAssetIds.`, "bad_request");
  }
  const ratios = nb3 ? NB3_RATIOS : NB21_RATIOS;
  if (body.aspect_ratio !== undefined && (typeof body.aspect_ratio !== "string" || !ratios.includes(body.aspect_ratio))) {
    throw new StudioError(`${label(model)} takes one of these ratios: ${ratios.join(", ")}.`, "bad_request");
  }
  if (nb3) {
    const task = taskOf(model, body);
    const bg = backgroundOf(model, body);
    thinkingLevelOf(model, body);
    if (task === "upscale" && bg) throw new StudioError(`${label(model)} upscale keeps the original background; omit background.`, "bad_request");
    if (task === "decompose" && bg === "transparent") {
      throw new StudioError(`${label(model)} layer decomposition keeps Layer 0 opaque and foreground layers transparent; omit background or set auto.`, "bad_request");
    }
  }
  imageSizeOf(model, body);
}

const isVideo = (model: string): boolean => findModel(model)?.kind === "video";

function omniResolutionOf(model: string, body: Record<string, unknown>): OmniResolution {
  const res = body.resolution === undefined || body.resolution === null || body.resolution === "" ? "720p" : body.resolution;
  if (typeof res !== "string" || !OMNI_RESOLUTIONS.includes(res)) throw new StudioError(`${label(model)} takes the resolution ${OMNI_RESOLUTIONS.join(", ")}.`, "bad_request");
  return res as OmniResolution;
}

function omniSecondsOf(model: string, body: Record<string, unknown>): number {
  const known = findModel(model);
  const seconds = body.duration === undefined || body.duration === null ? known?.defaultDuration : body.duration;
  if (typeof seconds !== "number" || !known?.durations.includes(seconds)) throw new StudioError(`${label(model)} takes a duration of 3 to 15 seconds (a number).`, "bad_duration");
  return seconds;
}

/** Refuses fields the Omni video body has no place for, and ratios, resolutions or durations Google does not list. */
export function assertGeminiVideoParams(model: string, body: Record<string, unknown>): void {
  const extra = Object.keys(body).filter((key) => !VIDEO_FIELDS.has(key));
  if (extra.length > 0) throw new StudioError(`${label(model)} takes only aspect_ratio, resolution, duration (3 to 15 s) in params, not ${extra.slice(0, 3).join(", ")}. Pass reference images as referenceAssetIds.`, "bad_request");
  if (body.aspect_ratio !== undefined && (typeof body.aspect_ratio !== "string" || !OMNI_RATIOS.includes(body.aspect_ratio))) {
    throw new StudioError(`${label(model)} takes one of these ratios: ${OMNI_RATIOS.join(", ")}.`, "bad_request");
  }
  omniResolutionOf(model, body);
  omniSecondsOf(model, body);
}

/** The params check for any Gemini model, by its kind. */
export function assertGeminiParams(model: string, body: Record<string, unknown>): void {
  if (isVideo(model)) assertGeminiVideoParams(model, body);
  else assertGeminiImageParams(model, body);
}

/** Credits for one image or video: the size's output price plus the input (prompt and reference images). */
export function geminiImageCredits(model: string, body: Record<string, unknown>, references: number, at: Date = new Date()): number {
  if (isVideo(model)) return estimateCredits(model, omniUsd(omniSecondsOf(model, body), omniResolutionOf(model, body)), String(body.prompt ?? "").length, references, at);
  const size = imageSizeOf(model, body);
  const task = isNanoBanana3(model) ? nb3TaskOf(body) : null;
  let outputUsd = imageUsd(size);
  if (task === "upscale") outputUsd = imageUsd(size) * Math.max(1, references);
  else if (task === "svg_layering") outputUsd = imageUsd(size) * 1.5;
  else if (task === "decompose") outputUsd = imageUsd(size) * 4;
  return estimateCredits(model, outputUsd, String(body.prompt ?? "").length, references, at);
}

/** What a model returns: a video for Omni, else an image. */
const outputKind = (model: string | undefined): "image" | "video" => (model && isVideo(model) ? "video" : "image");

/** The create body (plan "Request contract"), key order as in Google's sample. Background only (Q12). */
export function geminiImageBody(model: string, body: Record<string, unknown>, images: InlineImage[] = []): GeminiCreateBody {
  assertGeminiParams(model, body);
  const ratio = typeof body.aspect_ratio === "string" ? { aspect_ratio: body.aspect_ratio } : {};
  const imageParts = images.map((image) => ({ type: "image", mime_type: image.mime_type, data: image.data }));
  if (isVideo(model)) {
    return {
      model,
      input: [{ type: "text", text: String(body.prompt ?? "") }, ...imageParts],
      response_format: { type: "video", ...ratio, duration: `${omniSecondsOf(model, body)}s`, resolution: omniResolutionOf(model, body) },
      background: true,
    };
  }
  const size = imageSizeOf(model, body);
  if (!isNanoBanana3(model)) {
    return {
      model,
      input: [{ type: "text", text: String(body.prompt ?? "") }, ...imageParts],
      response_format: { type: "image", ...ratio, image_size: size },
      background: true,
    };
  }
  const task = taskOf(model, body);
  const bg = backgroundOf(model, body);
  const thinking = thinkingLevelOf(model, body);
  if (task === "upscale") {
    if (images.length === 0) throw new StudioError(`${label(model)} upscale requires at least 1 reference image.`, "bad_request");
    return {
      model,
      input: imageParts,
      generation_config: { image_config: { task: "upscale" } },
      response_format: { type: "image", image_size: size },
      background: true,
    };
  }
  if (task === "svg_layering") {
    return {
      model,
      input: [{ type: "text", text: String(body.prompt ?? "") }, ...imageParts],
      response_modalities: ["text", "image"],
      generation_config: { image_config: { task: "svg_layering" }, thinking_level: thinking ?? "medium" },
      response_format: { type: "image", ...ratio, image_size: size },
      background: true,
    };
  }
  if (task === "decompose") {
    if (images.length === 0) throw new StudioError(`${label(model)} layer decomposition requires a reference image to split.`, "bad_request");
    const promptText = String(body.prompt ?? "").trim() || DEFAULT_DECOMPOSE_PROMPT;
    return {
      model,
      input: [...imageParts, { type: "text", text: promptText }],
      generation_config: { thinking_level: thinking ?? "high" },
      response_format: { type: "image", ...ratio, mime_type: "image/png", image_size: size },
      background: true,
    };
  }
  const format: { type: string; [key: string]: unknown } = {
    type: "image",
    ...ratio,
    image_size: size,
    ...(bg ? { background: bg } : {}),
    ...(bg === "transparent" ? { mime_type: "image/png" } : {}),
  };
  return {
    model,
    input: [{ type: "text", text: String(body.prompt ?? "") }, ...imageParts],
    ...(thinking ? { generation_config: { thinking_level: thinking } } : {}),
    response_format: format,
    background: true,
  };
}

interface ReferenceSource {
  id: string;
  company_id: string;
  kind: string;
  mime: string;
  bytes: unknown;
  r2_key: string;
}

const tooLarge = () => new StudioError(`Reference images for Gemini may be at most ${MAX_REFERENCE_BYTES / 1024 / 1024} MB together. Use fewer or smaller images.`, "reference_too_large");

/** The request-time check on the library rows (stated type and size), so a request that can't be sent writes nothing. */
export function assertInlineReferenceRows(rows: readonly ReferenceSource[]): void {
  let total = 0;
  for (const row of rows) {
    if (row.kind !== "image" || !REFERENCE_MIMES.includes(row.mime)) throw new StudioError(`Asset ${row.id} is not a png, jpeg or webp image, so Gemini can't take it as a reference.`, "bad_request");
    total += Number(row.bytes) || 0;
  }
  if (total > MAX_REFERENCE_BYTES) throw tooLarge();
}

/**
 * The reference bytes for one job, read just before the send. Only rows of `companyId` are read (the reader is bound
 * to that company's folder), each must sniff as png, jpeg or webp, and the total stays at or under 14 MB.
 */
export async function readReferenceImages(companyId: string, rows: readonly ReferenceSource[], read: (key: string) => Promise<Uint8Array>): Promise<InlineImage[]> {
  assertInlineReferenceRows(rows);
  const out: InlineImage[] = [];
  let total = 0;
  for (const row of rows) {
    if (row.company_id !== companyId) throw new StudioError(`Asset ${row.id} was not found in this company.`, "unknown_asset");
    const bytes = await read(row.r2_key);
    total += bytes.byteLength;
    if (total > MAX_REFERENCE_BYTES) throw tooLarge();
    const mime = sniffMime(bytes);
    if (!mime || !REFERENCE_MIMES.includes(mime)) throw new StudioError(`Asset ${row.id} is not a png, jpeg or webp image, so Gemini can't take it as a reference.`, "bad_request");
    out.push({ mime_type: mime, data: Buffer.from(bytes).toString("base64") });
  }
  return out;
}

/** Bytes decoded from base64 of this length, at most. */
export const decodedLength = (base64: string): number => Math.floor((base64.length * 3) / 4);

/**
 * Turns Gemini media output into bytes. The length is checked before decoding (a 200 MB cap, never a 300 MB buffer),
 * and the decoded bytes must sniff as the expected kind: text labelled `image/png` is refused.
 */
export function decodeMedia(output: GeminiOutput, kind: "image" | "video" | "audio", maxBytes = MAX_ASSET_BYTES): { bytes: Uint8Array<ArrayBuffer>; mime: string } {
  const data = output.data ?? "";
  if (decodedLength(data) > maxBytes) throw new StudioError("Gemini's result is larger than Studio stores.", "too_large");
  const rawBytes = new Uint8Array(Buffer.from(data, "base64"));
  const mime = sniffMime(rawBytes);
  if (!mime || !mime.startsWith(`${kind}/`)) throw new StudioError(`Gemini's result is not ${kind === "image" ? "an image" : `a ${kind}`} file Studio stores.`, "unsupported_type");
  const bytes = mime === "image/svg+xml" ? sanitizeSvg(rawBytes) : rawBytes;
  return { bytes, mime };
}

export interface GeminiProviderOptions {
  now?: () => Date;
  maxBytes?: number;
}

/** The queue's provider for Gemini catalog models. One per company per `processQueue` pass; holds no key. */
export function geminiProvider(client: GeminiClient, options: GeminiProviderOptions = {}): GenerationProvider {
  const now = options.now ?? (() => new Date());
  const assertKnown = (model: string) => {
    if (!isGeminiModel(model)) throw new ProviderError(`${model.slice(0, 80)} is not a Gemini model in Studio.`, "rejected");
  };
  const read = async (jobId: string) => {
    try {
      return await client.get(jobId);
    } catch (error) {
      const status = error instanceof GeminiReadError ? error.httpStatus : null;
      // A 4xx read (an expired interaction is 404) counts toward `status_refused`; anything else just retries.
      throw new ProviderError(error instanceof GeminiReadError ? error.message : "Gemini status read failed.", status !== null && status >= 400 && status < 500 ? "rejected" : "unavailable");
    }
  };
  return {
    key: GEMINI_PROVIDER_KEY,
    async estimate(model, body, references = 0) {
      if (!isGeminiModel(model)) throw new StudioError(`Studio has no Gemini price for ${model.slice(0, 80)}.`, "no_price");
      return geminiImageCredits(model, body, references, now());
    },
    async submit(model, body, images = []) {
      assertKnown(model);
      let request: GeminiCreateBody;
      try {
        request = geminiImageBody(model, body, images);
      } catch (error) {
        throw new ProviderError(error instanceof Error ? error.message : "Bad request.", "rejected");
      }
      const outcome = await client.create(request);
      if (!outcome.ok) throw new ProviderError(outcome.message, outcome.charged === "no" ? "rejected" : "unknown");
      if (!outcome.interaction.id) throw new ProviderError("Gemini did not return a job id; it may still have been charged.", "unknown");
      return outcome.interaction.id;
    },
    async status(jobId, model): Promise<JobState> {
      const interaction = await read(jobId);
      const state = backgroundState(interaction, outputKind(model));
      if (state.state === "pending") return { state: "pending" };
      if (state.state === "failed") return { state: "failed", message: state.message, charged: "maybe" };
      const usage = (interaction.body as { usage?: unknown } | null)?.usage;
      return { state: "done", urls: [markerFor(jobId)], credits: model ? usageCost(model, usage, now()) : null };
    },
    async fetchOutput(jobId, model) {
      const state = backgroundState(await read(jobId), outputKind(model));
      if (state.state !== "done") throw new StudioError("Gemini's result is no longer there to save.", "no_output");
      return decodeMedia(state.output, outputKind(model), options.maxBytes).bytes;
    },
    async fetchOutputs(jobId, model): Promise<FetchedOutput[]> {
      const kind = outputKind(model);
      const state = backgroundState(await read(jobId), kind);
      if (state.state !== "done") throw new StudioError("Gemini's result is no longer there to save.", "no_output");
      const decoded = state.outputs.map((item) => decodeMedia(item, kind, options.maxBytes));
      if (decoded.length <= 1) return decoded;
      const hasSvg = decoded.some((d) => d.mime === "image/svg+xml");
      if (hasSvg) {
        // Put the editable SVG first as the primary asset, followed by its flattened PNG preview.
        const svgs = decoded.filter((d) => d.mime === "image/svg+xml").map((d) => ({ ...d, label: "Editable SVG" }));
        const rest = decoded.filter((d) => d.mime !== "image/svg+xml").map((d, i) => ({ ...d, label: i === 0 ? "Preview PNG" : `Preview ${i + 1}` }));
        return [...svgs, ...rest];
      }
      return decoded.map((d, i) => ({ ...d, label: i === 0 ? "Layer 0 - Background" : `Layer ${i}` }));
    },
    async cleanup(jobId) {
      const result = await client.remove(jobId);
      if (!result.ok) throw new Error(`Gemini delete failed (HTTP ${result.httpStatus ?? "none"}).`);
    },
  };
}

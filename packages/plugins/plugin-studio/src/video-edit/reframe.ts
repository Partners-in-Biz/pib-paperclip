/**
 * `video-edit-reframe` (PAR-10126 D5b2b): fits one video or overlay clip to the edit's frame (another shape, e.g. 16:9
 * into 9:16) and follows the main face. The clip's file goes into a render work folder; engine `local-face` runs the ML
 * runner's `track` mode on the clip's `in`..`out` range through the runner slots (`ml/slots.ts`, 300 s timeout);
 * `centre` (and the fake engine) only read the picture size. `reframePath` turns the track into `scale` and `x`/`y`
 * keyframes, saved as one `setProps` at `baseRevision` through the ops path, so a stale revision gets the usual
 * conflict error and the result is a normal, editable clip. No face, or `centre`: scale only, centred.
 *
 * The clip's framing is replaced: its x/y position keyframes, and its scale, crop and rotation (and their keyframes),
 * because the path assumes the whole picture, upright, fitted to the frame.
 *
 * Worker death mid-action: nothing is saved; the runner's process group (led by `timeout`, detached) ends at its 300 s
 * timeout, and the hourly `sweep-local-files` job removes the work folder once no live process names it (workdir.ts).
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { scopeOfRow } from "@partnersinbiz/pib-plugin-kit";
import { StudioConfig } from "../config.js";
import { StudioError } from "../errors.js";
import type { PrivateBucket } from "../storage.js";
import { startRunner } from "../ml/slots.js";
import type { Track } from "../ml/track.js";
import { reframeFor, resolveProvider, type ReframeEngine } from "../providers/registry.js";
import { applyOpsAction } from "./actions.js";
import { runContained, type BINS } from "./ffmpeg.js";
import { reframePath, type ReframePath } from "./reframe-path.js";
import { resolveInputs, type ResolvedInput } from "./render-pipeline.js";
import { getVideoEdit, type EditActor } from "./store.js";
import type { EditDoc, MediaClip } from "./timeline.js";
import { downloadObjectToWorkdir, withRenderWorkdir } from "./workdir.js";

export const TRACK_TIMEOUT_SEC = 300;
export const NO_FACE = "No face found; centred instead.";

function bad(message: string, code = "bad_edit"): never {
  throw new StudioError(message, code);
}

const isNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** The runner's `track` stdout as a Track; anything else (a runner error line, cut-off output) throws `track_failed`. */
export function parseTrack(stdout: string): Track {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.trim().split("\n").pop() ?? "");
  } catch {
    bad("Face tracking returned output Studio could not read.", "track_failed");
  }
  const o = raw as { ok?: unknown; code?: unknown; error?: unknown; fps?: unknown; width?: unknown; height?: unknown; samples?: unknown };
  if (o?.ok === false) bad(`Face tracking failed (${String(o.code)}).`, "track_failed");
  if (!isNum(o?.fps) || !isNum(o.width) || !isNum(o.height) || !(o.width > 0 && o.height > 0) || !Array.isArray(o.samples)) bad("Face tracking returned output Studio could not read.", "track_failed");
  const samples: Track["samples"] = [];
  for (const s of o.samples as Array<{ t?: unknown; boxes?: unknown }>) {
    if (!isNum(s?.t) || !Array.isArray(s.boxes)) bad("Face tracking returned output Studio could not read.", "track_failed");
    const boxes = (s.boxes as Array<Record<string, unknown>>).filter((b) => isNum(b?.x) && isNum(b.y) && isNum(b.w) && isNum(b.h) && b.w > 0 && b.h > 0 && isNum(b.score));
    samples.push({ t: s.t, boxes: boxes as unknown as Track["samples"][number]["boxes"] });
  }
  return { fps: o.fps, width: o.width, height: o.height, samples };
}

/** ffprobe args: the first video stream's size and rotation. */
export function sizeArgs(path: string): string[] {
  return ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_tags=rotate:stream_side_data=rotation", "-print_format", "json", `file:${path}`];
}

/** The displayed picture size (a 90 or 270 degree rotation swaps width and height), as ffmpeg decodes it. */
export function parseDisplaySize(json: string): { width: number; height: number } {
  let s: { width?: unknown; height?: unknown; tags?: { rotate?: unknown }; side_data_list?: Array<{ rotation?: unknown }> } | undefined;
  try {
    s = (JSON.parse(json) as { streams?: Array<typeof s> }).streams?.[0];
  } catch {
    s = undefined;
  }
  if (!s || !isNum(s.width) || !isNum(s.height) || !(s.width > 0 && s.height > 0)) bad("This clip has no picture to reframe.", "no_video");
  const rotation = Number(s.side_data_list?.find((d) => d?.rotation !== undefined)?.rotation ?? s.tags?.rotate ?? 0);
  const quarter = Number.isFinite(rotation) && Math.abs(Math.round(rotation)) % 180 === 90;
  return quarter ? { width: s.height, height: s.width } : { width: s.width, height: s.height };
}

export interface ReframeDeps {
  engine?: (provider: string | undefined, config: StudioConfig) => Promise<ReframeEngine>;
  /** Tests only: storage, fake binaries and runner script, a disk check. */
  bucket?: () => Promise<PrivateBucket>;
  bins?: Partial<typeof BINS>;
  runnerPath?: string;
  statfs?: (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
}

/** The face track of `clip`'s source range: in a work folder, removed afterwards. */
export async function trackClip(bucket: PrivateBucket, companyId: string, input: ResolvedInput, clip: Pick<MediaClip, "in" | "out">, engine: ReframeEngine, deps: ReframeDeps = {}): Promise<Track> {
  return withRenderWorkdir(`rf-${randomUUID().slice(0, 8)}`, input.bytes, async (dir) => {
    const src = await downloadObjectToWorkdir(bucket, companyId, input.key, dir, "source.bin");
    if (engine.key === "local-face") {
      const run = await startRunner(["track", "--in", src.path, "--from", String(clip.in), "--to", String(clip.out)], { cwd: dir, timeoutSec: TRACK_TIMEOUT_SEC, killAfterSec: 10, captureStdout: true, bins: deps.bins, runnerPath: deps.runnerPath });
      const res = await run.done;
      if (res.outcome === "timeout") bad("Took too long; try a shorter part of the clip.", "timeout");
      if (res.outcome !== "ok" && res.outcome !== "nonzero") bad(`Face tracking stopped (${res.outcome}).`, "track_failed");
      return parseTrack(res.stdout);
    }
    const res = await runContained(sizeArgs(src.path), { tool: "ffprobe", captureStdout: true, cwd: dir, timeoutSec: 60, killAfterSec: 5, bins: deps.bins }).done;
    if (res.outcome !== "ok") bad(`Studio could not read this clip's picture (${res.outcome}).`, "no_video");
    return engine.track({ from: clip.in, to: clip.out, ...parseDisplaySize(res.stdout) });
  }, deps.statfs);
}

function pictureClip(doc: EditDoc, clipId: string): MediaClip {
  for (const t of doc.tracks) {
    for (const c of t.clips) {
      if (c.id !== clipId) continue;
      if ((t.kind === "video" || t.kind === "overlay") && "assetId" in c && c.assetId) return c as MediaClip;
      bad(`Clip ${clipId} is ${t.kind === "overlay" ? "a sticker" : `on a ${t.kind} track`}; pick a video clip to reframe.`);
    }
  }
  bad(`Clip ${clipId} is not in this video edit.`, "not_found");
}

/** The doc keeps 3 decimals of scale; rounding up keeps the picture covering the frame (the x/y limits only grow). */
export const savedScale = (scale: number) => Math.ceil(scale * 1000 - 1e-6) / 1000;

/** The one `setProps` op: the path's scale and x/y keys; the old framing (position, scale, crop, rotation keys) goes. */
export function reframeOps(clipId: string, path: ReframePath): unknown[] {
  return [{
    op: "setProps",
    clipId,
    props: {
      transform: { x: 0, y: 0, scale: savedScale(path.scale), rotate: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } },
      keyframes: { x: path.keyframes.x ?? [], y: path.keyframes.y ?? [], scale: [], rotate: [] },
    },
  }];
}

/** `video-edit-reframe`: clip `clipId` fills the edit's frame and follows the main face, saved at `baseRevision`. */
export async function reframeClipAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor, deps: ReframeDeps = {}) {
  const base = Number(params.baseRevision);
  if (!Number.isInteger(base) || base < 1) bad("baseRevision is required: the revision these changes start from.");
  const clipId = String(params.clipId ?? "").trim();
  if (!clipId) bad("clipId is required: the video clip to reframe.");
  const provider = typeof params.provider === "string" && params.provider.trim() ? params.provider.trim() : undefined;
  if (provider) resolveProvider("reframe", provider);

  const edit = await getVideoEdit(ctx, companyId, String(params.editId ?? "").trim());
  if (edit.revision !== base) throw new StudioError(`Someone saved this video edit since you opened it (now revision ${edit.revision}). Reload to see their changes.`, "edit_conflict");
  const clip = pictureClip(edit.doc, clipId);

  const scope = scopeOfRow({ client_kind: edit.client ? String(edit.client.kind) : null, client_ref: edit.client?.id ?? null });
  let input: ResolvedInput;
  try {
    [input] = await resolveInputs(ctx, companyId, scope, { ...edit.doc, tracks: [{ id: "src", kind: "video", clips: [clip] }] });
  } catch (e) {
    bad(e instanceof Error ? e.message : String(e), "unknown_asset");
  }
  if (input.kind !== "video") bad("Only a video clip can be reframed; a picture or sound file has no face track.");
  const config = new StudioConfig(ctx, companyId);
  const engine = await (deps.engine ?? reframeFor)(provider, config);
  const bucket = await (deps.bucket ?? (() => config.bucket()))();
  const track = await trackClip(bucket, companyId, input, clip, engine, deps);
  const path = reframePath(track, clip, edit.doc.project);
  const keys = { x: path.keyframes.x?.length ?? 0, y: path.keyframes.y?.length ?? 0 };
  const saved = await applyOpsAction(ctx, companyId, { editId: edit.id, baseRevision: base, ops: reframeOps(clipId, path) }, actor);
  const message = keys.x + keys.y > 0 ? "Following the face." : track.samples.some((s) => s.boxes.length) ? "The clip already fills the frame; scaled only." : NO_FACE;
  ctx.logger.info("Studio clip reframed", { companyId, editId: edit.id, clipId, provider: engine.key, scale: savedScale(path.scale), keys, by: actor.agentId ?? actor.userId ?? null });
  return { ...saved, reframe: { provider: engine.key, scale: savedScale(path.scale), keyframes: keys, message } };
}

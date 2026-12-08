/**
 * Semantic A-roll transcript & range cutting (`video-edit-transcript`, `video-edit-cut-ranges`).
 * Pairs word-level timestamps (from existing caption clips at $0 or via STT) with retake/false-start
 * detection so an agent can apply high-level editorial rules ("cut bad takes, restarts, and filler")
 * and ripple-cut every selected range atomically across all tracks using `silenceOps`.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { scopeOfRow } from "@partnersinbiz/pib-plugin-kit";
import { StudioError } from "../errors.js";
import { applyOpsAction } from "./actions.js";
import { defaultStt, extractClipAudio, timelineWords, type CaptionDeps } from "./auto-caption.js";
import { soundClip, text as str } from "./beats.js";
import { applyOps, MAX_OPS } from "./ops.js";
import { resolveInputs } from "./render-pipeline.js";
import { silenceOps, type Cut } from "./silence.js";
import { getVideoEdit, type EditActor } from "./store.js";
import type { SttWord } from "./stt.js";
import { clipDuration, editDuration, type CaptionClip, type EditDoc, type MediaClip } from "./timeline.js";

const ms = (n: number) => Math.round(n * 1000) / 1000;
const FILLERS = new Set(["um", "uh", "erm", "ah", "hmm", "mm", "like", "you know"]);
const RETAKE_RE = /\b(screwed up|messed up|let'?s restart|start over|take two|take 2|take three|take 3|wait no|cut that|redo that|from the top|let me try again)\b/i;

export interface TranscriptSegment {
  id: string;
  start: number;
  end: number;
  text: string;
  wordCount: number;
  pauseBeforeSec: number;
  flags: Array<"retake_phrase" | "repeated_start" | "filler_only" | "long_pause">;
}

function normWords(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z0-9\s']/g, "").trim().split(/\s+/).filter(Boolean);
}

/**
 * Groups absolute timeline words into speech utterances (splitting on pauses > 0.45 s or sentence-ending punctuation
 * followed by a pause > 0.2 s) and flags likely retakes, false starts, and filler-only segments.
 */
export function buildTranscriptSegments(words: readonly SttWord[], clipStart = 0): TranscriptSegment[] {
  if (!words.length) return [];
  const sorted = [...words].sort((a, b) => a.start - b.start);
  const groups: SttWord[][] = [];
  let cur: SttWord[] = [];
  for (const w of sorted) {
    const prev = cur[cur.length - 1];
    if (prev) {
      const gap = w.start - prev.end;
      const sentenceEnd = /[.?!]$/.test(prev.text.trim());
      if (gap > 0.45 || (sentenceEnd && gap > 0.2) || cur.length >= 28) {
        groups.push(cur);
        cur = [];
      }
    }
    cur.push(w);
  }
  if (cur.length) groups.push(cur);

  const segments: TranscriptSegment[] = groups.map((g, i) => {
    const start = ms(clipStart + g[0]!.start);
    const end = ms(clipStart + g[g.length - 1]!.end);
    const prevEnd = i > 0 ? ms(clipStart + groups[i - 1]![groups[i - 1]!.length - 1]!.end) : start;
    const pauseBeforeSec = ms(Math.max(0, start - prevEnd));
    const joined = g.map((w) => w.text.trim()).join(" ").trim();
    const nw = normWords(joined);
    const flags: TranscriptSegment["flags"] = [];
    if (RETAKE_RE.test(joined)) flags.push("retake_phrase");
    if (nw.length > 0 && nw.every((w) => FILLERS.has(w))) flags.push("filler_only");
    if (pauseBeforeSec >= 1.2) flags.push("long_pause");
    return { id: `seg-${i + 1}`, start, end, text: joined, wordCount: g.length, pauseBeforeSec, flags };
  });

  // Detect false starts where a segment's opening 3+ words are immediately repeated in the next take.
  for (let i = 0; i < segments.length - 1; i++) {
    const a = normWords(segments[i]!.text);
    const b = normWords(segments[i + 1]!.text);
    const k = Math.min(3, a.length, b.length);
    if (k >= 2 && a.length <= 16 && a.slice(0, k).join(" ") === b.slice(0, k).join(" ")) {
      if (!segments[i]!.flags.includes("repeated_start")) segments[i]!.flags.push("repeated_start");
    }
  }
  return segments;
}

/** Reads existing caption words that cover `clip` on any caption track, converted to clip-relative seconds. */
export function captionWordsForClip(doc: EditDoc, clip: Pick<MediaClip, "start" | "in" | "out" | "speed">): SttWord[] | null {
  const clipStart = clip.start;
  const clipEnd = ms(clip.start + clipDuration(clip as MediaClip));
  const collected: SttWord[] = [];
  for (const track of doc.tracks) {
    if (track.kind !== "caption") continue;
    for (const c of track.clips as CaptionClip[]) {
      for (const w of c.words) {
        const absStart = c.start + w.start;
        const absEnd = c.start + w.end;
        if (absEnd > clipStart && absStart < clipEnd) {
          collected.push({
            text: w.text,
            start: ms(Math.max(0, absStart - clipStart)),
            end: ms(Math.min(clipEnd - clipStart, absEnd - clipStart)),
          });
        }
      }
    }
  }
  return collected.length ? collected : null;
}

/** Normalizes, clamps, merges and frame-snaps timeline cut ranges inside `[clipStart, clipEnd]`. */
export function normalizeCutRanges(
  clip: Pick<MediaClip, "start" | "in" | "out" | "speed">,
  rawRanges: readonly { start: number; end: number }[],
  fps: number,
  padding = 0,
): Cut[] {
  const clipStart = clip.start;
  const clipEnd = ms(clip.start + clipDuration(clip as MediaClip));
  const snap = (t: number) => ms(Math.round(t * fps) / fps);
  const items: Cut[] = [];
  for (const r of rawRanges) {
    if (typeof r.start !== "number" || typeof r.end !== "number" || !Number.isFinite(r.start) || !Number.isFinite(r.end)) {
      throw new StudioError("Each range must have numeric start and end seconds.", "bad_edit");
    }
    if (r.end <= r.start) throw new StudioError(`Range end (${r.end}) must be after start (${r.start}).`, "bad_edit");
    const from = Math.max(clipStart, snap(r.start + padding));
    const to = Math.min(clipEnd, snap(r.end - padding));
    if (to - from < 1 / fps - 0.0005) continue;
    items.push({ from, to });
  }
  items.sort((a, b) => a.from - b.from);
  const merged: Cut[] = [];
  for (const c of items) {
    const last = merged[merged.length - 1];
    if (last && c.from <= last.to + 1 / fps) last.to = Math.max(last.to, c.to);
    else merged.push({ ...c });
  }
  return merged;
}

/** Converts `keepRanges` into the complementary `removeRanges` inside `[clipStart, clipEnd]`. */
export function invertKeepRanges(clip: Pick<MediaClip, "start" | "in" | "out" | "speed">, keepRanges: readonly { start: number; end: number }[]): Array<{ start: number; end: number }> {
  const clipStart = clip.start;
  const clipEnd = ms(clip.start + clipDuration(clip as MediaClip));
  const sorted = keepRanges
    .map((r) => {
      if (typeof r.start !== "number" || typeof r.end !== "number" || !Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start) {
        throw new StudioError("Each keepRange must have numeric start < end.", "bad_edit");
      }
      return { start: Math.max(clipStart, r.start), end: Math.min(clipEnd, r.end) };
    })
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start);
  if (!sorted.length) throw new StudioError("keepRanges leaves nothing of the clip.", "bad_edit");
  const remove: Array<{ start: number; end: number }> = [];
  let cursor = clipStart;
  for (const k of sorted) {
    if (k.start > cursor) remove.push({ start: cursor, end: k.start });
    cursor = Math.max(cursor, k.end);
  }
  if (cursor < clipEnd) remove.push({ start: cursor, end: clipEnd });
  return remove;
}

/** `video-edit-transcript`: returns numbered, timestamped speech segments with retake/false-start flags. */
export async function transcriptClipAction(
  ctx: PluginContext,
  companyId: string,
  params: Record<string, unknown>,
  deps: CaptionDeps = {},
) {
  const edit = await getVideoEdit(ctx, companyId, str(params.editId));
  const clipId = str(params.clipId);
  if (!clipId) throw new StudioError("clipId is required.", "bad_edit");
  const clip = soundClip(edit.doc, clipId);

  const existing = params.forceTranscribe === true ? null : captionWordsForClip(edit.doc, clip);
  let words: SttWord[];
  let source: "captions" | "stt";
  if (existing) {
    words = existing;
    source = "captions";
  } else {
    const scope = scopeOfRow({ client_kind: edit.client ? String(edit.client.kind) : null, client_ref: edit.client?.id ?? null });
    const [input] = await resolveInputs(ctx, companyId, scope, { ...edit.doc, tracks: [{ id: "src", kind: "video", clips: [clip] }] });
    if (!input || input.kind === "image") throw new StudioError("Pick a video or sound clip to transcribe.", "bad_edit");
    const provider = typeof params.provider === "string" && params.provider.trim() ? params.provider.trim() : undefined;
    const language = typeof params.language === "string" && params.language.trim() ? params.language.trim() : undefined;
    const span = ms(clip.out - clip.in);
    const wav = await (deps.extract ?? extractClipAudio)(ctx, companyId, input, clip.in, span);
    const stt = await (deps.stt ?? defaultStt)(ctx, companyId, provider);
    const heard = await stt.transcribe({ audio: wav, mimeType: "audio/wav", language });
    // `timelineWords` returns absolute timeline word timestamps; rebase to clipStart for `buildTranscriptSegments`.
    words = timelineWords(heard.words, clip).map((w) => ({ text: w.text, start: ms(Math.max(0, w.start - clip.start)), end: ms(Math.max(0, w.end - clip.start)) }));
    source = "stt";
  }

  const segments = buildTranscriptSegments(words, clip.start);
  const suggestedRemoveRanges = segments
    .filter((s) => s.flags.includes("retake_phrase") || s.flags.includes("repeated_start") || s.flags.includes("filler_only"))
    .map((s) => ({ start: s.start, end: s.end, segmentId: s.id, reasons: s.flags }));
  return {
    editId: edit.id,
    revision: edit.revision,
    clipId,
    clipStart: clip.start,
    clipEnd: ms(clip.start + clipDuration(clip)),
    source,
    segmentCount: segments.length,
    segments,
    suggestedRemoveRanges,
  };
}

/**
 * `video-edit-cut-ranges`: cuts explicit timeline ranges (e.g. bad takes, false starts, filler sentences) out of a
 * speech clip and ripples all other tracks in lockstep. Accepts `removeRanges` OR `keepRanges`.
 */
export async function cutRangesAction(
  ctx: PluginContext,
  companyId: string,
  params: Record<string, unknown>,
  actor: EditActor,
) {
  const base = Number(params.baseRevision);
  if (!Number.isInteger(base) || base < 1) throw new StudioError("baseRevision is required.", "bad_edit");
  const clipId = str(params.clipId);
  if (!clipId) throw new StudioError("clipId is required.", "bad_edit");
  const hasRemove = Array.isArray(params.removeRanges);
  const hasKeep = Array.isArray(params.keepRanges);
  if (hasRemove === hasKeep) throw new StudioError("Provide either removeRanges or keepRanges (not both).", "bad_edit");
  const padding = params.padding === undefined || params.padding === null ? 0 : Number(params.padding);
  if (!Number.isFinite(padding) || padding < 0 || padding > 0.5) throw new StudioError("padding must be between 0 and 0.5 seconds.", "bad_edit");

  const edit = await getVideoEdit(ctx, companyId, str(params.editId));
  if (edit.revision !== base) throw new StudioError(`Someone saved this video edit since you opened it (now revision ${edit.revision}). Reload to see their changes.`, "edit_conflict");
  const clip = soundClip(edit.doc, clipId);
  const rawRemove = hasKeep
    ? invertKeepRanges(clip, params.keepRanges as Array<{ start: number; end: number }>)
    : (params.removeRanges as Array<{ start: number; end: number }>);
  const cuts = normalizeCutRanges(clip, rawRemove, edit.doc.project.fps, padding);
  const clipEnd = ms(clip.start + clipDuration(clip));
  if (cuts.length === 1 && cuts[0]!.from <= clip.start + 0.001 && cuts[0]!.to >= clipEnd - 0.001) {
    throw new StudioError("These ranges would remove the entire clip; delete the clip instead.", "bad_edit");
  }
  const ops = silenceOps(edit.doc, clipId, cuts);
  if (ops.length > MAX_OPS) throw new StudioError(`Cutting these ranges takes ${ops.length} ops (max ${MAX_OPS}).`, "too_many");
  const after = applyOps(edit.doc, ops);
  const summary = { clipId, cuts: cuts.length, secondsRemoved: ms(cuts.reduce((s, c) => s + c.to - c.from, 0)) };
  if (params.dryRun === true || !ops.length) return { editId: edit.id, revision: edit.revision, ops, duration: editDuration(after), cutSummary: summary };
  const saved = await applyOpsAction(ctx, companyId, { editId: edit.id, baseRevision: base, ops }, actor);
  return { ...saved, ops, cutSummary: summary };
}

/**
 * Runner mode `matte` (PAR-10126 D5b0d): a person matte for a source range, the input to the cut-out composite.
 *
 *   node dist/ml/runner.mjs matte --engine local-fast --in <file> --from <s> --to <s> --out <file.mp4>
 *   node dist/ml/runner.mjs matte --engine local-fine --model <modnet.onnx> --in <file> --from <s> --to <s> --out <file.mp4>
 *
 * `--out` gets one H.264 MP4 twice the source height: the colour picture on top, the grey matte below (white = person),
 * audio copied (re-encoded to AAC only when MP4 cannot carry the source codec). Storage takes MP4/MOV only and H.264 has
 * no alpha, hence the stacked file. Three children through `io.ts` (own prlimit, same process group): ffprobe; a decoder
 * that writes RGB frames at the engine's size to the runner, which runs the engine's model per frame (`ENGINE_SPECS`:
 * `local-fast` MediaPipe selfie segmentation at 256x256; `local-fine` MODNet (PAR-15819) at 288 on the long side, kept
 * outside the repo, see external-models.ts); and an encoder that reads the source itself for colour and audio and the masks from stdin. Both video
 * chains use the same `fps` filter, so frame N of the matte belongs to frame N of the colour. stdout is one JSON line:
 *
 *   {"ok":true,"engine":"local-fast","width":1920,"height":1080,"fps":"30/1","frames":1800,"out":"/w/matte.mp4","bytes":51234567}
 */
import { existsSync, statSync } from "node:fs";
import type { InferenceSession, Tensor } from "onnxruntime-node";
import type { Writable } from "node:stream";
import { RunnerError } from "./errors.js";
import { startFfmpeg, type ChildOptions, type FfmpegChild } from "./io.js";
import { childFailed, frames, parseProbe, parseTrackArgs, readAll, type TrackArgs } from "./track.js";

/** Matting engines this runner knows; anything else exits `bad_engine`. */
export const ENGINES = ["local-fast", "local-fine"] as const;
export type Engine = (typeof ENGINES)[number];
/** `local-fast`'s square model size. */
export const MASK_SIZE = 256;
/** Highest frame rate kept; a faster source is resampled (both chains alike). */
export const MAX_FPS = 60;
/**
 * `local-fine`'s long side; both sides are multiples of 32 (MODNet's stride). Measured on the PAR-15795 busy clip
 * (hermes-vps-01, 4 threads): 512 costs 162 s per video minute, 320 68 s, 288 53 s with the same subject shape (30-32% of
 * the frame kept at each size); 256 starts to fill gaps. 288 keeps fine inside the 60 s per video minute alarm.
 */
export const FINE_LONG_SIDE = 288;

export interface FrameSize {
  w: number;
  h: number;
}

export interface EngineSpec {
  /** Model input and the output that holds the 0..1 alphas. */
  input: string;
  output: string;
  /** Model frame size for a source of this displayed size. */
  size(width: number, height: number): FrameSize;
  /** Pixel byte to model value: `byte * mul + add`. */
  mul: number;
  add: number;
  /** Highest frame rate this engine runs at; the cut-out keeps that rate. */
  maxFps: number;
}

const round32 = (n: number) => Math.max(32, Math.round(n / 32) * 32);

/** MODNet keeps the picture's shape: long side `FINE_LONG_SIDE`, each side to a multiple of 32. */
export function fineSize(width: number, height: number): FrameSize {
  const k = FINE_LONG_SIDE / Math.max(width, height);
  return { w: round32(width * k), h: round32(height * k) };
}

export const ENGINE_SPECS: Record<Engine, EngineSpec> = {
  // Selfie segmentation: stretched to 256x256 (bilinear, no pad), 0..1 (`do_rescale`, no normalise).
  "local-fast": { input: "pixel_values", output: "alphas", size: () => ({ w: MASK_SIZE, h: MASK_SIZE }), mul: 1 / 255, add: 0, maxFps: MAX_FPS },
  // MODNet (preprocessor_config.json): mean 0.5, std 0.5, so -1..1. About 35 ms a frame at 288 on 4 threads, hence 30 fps.
  "local-fine": { input: "input", output: "output", size: fineSize, mul: 1 / 127.5, add: -1, maxFps: 30 },
};
/** Audio codecs the MP4 muxer takes as they are. */
const MP4_AUDIO = new Set(["aac", "mp3", "opus", "ac3", "eac3", "alac", "flac"]);

export interface MatteArgs extends TrackArgs {
  engine: Engine;
  out: string;
  /** `local-fine` only: the MODNet file (outside the repo; the runner checks its SHA-256). */
  model?: string;
}

const FLAGS = ["--engine", "--out", "--model"] as const;

/** `--engine <e> [--model <file.onnx>] --in <file> --from <s> --to <s> --out <file.mp4>` in any order. */
export function parseMatteArgs(argv: string[]): MatteArgs {
  const rest: string[] = [];
  const got: Partial<Record<(typeof FLAGS)[number], string>> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [key, value] = [argv[i]!, argv[i + 1]];
    if ((FLAGS as readonly string[]).includes(key) && value !== undefined) {
      const flag = key as (typeof FLAGS)[number];
      if (got[flag] !== undefined) throw new RunnerError("usage", `bad argument ${key}`);
      got[flag] = value;
    } else rest.push(key, ...(value === undefined ? [] : [value]));
  }
  const range = parseTrackArgs(rest);
  const { "--engine": engine, "--out": out, "--model": model } = got;
  if (!out || out.startsWith("-") || !out.endsWith(".mp4")) throw new RunnerError("usage", "--out <file.mp4> is required");
  if (engine === undefined) throw new RunnerError("usage", "--engine is required");
  if (!(ENGINES as readonly string[]).includes(engine)) throw new RunnerError("bad_engine", `unknown engine ${engine.slice(0, 40)}`);
  if (engine === "local-fine" && (!model || !model.startsWith("/") || !model.endsWith(".onnx"))) throw new RunnerError("usage", "local-fine needs --model </abs/path.onnx>");
  if (engine !== "local-fine" && model !== undefined) throw new RunnerError("usage", `${engine} takes no --model`);
  return { ...range, engine: engine as Engine, out, ...(model ? { model } : {}) };
}

export function probeArgs(input: string): string[] {
  return ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate:stream_side_data=rotation:stream_tags=rotate", "-of", "json", input];
}

export interface MatteProbe {
  width: number;
  height: number;
  /** A rational `fps` filter value, e.g. "30000/1001". */
  fps: string;
  /** null: no audio stream. */
  audio: "copy" | "aac" | null;
}

/** First video stream (displayed size, rate) and first audio stream from ffprobe JSON. A rate over `maxFps` is capped. */
export function parseMatteProbe(text: string, maxFps = MAX_FPS): MatteProbe {
  let streams: Array<Record<string, unknown>> = [];
  try {
    streams = (JSON.parse(text) as { streams?: typeof streams }).streams ?? [];
  } catch {
    // parseProbe names it below.
  }
  const video = streams.find((s) => s.codec_type === "video");
  const { width, height } = parseProbe(JSON.stringify({ streams: video ? [video] : [] }));
  const rate = (s: unknown) => {
    const m = typeof s === "string" ? /^(\d{1,6})\/(\d{1,6})$/.exec(s) : null;
    return m && Number(m[2]) > 0 && Number(m[1]) / Number(m[2]) >= 1 ? { text: s as string, value: Number(m[1]) / Number(m[2]) } : null;
  };
  const r = rate(video?.avg_frame_rate) ?? rate(video?.r_frame_rate);
  if (!r) throw new RunnerError("bad_input", "no usable frame rate");
  const audio = streams.find((s) => s.codec_type === "audio");
  return { width, height, fps: r.value > maxFps ? `${maxFps}/1` : r.text, audio: audio ? (MP4_AUDIO.has(String(audio.codec_name)) ? "copy" : "aac") : null };
}

const sec = (n: number) => String(Math.round(n * 1000) / 1000);
const range = (a: TrackArgs) => ["-ss", sec(a.from), "-t", sec(a.to - a.from), "-i", a.input];

/** Range at the (capped) source rate, scaled to the model's size as RGB (bilinear resize, no pad). */
export function decodeArgs(a: TrackArgs, p: MatteProbe, size: FrameSize = { w: MASK_SIZE, h: MASK_SIZE }): string[] {
  return [
    "-nostdin", "-v", "error", "-threads", "4", ...range(a),
    "-an", "-sn", "-dn", "-filter_threads", "1",
    "-vf", `fps=${p.fps},scale=${size.w}:${size.h}:flags=bilinear`,
    "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
  ];
}

/** Colour and audio from the source, masks from stdin, scaled up and stacked below. Bitrate capped for the 200 MB limit. */
export function encodeArgs(a: MatteArgs, p: MatteProbe, size: FrameSize = { w: MASK_SIZE, h: MASK_SIZE }): string[] {
  const audio = p.audio === null ? [] : ["-map", "0:a:0", ...(p.audio === "copy" ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "192k"])];
  return [
    "-nostdin", "-v", "error", "-y", "-threads", "4", ...range(a),
    "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${size.w}x${size.h}`, "-framerate", p.fps, "-i", "pipe:0",
    "-filter_threads", "1",
    "-filter_complex",
    `[0:v:0]fps=${p.fps},format=yuv420p[c];[1:v]scale=${p.width}:${p.height}:flags=bilinear,format=yuv420p[m];[c][m]vstack=inputs=2:shortest=1[v]`,
    "-map", "[v]", ...audio,
    // Output `-threads`: the input one only limits the decoder. x264's default (1.5 per core) ran out of the child's
    // 2 GiB address space at 1920x2160 on a 16-core host ("malloc ... failed").
    "-c:v", "libx264", "-threads", "4", "-preset", "veryfast", "-crf", "23", "-maxrate", "8M", "-bufsize", "16M", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", a.out,
  ];
}

/** HWC RGB bytes to CHW float32 (`out` holds the three planes), `byte * mul + add`; 0..1 by default (`do_rescale`, no normalise). */
export function toChw01(frame: Uint8Array, out: Float32Array, mul = 1 / 255, add = 0): Float32Array {
  const plane = out.length / 3;
  for (let i = 0, p = 0; p < plane; p++, i += 3) {
    out[p] = frame[i]! * mul + add;
    out[plane + p] = frame[i + 1]! * mul + add;
    out[2 * plane + p] = frame[i + 2]! * mul + add;
  }
  return out;
}

/** Model alphas (0..1) to a fresh grey frame; fresh because the encoder's stdin may still hold the previous one. */
export function toGrey(alphas: Float32Array): Buffer {
  const out = Buffer.allocUnsafe(alphas.length);
  for (let i = 0; i < alphas.length; i++) out[i] = Math.round(Math.min(1, Math.max(0, alphas[i]!)) * 255);
  return out;
}

/** Writes with back-pressure; resolves false when the encoder has gone (its exit code names the failure). */
function write(stdin: Writable, buf: Buffer): Promise<boolean> {
  if (stdin.destroyed || stdin.writableEnded) return Promise.resolve(false);
  if (stdin.write(buf)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok: boolean) => () => {
      stdin.off("drain", onDrain).off("close", onClose);
      resolve(ok);
    };
    const onDrain = done(true);
    const onClose = done(false);
    stdin.once("drain", onDrain).once("close", onClose);
  });
}

export interface MatteDeps {
  ort: { Tensor: typeof Tensor };
  session: Pick<InferenceSession, "run">;
  /** Tests only. */
  start?: (args: string[], opts: ChildOptions) => FfmpegChild;
}

export async function matte(a: MatteArgs, deps: MatteDeps) {
  const start = deps.start ?? startFfmpeg;
  if (!existsSync(a.input)) throw new RunnerError("bad_input", `${a.input} does not exist`);
  const probe = start(probeArgs(a.input), { stdout: true, tool: "ffprobe" });
  const [text, probed] = await Promise.all([readAll(probe.stdout!), probe.done]);
  if (probed.exitCode !== 0) throw new RunnerError("bad_input", childFailed("ffprobe", probed));
  const spec = ENGINE_SPECS[a.engine];
  const p = parseMatteProbe(text, spec.maxFps);
  const size = spec.size(p.width, p.height);
  const plane = size.w * size.h;

  const encoder = start(encodeArgs(a, p, size), { stdin: true });
  const decoder = start(decodeArgs(a, p, size), { stdout: true });
  const chw = new Float32Array(3 * plane);
  let count = 0;
  let encoderGone = false;
  try {
    for await (const frame of frames(decoder.stdout!, plane * 3)) {
      const input = new deps.ort.Tensor("float32", toChw01(frame, chw, spec.mul, spec.add), [1, 3, size.h, size.w]);
      const out = (await deps.session.run({ [spec.input]: input })) as Record<string, { data: unknown }>;
      const alphas = out[spec.output]?.data;
      if (!(alphas instanceof Float32Array) || alphas.length !== plane) throw new RunnerError("model_bad", `${a.engine} returned no ${size.w}x${size.h} alphas`);
      count++;
      // The encoder stops at the shorter of its two inputs; a mask past that end is not needed.
      if (!(await write(encoder.stdin!, toGrey(alphas)))) {
        encoderGone = true;
        break;
      }
    }
  } finally {
    decoder.stdout?.destroy();
    encoder.stdin?.end();
  }
  const [decoded, encoded] = await Promise.all([decoder.done, encoder.done]);
  // An encoder failure ends the decoder through its broken pipe, so the encoder is the one to name.
  if (encoded.exitCode !== 0) throw new RunnerError("encode_failed", childFailed("ffmpeg encode", encoded));
  if (decoded.exitCode !== 0 && !encoderGone) throw new RunnerError("decode_failed", childFailed("ffmpeg decode", decoded));
  if (count === 0) throw new RunnerError("bad_input", `no frames between ${a.from} s and ${a.to} s`);
  return { ok: true as const, engine: a.engine, width: p.width, height: p.height, fps: p.fps, frames: count, out: a.out, bytes: statSync(a.out).size };
}

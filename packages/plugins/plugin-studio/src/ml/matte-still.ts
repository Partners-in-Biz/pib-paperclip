/**
 * Runner mode `matte-still` (PAR-21344): one still image in, the same picture out as a PNG with a real alpha channel.
 *
 *   node dist/ml/runner.mjs matte-still --model </abs/u2netp.onnx> --in <file.png|jpg|webp> --out <file.png>
 *
 * U-2-Net-p (external-models.ts `U2NETP`, kept outside the repo like MODNet) finds the foreground object at 320x320. Three
 * children through `io.ts`: ffprobe (displayed size), a decoder that writes the 320x320 RGB picture to the runner, and an
 * encoder that reads the source itself (so colours and size stay as they were) plus the grey mask from stdin, scales the
 * mask up to the source size and merges it as alpha. Not the video `matte` path: that one writes a stacked H.264 MP4. stdout:
 *
 *   {"ok":true,"engine":"u2netp","width":1024,"height":1024,"out":"/w/sticker.png","bytes":812345}
 */
import { existsSync, statSync } from "node:fs";
import type { InferenceSession, Tensor } from "onnxruntime-node";
import { RunnerError } from "./errors.js";
import { startFfmpeg, type ChildOptions, type FfmpegChild } from "./io.js";
import { childFailed, parseProbe, readAll } from "./track.js";

/** The model's square input size. */
export const STILL_SIZE = 320;
/** Source pixels at most (the encoder holds the picture as RGBA inside a 2 GiB child). */
export const MAX_PIXELS = 40_000_000;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

export interface StillArgs {
  input: string;
  out: string;
  model: string;
}

/** `--model </abs.onnx> --in <file> --out <file.png>` in any order, each once. */
export function parseStillArgs(argv: string[]): StillArgs {
  const got: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [key, value] = [argv[i]!, argv[i + 1]];
    if (!["--model", "--in", "--out"].includes(key) || value === undefined || got[key] !== undefined) throw new RunnerError("usage", `bad argument ${key}`);
    got[key] = value;
  }
  const { "--model": model, "--in": input, "--out": out } = got;
  if (!model || !model.startsWith("/") || !model.endsWith(".onnx")) throw new RunnerError("usage", "--model </abs/path.onnx> is required");
  if (!input || input.startsWith("-")) throw new RunnerError("usage", "--in <file> is required");
  if (!out || out.startsWith("-") || !out.endsWith(".png")) throw new RunnerError("usage", "--out <file.png> is required");
  return { input, out, model };
}

export const stillProbeArgs = (input: string): string[] => ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_side_data=rotation:stream_tags=rotate", "-of", "json", input];

/** The source scaled to the model's square as one RGB frame. */
export function stillDecodeArgs(input: string): string[] {
  return ["-nostdin", "-v", "error", "-i", input, "-an", "-sn", "-dn", "-vf", `scale=${STILL_SIZE}:${STILL_SIZE}:flags=bilinear`, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"];
}

/** The source as RGBA with the mask (stdin, gray, model size) scaled up to `size` as its alpha: one PNG. */
export function stillEncodeArgs(a: StillArgs, size: { width: number; height: number }): string[] {
  return [
    "-nostdin", "-v", "error", "-y", "-i", a.input,
    "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${STILL_SIZE}x${STILL_SIZE}`, "-framerate", "1", "-i", "pipe:0",
    "-filter_complex", `[0:v]format=rgba[c];[1:v]scale=${size.width}:${size.height}:flags=bicubic,format=gray[m];[c][m]alphamerge[v]`,
    "-map", "[v]", "-frames:v", "1", "-f", "image2", "-c:v", "png", a.out,
  ];
}

/** HWC RGB bytes to CHW float32 with the ImageNet mean/std (`input.1`). */
export function toChwImageNet(frame: Uint8Array, out = new Float32Array(3 * STILL_SIZE * STILL_SIZE)): Float32Array {
  const plane = STILL_SIZE * STILL_SIZE;
  for (let p = 0; p < plane; p++) for (let c = 0; c < 3; c++) out[c * plane + p] = (frame[p * 3 + c]! / 255 - MEAN[c]!) / STD[c]!;
  return out;
}

/** Saliency to 0..255 grey, min-max normalised; a flat output (nothing found) gives an all-transparent mask. */
export function toStillMask(saliency: Float32Array): Buffer {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of saliency) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const out = Buffer.alloc(saliency.length);
  const span = hi - lo;
  if (!(span > 1e-6)) return out;
  for (let i = 0; i < saliency.length; i++) out[i] = Math.round(((saliency[i]! - lo) / span) * 255);
  return out;
}

export interface StillDeps {
  ort: { Tensor: typeof Tensor };
  session: Pick<InferenceSession, "run" | "inputNames" | "outputNames">;
  /** Tests only. */
  start?: (args: string[], opts: ChildOptions) => FfmpegChild;
}

export async function matteStill(a: StillArgs, deps: StillDeps) {
  const start = deps.start ?? startFfmpeg;
  if (!existsSync(a.input)) throw new RunnerError("bad_input", `${a.input} does not exist`);
  const probe = start(stillProbeArgs(a.input), { stdout: true, tool: "ffprobe" });
  const [text, probed] = await Promise.all([readAll(probe.stdout!), probe.done]);
  if (probed.exitCode !== 0) throw new RunnerError("bad_input", childFailed("ffprobe", probed));
  const size = parseProbe(text);
  if (size.width * size.height > MAX_PIXELS) throw new RunnerError("bad_input", `picture is ${size.width}x${size.height}, over ${MAX_PIXELS / 1e6} megapixels`);

  const decoder = start(stillDecodeArgs(a.input), { stdout: true });
  const parts: Buffer[] = [];
  for await (const c of decoder.stdout!) parts.push(c as Buffer);
  const [decoded, frame] = [await decoder.done, Buffer.concat(parts)];
  if (decoded.exitCode !== 0) throw new RunnerError("decode_failed", childFailed("ffmpeg decode", decoded));
  if (frame.length !== STILL_SIZE * STILL_SIZE * 3) throw new RunnerError("bad_input", "no picture could be read");

  const input = new deps.ort.Tensor("float32", toChwImageNet(frame), [1, 3, STILL_SIZE, STILL_SIZE]);
  const out = (await deps.session.run({ [deps.session.inputNames[0]!]: input })) as Record<string, { data: unknown }>;
  const saliency = out[deps.session.outputNames[0]!]?.data;
  if (!(saliency instanceof Float32Array) || saliency.length !== STILL_SIZE * STILL_SIZE) throw new RunnerError("model_bad", `u2netp returned no ${STILL_SIZE}x${STILL_SIZE} mask`);

  const encoder = start(stillEncodeArgs(a, size), { stdin: true });
  encoder.stdin!.end(toStillMask(saliency));
  const encoded = await encoder.done;
  if (encoded.exitCode !== 0) throw new RunnerError("encode_failed", childFailed("ffmpeg encode", encoded));
  return { ok: true as const, engine: "u2netp" as const, width: size.width, height: size.height, out: a.out, bytes: statSync(a.out).size };
}

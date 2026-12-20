/**
 * The contained ML runner (PAR-10126 D5b). Built on its own to `dist/ml/runner.mjs` and the only code that loads
 * onnxruntime-node, which resolves from `dist/ml/node_modules` (a pruned linux-x64 CPU copy the build writes). The worker
 * bundle never imports this file, so the worker starts even when the native library is missing. Always started under the
 * containment line (`timeout -k`, `prlimit --as=6GiB --fsize=200MiB`, `nice -n 10`; T2 adds `runContained` tool "node").
 *
 *   node dist/ml/runner.mjs --selftest   load both models (hash-checked), run one zero frame through each, print one JSON line
 *   node dist/ml/runner.mjs track --in <file> --from <s> --to <s>   face boxes at 5 samples per second (`track.ts`)
 *   node dist/ml/runner.mjs matte --engine local-fast --in <file> --from <s> --to <s> --out <file.mp4>
 *                                   colour over grey matte, one MP4 (`matte.ts`)
 *   node dist/ml/runner.mjs matte-still --model <u2netp.onnx> --in <picture> --out <file.png>   PNG with alpha (`matte-still.ts`, PAR-21344)
 *   node dist/ml/runner.mjs matte --engine local-fine --model <modnet.onnx> ...   the same with MODNet (PAR-15819), a
 *                                   file outside the repo whose SHA-256 must equal the pin in external-models.ts
 *
 * Exit codes are named (`EXIT`); on failure stdout holds `{"ok":false,"code":"<name>","error":"..."}`.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, RunnerError, type ExitName } from "./errors.js";
import { parseTrackArgs, track } from "./track.js";
import { MODNET, U2NETP, type ExternalModel } from "./external-models.js";
import { matte, parseMatteArgs } from "./matte.js";
import { matteStill, parseStillArgs } from "./matte-still.js";

export { EXIT, RunnerError, type ExitName };

/** ONNX Runtime intra-op threads, the same 4 the ffmpeg runs use. */
export const THREADS = 4;


export interface ModelSpec {
  name: string;
  file: string;
  input: string;
  shape: number[];
}

/** The two small models shipped in `dist/ml/models` (see `ml-models/README.md`). */
export const MODELS: readonly ModelSpec[] = [
  { name: "yunet", file: "yunet.onnx", input: "input", shape: [1, 3, 640, 640] },
  { name: "selfie-segmentation", file: "selfie-segmentation.onnx", input: "pixel_values", shape: [1, 3, 256, 256] },
];


type Ort = typeof import("onnxruntime-node");

/** `dist/ml` when built (this file is `dist/ml/runner.mjs`). */
export function mlDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/** `SHA256SUMS` lines (`<hex>  <file>`) as a file -> hash map. */
export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{64}) [ *]?(\S+)$/.exec(line.trim());
    if (m) sums.set(m[2], m[1]);
  }
  return sums;
}

/** Loads onnxruntime-node from `<ml>/node_modules` only: a copy found anywhere else is not the one we ship. */
export function loadRuntime(ml: string): { ort: Ort; path: string } {
  const req = createRequire(join(ml, "runner.mjs"));
  let path: string;
  try {
    path = req.resolve("onnxruntime-node");
  } catch (e) {
    throw new RunnerError("runtime_missing", `onnxruntime-node not found beside ${ml}: ${(e as Error).message}`);
  }
  if (!path.startsWith(join(ml, "node_modules") + sep)) throw new RunnerError("runtime_missing", `onnxruntime-node resolved outside ${ml}/node_modules: ${path}`);
  try {
    return { ort: req("onnxruntime-node") as Ort, path };
  } catch (e) {
    throw new RunnerError("runtime_missing", `onnxruntime-node failed to load: ${(e as Error).message}`);
  }
}

/** Reads a model after checking its SHA-256 against `models/SHA256SUMS`. */
export function readModel(ml: string, spec: ModelSpec): { bytes: Buffer; sha256: string } {
  const dir = join(ml, "models");
  const file = join(dir, spec.file);
  const sumsFile = join(dir, "SHA256SUMS");
  if (!existsSync(file)) throw new RunnerError("model_missing", `${spec.file} is missing from ${dir}`);
  if (!existsSync(sumsFile)) throw new RunnerError("model_missing", `SHA256SUMS is missing from ${dir}`);
  const want = parseSums(readFileSync(sumsFile, "utf8")).get(spec.file);
  const bytes = readFileSync(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (!want) throw new RunnerError("model_bad", `${spec.file} has no line in SHA256SUMS`);
  if (sha256 !== want) throw new RunnerError("model_bad", `${spec.file} SHA-256 ${sha256} differs from SHA256SUMS ${want}`);
  return { bytes, sha256 };
}

/** Reads a model kept outside the repo (`--model`) after checking its SHA-256 against the pin in external-models.ts. */
export function readExternalModel(file: string, pin: ExternalModel): { bytes: Buffer; sha256: string } {
  if (!existsSync(file)) throw new RunnerError("model_missing", `${pin.file} is missing at ${file} (place it with dist/ml/fetch-model.mjs)`);
  const bytes = readFileSync(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== pin.sha256) throw new RunnerError("model_bad", `${file} SHA-256 ${sha256} differs from the pinned ${pin.sha256}`);
  return { bytes, sha256 };
}

function peakRssMb(): number | null {
  try {
    const m = /VmHWM:\s+(\d+)/.exec(readFileSync("/proc/self/status", "utf8"));
    return m ? Math.round(Number(m[1]) / 1024) : null;
  } catch {
    return null;
  }
}

export async function selftest(ml = mlDir()) {
  const { ort, path } = loadRuntime(ml);
  const models = [];
  for (const spec of MODELS) {
    const { bytes, sha256 } = readModel(ml, spec);
    const t0 = performance.now();
    let session;
    try {
      session = await ort.InferenceSession.create(bytes, { intraOpNumThreads: THREADS, interOpNumThreads: 1 });
    } catch (e) {
      throw new RunnerError("model_bad", `${spec.file} failed to load: ${(e as Error).message}`);
    }
    const loadMs = performance.now() - t0;
    const size = spec.shape.reduce((a, b) => a * b, 1);
    const t1 = performance.now();
    let outputs: string[];
    try {
      const out = await session.run({ [spec.input]: new ort.Tensor("float32", new Float32Array(size), spec.shape) });
      outputs = Object.keys(out);
    } catch (e) {
      throw new RunnerError("model_bad", `${spec.file} failed one zero frame: ${(e as Error).message}`);
    } finally {
      await session.release();
    }
    models.push({ name: spec.name, sha256, inputs: [spec.input], outputs, loadMs: Math.round(loadMs), runMs: Math.round(performance.now() - t1) });
  }
  return { ok: true as const, runtime: { onnxruntime: ort.env.versions.node ?? ort.env.versions.common, path }, threads: THREADS, models, peakRssMb: peakRssMb() };
}

/** One hash-checked model session for the length of `use`: a shipped model (`ModelSpec`) or a pinned outside file. */
async function withSession<T>(ml: string, model: ModelSpec | { path: string; pin: ExternalModel }, use: (ort: Ort, session: Awaited<ReturnType<Ort["InferenceSession"]["create"]>>) => Promise<T>): Promise<T> {
  const { ort } = loadRuntime(ml);
  const { bytes } = "pin" in model ? readExternalModel(model.path, model.pin) : readModel(ml, model);
  const name = "pin" in model ? model.pin.file : model.file;
  let session;
  try {
    session = await ort.InferenceSession.create(bytes, { intraOpNumThreads: THREADS, interOpNumThreads: 1 });
  } catch (e) {
    throw new RunnerError("model_bad", `${name} failed to load: ${(e as Error).message}`);
  }
  try {
    return await use(ort, session);
  } finally {
    await session.release();
  }
}

/** Face boxes for one range (`track.ts`); the YuNet model is hash-checked like the self-test. */
export async function runTrack(argv: string[], ml = mlDir()) {
  const args = parseTrackArgs(argv);
  return withSession(ml, MODELS[0]!, (ort, session) => track(args, { ort, session }));
}

/** Colour over matte for one range (`matte.ts`); arguments (and the engine) are checked before any model loads. */
export async function runMatte(argv: string[], ml = mlDir()) {
  const args = parseMatteArgs(argv);
  const model = args.engine === "local-fine" ? { path: args.model!, pin: MODNET } : MODELS[1]!;
  return withSession(ml, model, (ort, session) => matte(args, { ort, session }));
}

/** One still picture to a PNG with alpha (`matte-still.ts`); the U-2-Net-p file is outside the repo and its SHA-256 must equal the pin. */
export async function runMatteStill(argv: string[], ml = mlDir()) {
  const args = parseStillArgs(argv);
  return withSession(ml, { path: args.model, pin: U2NETP }, (ort, session) => matteStill(args, { ort, session }));
}

const USAGE = "usage: runner.mjs --selftest | track --in <file> --from <s> --to <s> | matte --engine local-fast|local-fine [--model <file.onnx>] --in <file> --from <s> --to <s> --out <file.mp4> | matte-still --model <u2netp.onnx> --in <file> --out <file.png>\n";

export async function main(argv: string[]): Promise<number> {
  const mode = argv[0];
  if (!((mode === "--selftest" && argv.length === 1) || mode === "track" || mode === "matte" || mode === "matte-still")) {
    process.stderr.write(USAGE);
    return EXIT.usage;
  }
  try {
    const result = mode === "track" ? await runTrack(argv.slice(1)) : mode === "matte" ? await runMatte(argv.slice(1)) : mode === "matte-still" ? await runMatteStill(argv.slice(1)) : await selftest();
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return EXIT.ok;
  } catch (e) {
    const code: ExitName = e instanceof RunnerError ? e.code : "model_bad";
    if (code === "usage") process.stderr.write(USAGE);
    process.stdout.write(`${JSON.stringify({ ok: false, code, error: (e as Error).message })}\n`);
    return EXIT[code];
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}

/**
 * Models too big for the repo (PAR-15819): MODNet for the `local-fine` cut-out. Pinned here (URL at a fixed Hugging Face
 * revision, size, SHA-256) and placed once per host by `node dist/ml/fetch-model.mjs` (src/ml/fetch-model.ts). Never
 * fetched at run time: until the file is in place with this hash, `local-fine` shows as not set up.
 *
 * Where: `PIB_STUDIO_MODELS_DIR`, else `<PAPERCLIP_HOME>/instances/<id>/data/studio-models`, beside (never inside)
 * Studio's `localRoot` (`data/studio-files`), whose daily sweep deletes every plain file a day old (storage.ts
 * `sweepLocalCopies`). `modelDirProblem` refuses a folder inside `localRoot`.
 *
 * No imports beyond node: the runner bundle and the fetch script use this file too.
 */
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export interface ExternalModel {
  /** The engine or runner mode that needs it. */
  engine: "local-fine" | "matte-still";
  /** File name in the model folder. */
  file: string;
  url: string;
  bytes: number;
  sha256: string;
  licence: string;
}

/** MODNet portrait matting, `onnx/model.onnx` (fp32) of huggingface.co/Xenova/modnet. Input `input` [1,3,H,W] in -1..1, output `output` [1,1,H,W]. */
export const MODNET: ExternalModel = {
  engine: "local-fine",
  file: "modnet.onnx",
  url: "https://huggingface.co/Xenova/modnet/resolve/fa2fa546052fba4c08921230a26cc69a333fca12/onnx/model.onnx",
  bytes: 25_888_640,
  sha256: "07c308cf0fc7e6e8b2065a12ed7fc07e1de8febb7dc7839d7b7f15dd66584df9",
  licence: "Apache-2.0 (github.com/ZHKKKe/MODNet; ONNX export huggingface.co/Xenova/modnet)",
};

/**
 * U-2-Net-p (small) general object matting for stickers (PAR-21344), `u2netp.onnx` from the rembg v0.0.0 release. Input
 * `input.1` [1,3,320,320] (ImageNet mean/std), output 0 [1,1,320,320] saliency, min-max normalised to 0..1 by the runner.
 */
export const U2NETP: ExternalModel = {
  engine: "matte-still",
  file: "u2netp.onnx",
  url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx",
  bytes: 4_574_861,
  sha256: "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8",
  licence: "Apache-2.0 (github.com/xuebinqin/U-2-Net)",
};

/** Pins by the name `fetch-model.mjs` takes. */
export const EXTERNAL_MODELS: Record<string, ExternalModel> = { modnet: MODNET, u2netp: U2NETP };

type Env = Record<string, string | undefined>;

/** The instance data folder, as storage.ts `localRoot` builds it. */
function dataDir(env: Env): string {
  return join(env.PAPERCLIP_HOME || join(homedir(), ".paperclip"), "instances", env.PAPERCLIP_INSTANCE_ID || "default", "data");
}

/** Where large models live on this host. */
export function externalModelDir(env: Env = process.env): string {
  return resolve(env.PIB_STUDIO_MODELS_DIR || join(dataDir(env), "studio-models"));
}

/** storage.ts `localRoot`, repeated so this file needs no import. */
export function studioFilesDir(env: Env = process.env): string {
  return resolve(env.PIB_STUDIO_WORKDIR || join(dataDir(env), "studio-files"));
}

/** A reason the folder cannot hold models (inside the swept `localRoot`), or null. */
export function modelDirProblem(dir: string, env: Env = process.env): string | null {
  const rel = relative(studioFilesDir(env), resolve(dir));
  const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  return inside ? `${dir} is inside Studio's file folder ${studioFilesDir(env)}, whose daily sweep deletes model files; use another PIB_STUDIO_MODELS_DIR.` : null;
}

export const externalModelPath = (m: ExternalModel, env: Env = process.env): string => join(externalModelDir(env), m.file);

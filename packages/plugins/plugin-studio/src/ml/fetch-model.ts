/**
 * Places the pinned models that are too big for the repo (PAR-15819: MODNet for `local-fine`) on this host. Built to
 * `dist/ml/fetch-model.mjs`, so it ships with the deploy (which copies `dist/` only). Run once per host, as the worker's
 * user, after a deploy that changes a pin; running it again is a no-op when the file already matches.
 *
 *   node dist/ml/fetch-model.mjs           download if missing or wrong, check the SHA-256, rename into place
 *   node dist/ml/fetch-model.mjs --check   only check; exit 1 when missing or wrong
 *
 * Folder: `PIB_STUDIO_MODELS_DIR` or `<PAPERCLIP_HOME>/instances/<id>/data/studio-models` (external-models.ts); a folder
 * inside Studio's swept `studio-files` is refused. The download goes to a `.part` file in the same folder and is renamed
 * only after the size and hash match, so a half file is never read as the model. Prints one JSON line.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXTERNAL_MODELS, externalModelDir, modelDirProblem, MODNET, type ExternalModel } from "./external-models.js";

export type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; body: ReadableStream<Uint8Array> | null }>;

async function sha256Of(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

export async function checkModel(dir: string, pin: ExternalModel): Promise<{ ok: boolean; path: string; problem?: string }> {
  const path = join(dir, pin.file);
  if (!existsSync(path)) return { ok: false, path, problem: "missing" };
  const sha = await sha256Of(path);
  return sha === pin.sha256 ? { ok: true, path } : { ok: false, path, problem: `SHA-256 ${sha} is not the pinned ${pin.sha256}` };
}

export async function fetchModel(opts: { dir?: string; pin?: ExternalModel; fetch?: FetchLike; env?: Record<string, string | undefined> } = {}) {
  const env = opts.env ?? process.env;
  const pin = opts.pin ?? MODNET;
  const dir = resolve(opts.dir ?? externalModelDir(env));
  const problem = modelDirProblem(dir, env);
  if (problem) throw new Error(problem);
  const before = await checkModel(dir, pin);
  if (before.ok) return { ok: true as const, file: before.path, sha256: pin.sha256, fetched: false };

  await mkdir(dir, { recursive: true });
  const part = join(dir, `.${pin.file}.${process.pid}.part`);
  const res = await (opts.fetch ?? (fetch as unknown as FetchLike))(pin.url);
  if (!res.ok || !res.body) throw new Error(`download of ${pin.url} failed: HTTP ${res.status}`);
  const h = createHash("sha256");
  let bytes = 0;
  const fh = await open(part, "w", 0o644);
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.byteLength;
      if (bytes > pin.bytes) throw new Error(`download is larger than the pinned ${pin.bytes} bytes`);
      h.update(chunk);
      await fh.write(chunk);
    }
    await fh.sync();
  } catch (e) {
    await fh.close();
    await rm(part, { force: true });
    throw e;
  }
  await fh.close();
  const sha256 = h.digest("hex");
  if (bytes !== pin.bytes || sha256 !== pin.sha256) {
    await rm(part, { force: true });
    throw new Error(`download does not match the pin: ${bytes} bytes, SHA-256 ${sha256} (want ${pin.bytes}, ${pin.sha256})`);
  }
  await rename(part, before.path);
  return { ok: true as const, file: before.path, sha256, fetched: true };
}

/** `fetch-model.mjs [--check] [modnet|u2netp ...]`: no name means MODNet, as before; each named model is placed or checked. */
export async function main(argv: string[]): Promise<number> {
  try {
    const check = argv[0] === "--check";
    const names = check ? argv.slice(1) : argv;
    const pins = names.length ? names.map((n) => EXTERNAL_MODELS[n] ?? (() => { throw new Error("usage: fetch-model.mjs [--check] [modnet|u2netp ...]"); })()) : [MODNET];
    let code = 0;
    for (const pin of pins) {
      if (check) {
        const dir = externalModelDir();
        const r = await checkModel(dir, pin);
        process.stdout.write(`${JSON.stringify({ ...r, problem: r.problem ?? modelDirProblem(dir) ?? undefined })}\n`);
        if (!(r.ok && !modelDirProblem(dir))) code = 1;
      } else process.stdout.write(`${JSON.stringify(await fetchModel({ pin }))}\n`);
    }
    return code;
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: (e as Error).message })}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}

/** MODNet outside the repo (PAR-15819): where it lives, and the fetch step that places it (fake downloads, temp folders). */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { externalModelDir, modelDirProblem, MODNET, studioFilesDir, type ExternalModel } from "../src/ml/external-models.js";
import { checkModel, fetchModel, type FetchLike } from "../src/ml/fetch-model.js";

const tmp = mkdtempSync(join(tmpdir(), "studio-fetch-model-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const body = Buffer.from("a tiny stand-in for modnet");
const pin: ExternalModel = { ...MODNET, bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") };
const serve = (bytes: Buffer, status = 200): FetchLike & { calls: string[] } => {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    return { ok: status === 200, status, body: status === 200 ? (new Blob([new Uint8Array(bytes)]).stream() as ReadableStream<Uint8Array>) : null };
  }) as FetchLike & { calls: string[] };
  f.calls = calls;
  return f;
};
const env = { PAPERCLIP_HOME: join(tmp, "home") };

describe("where MODNet lives", () => {
  it("defaults beside studio-files in the instance data folder; PIB_STUDIO_MODELS_DIR wins", () => {
    expect(externalModelDir(env)).toBe(join(tmp, "home/instances/default/data/studio-models"));
    expect(studioFilesDir(env)).toBe(join(tmp, "home/instances/default/data/studio-files"));
    expect(externalModelDir({ ...env, PAPERCLIP_INSTANCE_ID: "x", PIB_STUDIO_MODELS_DIR: "/srv/models" })).toBe("/srv/models");
  });

  it("refuses a folder inside studio-files (its daily sweep deletes files a day old), allows a sibling", () => {
    expect(modelDirProblem(externalModelDir(env), env)).toBeNull();
    expect(modelDirProblem(join(studioFilesDir(env), "models"), env)).toMatch(/inside Studio's file folder/);
    expect(modelDirProblem(studioFilesDir(env), env)).toMatch(/inside/);
    expect(modelDirProblem(join(tmp, "home/instances/default/data/studio-files-models"), env)).toBeNull();
    expect(modelDirProblem("/elsewhere", { PIB_STUDIO_WORKDIR: "/elsewhere/files" })).toBeNull();
  });

  it("pins the fp32 MODNet at a fixed Hugging Face revision", () => {
    expect(MODNET.url).toMatch(/^https:\/\/huggingface\.co\/Xenova\/modnet\/resolve\/[0-9a-f]{40}\/onnx\/model\.onnx$/);
    expect(MODNET.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(MODNET.file).toBe("modnet.onnx");
  });
});

describe("fetchModel", () => {
  it("downloads to a .part file, checks size and SHA-256, renames into place; a second run does not download", async () => {
    const dir = join(tmp, "ok");
    const f = serve(body);
    expect(await fetchModel({ dir, pin, fetch: f, env })).toEqual({ ok: true, file: join(dir, "modnet.onnx"), sha256: pin.sha256, fetched: true });
    expect(readFileSync(join(dir, "modnet.onnx")).equals(body)).toBe(true);
    expect(readdirSync(dir)).toEqual(["modnet.onnx"]);
    expect(await fetchModel({ dir, pin, fetch: f, env })).toMatchObject({ ok: true, fetched: false });
    expect(f.calls).toEqual([MODNET.url]);
    expect(await checkModel(dir, pin)).toMatchObject({ ok: true });
  });

  it("replaces a wrong file, and leaves nothing behind when the download does not match or fails", async () => {
    const dir = join(tmp, "bad");
    mkdirSync(dir);
    writeFileSync(join(dir, "modnet.onnx"), "old");
    expect(await checkModel(dir, pin)).toMatchObject({ ok: false, problem: expect.stringContaining("not the pinned") });
    await expect(fetchModel({ dir, pin, fetch: serve(Buffer.from("x".repeat(body.length))), env })).rejects.toThrow(/does not match the pin/);
    await expect(fetchModel({ dir, pin, fetch: serve(Buffer.concat([body, body])), env })).rejects.toThrow(/larger than the pinned/);
    await expect(fetchModel({ dir, pin, fetch: serve(body, 404), env })).rejects.toThrow(/HTTP 404/);
    expect(readdirSync(dir)).toEqual(["modnet.onnx"]);
    expect(readFileSync(join(dir, "modnet.onnx"), "utf8")).toBe("old");
    await fetchModel({ dir, pin, fetch: serve(body), env });
    expect(readFileSync(join(dir, "modnet.onnx")).equals(body)).toBe(true);
  });

  it("refuses a folder inside studio-files before downloading", async () => {
    const f = serve(body);
    const spy = vi.fn(f);
    await expect(fetchModel({ dir: join(studioFilesDir(env), "m"), pin, fetch: spy, env })).rejects.toThrow(/inside Studio's file folder/);
    expect(spy).not.toHaveBeenCalled();
    expect(existsSync(join(studioFilesDir(env), "m"))).toBe(false);
  });
});

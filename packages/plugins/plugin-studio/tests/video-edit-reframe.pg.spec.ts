/**
 * `video-edit-reframe` end to end (PAR-10271) on embedded Postgres: work folder, download, fake ffprobe or a fake
 * runner script under the real containment line, reframePath, one save through the ops path.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { PrivateBucket } from "../src/storage.js";
import { NO_FACE, type ReframeDeps } from "../src/video-edit/reframe.js";
import { normalizeEdit, type EditDoc, type MediaClip } from "../src/video-edit/timeline.js";
import { runVideoEditTool } from "../src/video-edit/tools.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const BUCKET: PrivateBucket = { accountId: "acct", bucket: "b", accessKeyId: "k", secretAccessKey: "s" };

const available = await embeddedAvailable();
let pg: Pg;
let ctx: PluginContext;
let scratch: string;
let deps: ReframeDeps;
let r2: Map<string, Uint8Array<ArrayBuffer>>;

beforeAll(async () => {
  if (!available) return;
  pg = await startPg();
  ctx = {
    db: pg.db,
    config: { get: async () => ({}) },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    state: { get: async () => null, set: async () => undefined, delete: async () => undefined },
    projects: { get: async () => null },
  } as unknown as PluginContext;
}, 120_000);

afterAll(async () => {
  if (available) await pg?.stop();
});

beforeEach(async () => {
  if (available) await pg.reset();
  scratch = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "reframe-spec-"));
  vi.stubEnv("PIB_STUDIO_WORKDIR", join(scratch, "work"));
  r2 = new Map();
  vi.stubGlobal("fetch", async (url: string) => {
    const body = r2.get(decodeURIComponent(new URL(url).pathname).replace(/^\/b\//, ""));
    return body ? new Response(body, { status: 200, headers: { "content-length": String(body.length) } }) : new Response(null, { status: 404 });
  });
  // Fake ffprobe: prints the `probe` field of the downloaded file (the last argument, `file:<path>`).
  const ffprobe = join(scratch, "fake-ffprobe");
  await writeFile(ffprobe, `#!${process.execPath}\nconst fs = require("fs");\nconst a = process.argv[process.argv.length - 1].replace(/^file:/, "");\nprocess.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(a, "utf8")).probe));\n`);
  await chmod(ffprobe, 0o755);
  deps = { bucket: async () => BUCKET, bins: { ffprobe }, statfs: async () => ({ bavail: 1e12, bsize: 1 }) };
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(scratch, { recursive: true, force: true });
});

async function addAsset(id: string, bytes?: Uint8Array<ArrayBuffer>) {
  const key = `studio/${CO}/own/${id}/v1.mp4`;
  const content = bytes ?? new TextEncoder().encode(JSON.stringify({ probe: { streams: [{ width: 1920, height: 1080 }] } }));
  await pg.db.execute(`INSERT INTO ${pg.db.namespace}.assets (id, company_id, name, kind, source) VALUES ($1, $2, 'talk.mp4', 'video', 'upload')`, [id, CO]);
  await pg.db.execute(`INSERT INTO ${pg.db.namespace}.asset_versions (asset_id, version, company_id, r2_key, mime, bytes, sha256) VALUES ($1, 1, $2, $3, 'video/mp4', $4, 'x')`, [id, CO, key, content.length]);
  r2.set(key, content);
}

const call = (name: string, params: Record<string, unknown>) => runVideoEditTool(ctx, name, params, { companyId: CO, agentId: "agent-1" }, { projectId: null }, { reframe: deps });

async function newEdit(bytes?: Uint8Array<ArrayBuffer>, out = 7): Promise<string> {
  await addAsset("talk", bytes);
  const clip = { id: "c1", assetId: "talk", version: 1, in: 1, out, start: 0, keyframes: { x: [{ t: 0, value: 50, ease: "linear" }, { t: 2, value: -50, ease: "linear" }] } };
  const created = (await call("video-edit-create", { title: "Talk", doc: { schemaVersion: 1, project: { size: "9:16", fps: 30 }, tracks: [{ id: "v", kind: "video", clips: [clip] }] } })) as { id: string; revision: number };
  expect(created.revision).toBe(1);
  return created.id;
}

type Reframed = { revision: number; doc: EditDoc; reframe: { provider: string; scale: number; keyframes: { x: number; y: number }; message: string } };
const clipOf = (d: EditDoc) => d.tracks[0]!.clips[0] as MediaClip;

describe.skipIf(!available)("video-edit-reframe end to end", () => {
  it("fake engine: one revision written, the doc normalises, old x keys replaced, work folder removed", async () => {
    vi.stubEnv("PIB_STUDIO_FAKE_PROVIDER", "1");
    const editId = await newEdit();
    const out = (await call("video-edit-reframe", { editId, baseRevision: 1, clipId: "c1" })) as Reframed;
    expect(out.revision).toBe(2);
    expect(out.reframe).toMatchObject({ provider: "fake", keyframes: { x: 1, y: 0 } });
    const saved = (await call("video-edit-get", { editId })) as { revision: number; doc: EditDoc };
    expect(saved.revision).toBe(2);
    expect(normalizeEdit(saved.doc)).toEqual(saved.doc);
    const c = clipOf(saved.doc);
    expect(c.transform.scale).toBe(out.reframe.scale);
    expect(c.keyframes?.x).toEqual([{ t: 0, value: 0, ease: "linear" }]);
    expect(await readdir(join(scratch, "work", "renders"))).toEqual([]);
  });

  it("stale revision: the usual conflict, nothing saved", async () => {
    vi.stubEnv("PIB_STUDIO_FAKE_PROVIDER", "1");
    const editId = await newEdit();
    await call("video-edit-apply-ops", { editId, baseRevision: 1, ops: [{ op: "move", clipId: "c1", start: 0.5 }] });
    await expect(call("video-edit-reframe", { editId, baseRevision: 1, clipId: "c1" })).rejects.toMatchObject({ code: "edit_conflict" });
    expect(((await call("video-edit-get", { editId })) as { revision: number }).revision).toBe(2);
  });

  it("centre: scale only, the x keys removed, and the no-face message", async () => {
    const editId = await newEdit();
    const out = (await call("video-edit-reframe", { editId, baseRevision: 1, clipId: "c1", provider: "centre" })) as Reframed;
    expect(out.reframe).toMatchObject({ provider: "centre", keyframes: { x: 0, y: 0 }, message: NO_FACE });
    expect(clipOf(out.doc).keyframes).toBeUndefined();
    expect(clipOf(out.doc).transform.scale).toBeGreaterThan(3);
  });

  it("local-face: runs the runner track mode on the clip's source range under containment", async () => {
    const argvFile = join(scratch, "runner-argv.json");
    const samples = Array.from({ length: 30 }, (_, i) => ({ t: 1 + i / 5, boxes: [{ x: 500 + i * 25, y: 300, w: 200, h: 250, score: 0.9 }] }));
    const runner = join(scratch, "fake-runner.mjs");
    await writeFile(runner, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(JSON.stringify(${JSON.stringify({ fps: 5, width: 1920, height: 1080, samples })}) + "\\n");\n`);
    deps = { ...deps, runnerPath: runner, engine: async () => ({ key: "local-face", track: async () => { throw new Error("not used"); } }) };
    const editId = await newEdit();
    const out = (await call("video-edit-reframe", { editId, baseRevision: 1, clipId: "c1" })) as Reframed;
    const argv = JSON.parse(await readFile(argvFile, "utf8")) as string[];
    expect(argv.slice(0, 2)).toEqual(["track", "--in"]);
    expect(argv[2]).toMatch(/\/renders\/r-rf-[0-9a-f]{8}-[^/]+\/source\.bin$/);
    expect(argv.slice(3)).toEqual(["--from", "1", "--to", "7"]);
    expect(out.reframe.provider).toBe("local-face");
    expect(out.reframe.keyframes.x).toBeGreaterThan(1);
    expect(out.reframe.message).toBe("Following the face.");
  });

  it("refuses an unknown clip and an unknown engine before any work", async () => {
    const editId = await newEdit();
    await expect(call("video-edit-reframe", { editId, baseRevision: 1, clipId: "nope" })).rejects.toMatchObject({ code: "not_found" });
    await expect(call("video-edit-reframe", { editId, baseRevision: 1, clipId: "c1", provider: "magic" })).rejects.toThrow(/Unknown provider/);
  });
});

// Real ffprobe and the built runner (`pnpm build`) on the T3 face fixture (640x360, 8 s, CC BY 4.0) under the production
// containment line. CI has no ffmpeg (PAR-10141): skipped there, output pasted on PAR-10271 from the server.
const fixture = new URL("./fixtures/face.mp4", import.meta.url);
const real = available && !process.env.CI && existsSync(new URL("../dist/ml/runner.mjs", import.meta.url)) && existsSync("/usr/bin/prlimit") && spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!real)("video-edit-reframe with the real runner (after pnpm build)", () => {
  it("tracks the fixture's face into x keys inside the cover limits, folder removed", async () => {
    deps = { bucket: async () => BUCKET, statfs: async () => ({ bavail: 1e12, bsize: 1 }), engine: async () => ({ key: "local-face", track: async () => { throw new Error("not used"); } }) };
    const editId = await newEdit(new Uint8Array(await readFile(fixture)), 8);
    const started = Date.now();
    const out = (await call("video-edit-reframe", { editId, baseRevision: 1, clipId: "c1" })) as Reframed;
    const c = clipOf(out.doc);
    const limit = (640 * (1920 / 360) - 1080) / 2; // shown width at cover scale minus the frame, halved
    process.stderr.write(`reframe real: ${Date.now() - started} ms, scale ${c.transform.scale}, x keys ${JSON.stringify(c.keyframes?.x)}\n`);
    expect(out.revision).toBe(2);
    expect(out.reframe.provider).toBe("local-face");
    expect(c.transform.scale).toBeCloseTo(3.161, 3);
    expect(c.keyframes?.x?.length).toBeGreaterThanOrEqual(1);
    for (const key of c.keyframes!.x!) expect(Math.abs(key.value)).toBeLessThanOrEqual(limit);
    expect(c.keyframes?.y).toBeUndefined();
    expect(await readdir(join(scratch, "work", "renders"))).toEqual([]);
  }, 120_000);
});

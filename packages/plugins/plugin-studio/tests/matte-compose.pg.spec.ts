/**
 * Matte execution (PAR-10126 D5b T12): background checks, runner call, archived matte asset, cut-out composite.
 * Fake processes run everywhere; the real ffmpeg composite and the real 10 s runner run need ffmpeg (and a built
 * dist/ml for the runner): CI skips them (PAR-10141), their output is pasted from pib-vps.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { listAssets, recordStoredAsset, type StoreInput } from "../src/assets.js";
import { Semaphore } from "../src/ml/slots.js";
import { assetKey, MAX_ASSET_BYTES } from "../src/storage.js";
import type { RunHandle, RunResult } from "../src/video-edit/ffmpeg.js";
import { externalModelPath, MODNET } from "../src/ml/external-models.js";
import { composeArgs, composeCutOut, createMatteExecutor, derivedAssetId, engineArgs, TOO_LARGE, type MatteDeps } from "../src/video-edit/matte-compose.js";
import { requestMatte } from "../src/video-edit/matte-jobs.js";
import { createMatteTicker } from "../src/video-edit/matte-tick.js";
import { assertAssets } from "../src/video-edit/store.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

// MODNet sits outside the repo (PAR-15819): these tests place it by saying so.
vi.mock("../src/providers/registry.js", async (orig) => ({ ...(await orig<typeof import("../src/providers/registry.js")>()), fineModelReady: () => true }));

const CO = "11111111-1111-4111-8111-111111111111";
const ACME = { kind: "company", id: "acme" } as const;
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
const available = await embeddedAvailable();
const hasFfmpeg = !process.env.CI && existsSync("/usr/bin/prlimit") && spawnSync("ffmpeg", ["-version"]).status === 0;
const pkg = fileURLToPath(new URL("..", import.meta.url));
const runnerBuilt = existsSync(join(pkg, "dist/ml/runner.mjs"));
const tmp = mkdtempSync(join(tmpdir(), "studio-matte-compose-"));
let pg: Pg;

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const ok = (over: Partial<RunResult> = {}): RunResult => ({ outcome: "ok", exitCode: 0, signal: null, stderrTail: "", stdout: "", durationMs: 1, ...over });
const handle = (result: RunResult, argv: string[] = []): RunHandle => ({ pgid: 4242, argv, done: Promise.resolve(result), cancel: () => undefined });
const outArg = (args: string[]) => args[args.indexOf("--out") + 1]!;

describe("composeArgs", () => {
  it("keys the top half by the grey bottom half over a colour or a picture, only checked values in the graph", () => {
    const colour = composeArgs("/w/matte.mp4", { kind: "colour", hex: "#1A2B3C" }, { width: 640, height: 360 }, "/w/cutout.mp4");
    const graph = colour[colour.indexOf("-filter_complex") + 1]!;
    expect(graph).toContain("[b]crop=640:360:0:360,format=gray[m];[fg][m]alphamerge[cut]");
    expect(graph).toContain("color=0x1A2B3C:t=fill[bg]");
    expect(colour).toEqual(expect.arrayContaining(["file:/w/matte.mp4", "file:/w/cutout.mp4", "0:a?"]));
    const picture = composeArgs("/w/matte.mp4", { kind: "image", path: "/w/background.png" }, { width: 640, height: 360 }, "/w/cutout.mp4");
    expect(picture.slice(1, 5)).toEqual(["-i", "file:/w/matte.mp4", "-i", "file:/w/background.png"]);
    expect(() => composeArgs("/w/m.mp4", { kind: "colour", hex: "red,movie=/etc/passwd" }, { width: 640, height: 360 }, "/w/o.mp4")).toThrow(/RRGGBB/);
    expect(() => composeArgs("/w/m.mp4", { kind: "colour", hex: "#000000" }, { width: 0, height: 360 }, "/w/o.mp4")).toThrow(/size/);
  });

  it("derives one stable uuid-shaped id per job and role", () => {
    expect(derivedAssetId("job-1", "matte")).toBe(derivedAssetId("job-1", "matte"));
    expect(derivedAssetId("job-1", "matte")).not.toBe(derivedAssetId("job-2", "matte"));
    expect(derivedAssetId("job-1", "matte")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe.skipIf(!available)("matte execution against real Postgres", () => {
  const T = (name: string) => `${pg.db.namespace}.${name}`;
  const ctx = { db: undefined as unknown, logger } as unknown as PluginContext;
  type Row = Record<string, unknown> & { params: Record<string, unknown> };
  const gen = async (id: string) => ((await pg.db.query(`SELECT * FROM ${T("generations")} WHERE id = $1`, [id])) as Row[])[0]!;
  const asset = async (id: string) => ((await pg.db.query(`SELECT * FROM ${T("assets")} WHERE id = $1`, [id])) as Array<Record<string, unknown>>)[0];

  async function addAsset(id: string, mime: string, client: { kind: string; id: string } | null = null) {
    await pg.db.execute(`INSERT INTO ${T("assets")} (id, company_id, client_kind, client_ref, name, kind, source) VALUES ($1, $2, $3, $4, $5, $6, 'upload')`, [id, CO, client?.kind ?? null, client?.id ?? null, `${id} file`, mime.split("/")[0]]);
    await pg.db.execute(`INSERT INTO ${T("asset_versions")} (asset_id, version, company_id, r2_key, mime, bytes, sha256) VALUES ($1, 1, $2, $3, $4, 10, 'x')`, [id, CO, `studio/${CO}/own/${id}/v1.bin`, mime]);
  }

  beforeEach(async () => {
    await pg.reset();
    (ctx as { db: unknown }).db = pg.db;
    await addAsset("video-1", "video/mp4");
    await addAsset("pic-own", "image/png");
    await addAsset("pic-acme", "image/png", ACME);
    const doc = { tracks: [{ id: "v", kind: "video", clips: [{ id: "c1", assetId: "video-1", version: 1, start: 0, in: 2, out: 6 }] }] };
    await pg.db.execute(`INSERT INTO ${T("video_edits")} (id, company_id, title, doc) VALUES ('e1', $1, 'Spring ad', $2)`, [CO, JSON.stringify(doc)]);
  });

  /** Fakes for every process and file step; the store records real asset rows (no bucket). */
  function fakes(over: Partial<MatteDeps> = {}) {
    const calls = { runner: [] as Array<{ args: string[]; timeoutSec?: number }>, run: [] as string[][], download: [] as string[], stored: [] as StoreInput[] };
    const deps: MatteDeps = {
      workdir: async (_id, _bytes, fn) => fn(mkdtempSync(join(tmp, "w-"))),
      download: async (_ctx, _co, key, dir, name) => {
        calls.download.push(key);
        writeFileSync(join(dir, name), "src");
        return { path: join(dir, name), bytes: 3 };
      },
      startRunner: async (args, opts) => {
        calls.runner.push({ args, timeoutSec: opts.timeoutSec });
        writeFileSync(outArg(args), "matte");
        return handle(ok(), args);
      },
      probe: async () => ({ durationSec: 4, width: 640, height: 720, fps: 30, videoCodec: "h264", audioCodec: null, hasVideo: true, hasAudio: false, formatName: "mp4", sizeBytes: 5 }),
      run: (args) => {
        calls.run.push(args);
        writeFileSync(args[args.length - 1]!.replace(/^file:/, ""), "cutout");
        return handle(ok(), args);
      },
      store: async (c, input) => {
        calls.stored.push(input);
        const { bytes, ...rest } = input;
        await recordStoredAsset(c, { ...rest, id: input.id!, key: assetKey(CO, input.scope, input.id!, 1, "mp4"), size: bytes.length, sha256: "x" });
        return input.id!;
      },
      ...over,
    };
    return { deps, calls };
  }

  async function runJob(deps: MatteDeps, background?: string, provider?: string) {
    const { generationId } = await requestMatte(ctx, CO, { editId: "e1", clipId: "c1", background, provider }, { agentId: "agent-1", runId: "run-1" });
    const ticker = createMatteTicker(ctx, { executor: createMatteExecutor(deps), slot: new Semaphore(1) });
    expect((await ticker.tick()).claimed).toBe(generationId);
    await ticker.settled();
    return generationId;
  }

  it("refuses an injected colour, a value starting with -, a video id and another client's picture as bad_request, before any row", async () => {
    for (const background of ["red,movie=/etc/passwd", "-filter_complex", "video-1", "pic-acme", "#12345", 42]) {
      await expect(requestMatte(ctx, CO, { editId: "e1", clipId: "c1", background }, {})).rejects.toMatchObject({ code: "bad_request" });
    }
    expect(await pg.db.query(`SELECT id FROM ${T("generations")}`)).toEqual([]);
  });

  it("re-checks a stored background before any argv: a tampered row fails bad_request with no download, runner or ffmpeg call", async () => {
    for (const bad of ["red,movie=/etc/passwd", "-i", "video-1", "pic-acme"]) {
      await pg.reset();
      await addAsset("video-1", "video/mp4");
      await addAsset("pic-acme", "image/png", ACME);
      await pg.db.execute(`INSERT INTO ${T("video_edits")} (id, company_id, title, doc) VALUES ('e1', $1, 'Spring ad', $2)`, [CO, JSON.stringify({ tracks: [{ id: "v", kind: "video", clips: [{ id: "c1", assetId: "video-1", version: 1, start: 0, in: 2, out: 6 }] }] })]);
      const { generationId } = await requestMatte(ctx, CO, { editId: "e1", clipId: "c1" }, {});
      await pg.db.execute(`UPDATE ${T("generations")} SET params = jsonb_set(params, '{background}', to_jsonb($2::text)) WHERE id = $1`, [generationId, bad]);
      const { deps, calls } = fakes();
      const ticker = createMatteTicker(ctx, { executor: createMatteExecutor(deps), slot: new Semaphore(1) });
      await ticker.tick();
      await ticker.settled();
      expect(await gen(generationId)).toMatchObject({ status: "failed", error_code: "bad_request" });
      expect(calls).toEqual({ runner: [], run: [], download: [], stored: [] });
    }
  });

  it("local-fine runs the runner with the pinned MODNet path outside the repo and 1200 s (PAR-15819)", async () => {
    const { deps, calls } = fakes();
    const id = await runJob(deps, "#112233", "local-fine");
    expect(await gen(id)).toMatchObject({ status: "succeeded", model: "local-fine" });
    expect(calls.runner[0]!.timeoutSec).toBe(1200);
    expect(calls.runner[0]!.args.slice(0, 5)).toEqual(["matte", "--engine", "local-fine", "--model", externalModelPath(MODNET)]);
    expect(engineArgs("local-fast")).toEqual(["--engine", "local-fast"]);
    expect(engineArgs("local-fine", () => "/m/modnet.onnx")).toEqual(["--engine", "local-fine", "--model", "/m/modnet.onnx"]);
  });

  it("a second cut-out of the same clip succeeds (the matte's source ref is per job)", async () => {
    const first = await runJob(fakes().deps, "#112233");
    const second = await runJob(fakes().deps, "#112233");
    expect(await gen(first)).toMatchObject({ status: "succeeded" });
    expect(await gen(second)).toMatchObject({ status: "succeeded", error_code: null });
  });

  it("runs the runner for the clip's range (600 s), archives the matte and stores the cut-out as the row's asset", async () => {
    const { deps, calls } = fakes();
    const id = await runJob(deps, "#112233");
    const matteId = derivedAssetId(id, "matte");
    expect(await gen(id)).toMatchObject({ status: "succeeded", asset_id: id, error_code: null });
    expect((await gen(id)).params).toMatchObject({ background: "#112233", matteAssetId: matteId, run: { pid: 4242 } });
    expect(calls.runner).toHaveLength(1);
    expect(calls.runner[0]!.timeoutSec).toBe(600);
    expect(calls.runner[0]!.args.slice(0, 3)).toEqual(["matte", "--engine", "local-fast"]);
    expect(calls.runner[0]!.args.slice(5, 9)).toEqual(["--from", "2.000", "--to", "6.000"]);
    expect(calls.run).toHaveLength(1);
    expect(calls.run[0]!.join(" ")).toContain("color=0x112233:t=fill");
    expect(await asset(matteId)).toMatchObject({ status: "archived", kind: "video", source: "edit", source_ref: `matte:video-1@1#${id}` });
    expect(await asset(id)).toMatchObject({ kind: "video", source: "generated", generation_id: id, source_ref: `cutout:${matteId}`, name: "video-1 file (cut-out)" });
    // The matte stays out of the library list but a recompose's assertAssets still takes it.
    const listed = (await listAssets(ctx, CO, {})).map((a) => a.id);
    expect(listed).toContain(id);
    expect(listed).not.toContain(matteId);
    expect((await listAssets(ctx, CO, { status: "archived" })).map((a) => a.id)).toEqual([matteId]);
    await expect(assertAssets(ctx, CO, null, [matteId, id])).resolves.toBeUndefined();
  });

  it("downloads an own-scope picture as the background", async () => {
    const { deps, calls } = fakes();
    const id = await runJob(deps, "pic-own");
    expect(await gen(id)).toMatchObject({ status: "succeeded", asset_id: id });
    expect(calls.download).toEqual([`studio/${CO}/own/video-1/v1.bin`, `studio/${CO}/own/pic-own/v1.bin`]);
    expect(calls.run[0]).toEqual(expect.arrayContaining(["-i", expect.stringMatching(/^file:.*background\.png$/)]));
  });

  it("fails the row with a clear message when the matte reaches 200 MB, and composites nothing", async () => {
    const { deps, calls } = fakes({
      startRunner: async (args) => {
        writeFileSync(outArg(args), "");
        truncateSync(outArg(args), MAX_ASSET_BYTES); // sparse: what the 200 MB FSIZE limit leaves behind
        return handle(ok({ outcome: "nonzero", exitCode: 9 }), args);
      },
    });
    const id = await runJob(deps);
    expect(await gen(id)).toMatchObject({ status: "failed", error_code: "too_large", error_message: TOO_LARGE, asset_id: null });
    expect(calls.run).toEqual([]);
    expect(calls.stored).toEqual([]);
  });

  it("fails the row with the same message when the cut-out reaches 200 MB", async () => {
    const { deps, calls } = fakes({
      run: (args) => {
        const out = args[args.length - 1]!.replace(/^file:/, "");
        writeFileSync(out, "");
        truncateSync(out, MAX_ASSET_BYTES);
        return handle(ok({ outcome: "rlimit", signal: "SIGXFSZ" }), args);
      },
    });
    const id = await runJob(deps);
    expect(await gen(id)).toMatchObject({ status: "failed", error_code: "too_large", error_message: TOO_LARGE });
    expect(calls.stored.map((s) => s.sourceRef)).toEqual([`matte:video-1@1#${id}`]);
  });

  it("maps a runner timeout to the too-long message", async () => {
    const { deps } = fakes({ startRunner: async (args) => handle(ok({ outcome: "timeout", exitCode: 124 }), args) });
    const id = await runJob(deps);
    expect(await gen(id)).toMatchObject({ status: "failed", error_code: "timeout", error_message: "Took too long; try a shorter part of the clip." });
  });

  it("refuses a source range longer than 180 s (a sped-up clip fits a 180 s edit)", async () => {
    const doc = { tracks: [{ id: "v", kind: "video", clips: [{ id: "c1", assetId: "video-1", version: 1, start: 0, in: 0, out: 200, speed: 2 }] }] };
    await pg.db.execute(`UPDATE ${T("video_edits")} SET doc = $1 WHERE id = 'e1'`, [JSON.stringify(doc)]);
    await expect(requestMatte(ctx, CO, { editId: "e1", clipId: "c1" }, {})).rejects.toMatchObject({ code: "bad_request" });
  });

  // Real processes: CI has no ffmpeg (PAR-10141); pasted from pib-vps.
  describe.skipIf(!hasFfmpeg)("real ffmpeg", () => {
    const pixel = (file: string, x: number, y: number) =>
      // 2x2 (yuv420p cannot crop to one pixel); the first RGB triple.
      [...spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `select=eq(n\\,0),crop=2:2:${x}:${y},format=rgb24`, "-frames:v", "1", "-f", "rawvideo", "pipe:1"]).stdout].slice(0, 3);

    it("composites a stacked matte over a colour and over a picture", async () => {
      const dir = mkdtempSync(join(tmp, "real-"));
      const matte = join(dir, "matte.mp4");
      // Top: grey picture; bottom: white square (person) in the middle of black.
      const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=320x240:d=1:r=10", "-f", "lavfi", "-i", "color=c=black:s=320x240:d=1:r=10",
        "-filter_complex", "[1:v]drawbox=x=110:y=70:w=100:h=100:color=white:t=fill[m];[0:v][m]vstack=inputs=2,format=yuv420p[v]", "-map", "[v]", "-c:v", "libx264", "-crf", "1", matte]);
      expect(made.status, made.stderr?.toString()).toBe(0);
      const out = await composeCutOut(ctx, { companyId: CO, dir, mattePath: matte, background: { kind: "colour", hex: "#FF0000" } });
      const corner = pixel(out, 4, 4);
      const middle = pixel(out, 160, 120);
      process.stderr.write(`real composite: corner rgb ${corner.join(",")}, middle rgb ${middle.join(",")}\n`);
      expect(corner[0]).toBeGreaterThan(200);
      expect(corner[1]).toBeLessThan(40);
      expect(Math.abs(middle[0]! - middle[1]!)).toBeLessThan(20); // grey person, not red

      const png = join(dir, "blue.png");
      expect(spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x48", "-frames:v", "1", png]).status).toBe(0);
      const download = vi.fn(async (_c: PluginContext, _co: string, _key: string, d: string, name: string) => {
        copyFileSync(png, join(d, name));
        return { path: join(d, name), bytes: 1 };
      });
      const out2 = await composeCutOut(ctx, { companyId: CO, dir, mattePath: matte, background: { kind: "image", assetId: "pic-own", version: 1, key: "k", mime: "image/png", bytes: 1 } }, { download });
      expect(pixel(out2, 4, 4)[2]).toBeGreaterThan(200);
    }, 60_000);

    it.skipIf(!runnerBuilt)("real 10 s run: runner matte, archived matte, cut-out over a colour", async () => {
      const dir = mkdtempSync(join(tmp, "real10-"));
      const clip = join(dir, "clip.mp4");
      const made = spawnSync("ffmpeg", ["-v", "error", "-stream_loop", "1", "-i", join(pkg, "tests/fixtures/face.mp4"), "-f", "lavfi", "-i", "sine=f=440:d=10", "-t", "10", "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-c:a", "aac", clip]);
      expect(made.status, made.stderr?.toString()).toBe(0);
      await pg.db.execute(`UPDATE ${T("video_edits")} SET doc = $1 WHERE id = 'e1'`, [JSON.stringify({ tracks: [{ id: "v", kind: "video", clips: [{ id: "c1", assetId: "video-1", version: 1, start: 0, in: 0, out: 10 }] }] })]);
      const sizes: Record<string, number> = {};
      const { deps } = fakes({
        download: async (_c, _co, _key, d, name) => {
          copyFileSync(clip, join(d, name));
          return { path: join(d, name), bytes: 1 };
        },
      });
      const store = deps.store!;
      deps.store = async (c, input) => {
        sizes[input.sourceRef ?? ""] = input.bytes.length;
        if (input.source === "generated") writeFileSync(join(tmp, "real10-cutout.mp4"), input.bytes);
        return store(c, input);
      };
      for (const k of ["startRunner", "run", "probe"] as const) delete deps[k];
      const t0 = Date.now();
      const id = await runJob(deps, "#00FF00");
      const row = await gen(id);
      const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height:format=duration", "-of", "json", join(tmp, "real10-cutout.mp4")], { encoding: "utf8" }).stdout;
      process.stderr.write(`real 10 s run: ${Date.now() - t0} ms, row ${row.status} asset ${row.asset_id}, matte asset ${(row.params as { matteAssetId?: string }).matteAssetId} status ${(await asset(derivedAssetId(id, "matte")))?.status}, sizes ${JSON.stringify(sizes)}\ncut-out probe ${probe}\n`);
      expect(row).toMatchObject({ status: "succeeded", asset_id: id });
      const streams = JSON.parse(probe).streams as Array<{ codec_type: string; width?: number; height?: number }>;
      expect(streams).toEqual(expect.arrayContaining([expect.objectContaining({ codec_type: "video", width: 640, height: 360 }), expect.objectContaining({ codec_type: "audio" })]));
      expect(Number(JSON.parse(probe).format.duration)).toBeCloseTo(10, 0);
    }, 300_000);
  });
});

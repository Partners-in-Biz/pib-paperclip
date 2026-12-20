/**
 * Runner `matte-still` mode (PAR-21344). Pure parts and `matteStill()` with fake children run in CI. The real runner on
 * tests/fixtures/sticker-disc.png needs a built dist/ml, ffmpeg and u2netp.onnx placed by dist/ml/fetch-model.mjs: CI
 * skips it, its output is pasted from pib-vps.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { externalModelPath, U2NETP } from "../src/ml/external-models.js";
import { main as fetchMain } from "../src/ml/fetch-model.js";
import type { ChildResult, FfmpegChild } from "../src/ml/io.js";
import { matteStill, parseStillArgs, STILL_SIZE, stillEncodeArgs, toChwImageNet, toStillMask } from "../src/ml/matte-still.js";
import { main } from "../src/ml/runner.js";

const pkg = fileURLToPath(new URL("..", import.meta.url));
const fixture = join(pkg, "tests/fixtures/sticker-disc.png");
const tmp = mkdtempSync(join(tmpdir(), "studio-ml-still-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const args = ["--model", "/m/u2netp.onnx", "--in", "/w/photo.jpg", "--out", "/w/sticker.png"];
const plane = STILL_SIZE * STILL_SIZE;

describe("parseStillArgs", () => {
  it("reads the three flags in any order", () => {
    expect(parseStillArgs(args)).toEqual({ model: "/m/u2netp.onnx", input: "/w/photo.jpg", out: "/w/sticker.png" });
    expect(parseStillArgs([...args.slice(4), ...args.slice(0, 4)])).toEqual({ model: "/m/u2netp.onnx", input: "/w/photo.jpg", out: "/w/sticker.png" });
  });

  it("refuses a missing, repeated, relative or non-PNG value", () => {
    for (const bad of [args.slice(2), [...args, "--in", "/x.png"], ["--model", "u2netp.onnx", ...args.slice(2)], ["--model", "/m/x.bin", ...args.slice(2)], [...args.slice(0, 5), "/w/sticker.jpg"], [...args, "--engine", "x"], [...args.slice(0, 3), "-evil", ...args.slice(4)]]) {
      expect(() => parseStillArgs(bad)).toThrow(expect.objectContaining({ code: "usage" }));
    }
  });
});

describe("pure parts", () => {
  it("normalises RGB with the ImageNet mean and std into CHW planes", () => {
    const chw = toChwImageNet(Uint8Array.from({ length: plane * 3 }, (_, i) => (i % 3 === 0 ? 255 : 0)));
    expect(chw[0]).toBeCloseTo((1 - 0.485) / 0.229, 4);
    expect(chw[plane]).toBeCloseTo((0 - 0.456) / 0.224, 4);
    expect(chw[2 * plane]).toBeCloseTo((0 - 0.406) / 0.225, 4);
  });

  it("min-max normalises the saliency to grey, and a flat output to fully transparent", () => {
    expect([...toStillMask(Float32Array.from([-2, 0, 2, 6]))]).toEqual([0, 64, 128, 255]);
    expect([...toStillMask(new Float32Array(4).fill(0.7))]).toEqual([0, 0, 0, 0]);
  });

  it("merges the scaled mask as alpha over the untouched source, writing one PNG", () => {
    const a = parseStillArgs(args);
    const joined = stillEncodeArgs(a, { width: 1024, height: 768 }).join(" ");
    expect(joined).toContain("-i /w/photo.jpg");
    expect(joined).toContain(`-pix_fmt gray -s ${STILL_SIZE}x${STILL_SIZE}`);
    expect(joined).toContain("scale=1024:768");
    expect(joined).toContain("alphamerge");
    expect(joined).toContain("-frames:v 1 -f image2 -c:v png /w/sticker.png");
  });
});

describe("matteStill with fake children and session", () => {
  const ok: ChildResult = { exitCode: 0, signal: null, stderrTail: "" };
  const out = join(tmp, "fake.png");
  writeFileSync(out, Buffer.alloc(777));
  const a = { model: "/m/u2netp.onnx", input: fixture, out };
  const ort = { Tensor: class { constructor(readonly type: string, readonly data: Float32Array, readonly dims: number[]) {} } } as never;
  const session = (data: Float32Array = new Float32Array(plane).fill(3)) => ({ inputNames: ["input.1"], outputNames: ["1959", "x"], run: vi.fn(async (_feeds: unknown) => ({ "1959": { data } })) });

  function fakeStart(opts: { size?: { width: number; height: number }; frame?: Buffer; decode?: ChildResult; encode?: ChildResult } = {}) {
    const written: Buffer[] = [];
    const tools: string[] = [];
    const start = (argv: string[], o: { tool?: string; stdin?: boolean }): FfmpegChild => {
      tools.push(o.tool ?? (o.stdin ? "encode" : "decode"));
      if (o.tool === "ffprobe") return { pid: 1, argv, stdin: null, stdout: Readable.from([Buffer.from(JSON.stringify({ streams: [{ width: 1024, height: 768, ...opts.size }] }))]), done: Promise.resolve(ok) };
      if (o.stdin) {
        const stdin = new PassThrough();
        stdin.on("data", (c: Buffer) => written.push(c));
        return { pid: 2, argv, stdin, stdout: null, done: new Promise((r) => stdin.on("end", () => r(opts.encode ?? ok))) };
      }
      return { pid: 3, argv, stdin: null, stdout: Readable.from([opts.frame ?? Buffer.alloc(plane * 3)]), done: Promise.resolve(opts.decode ?? ok) };
    };
    return { start, written, tools };
  }

  it("runs the model once on the 320x320 picture and writes one grey mask to the encoder", async () => {
    const f = fakeStart();
    const s = session(Float32Array.from({ length: plane }, (_, i) => (i % 2 ? 1 : 0)));
    const r = await matteStill(a, { ort, session: s as never, start: f.start });
    expect(s.run).toHaveBeenCalledTimes(1);
    expect(Object.keys(s.run.mock.calls[0]![0] as object)).toEqual(["input.1"]);
    expect(f.tools).toEqual(["ffprobe", "decode", "encode"]);
    expect(Buffer.concat(f.written).length).toBe(plane);
    expect(r).toEqual({ ok: true, engine: "u2netp", width: 1024, height: 768, out, bytes: 777 });
  });

  it("names a failed decode, a failed encode, a missing input, a bad model output and a huge picture", async () => {
    const boom: ChildResult = { exitCode: 1, signal: null, stderrTail: "boom" };
    await expect(matteStill(a, { ort, session: session() as never, start: fakeStart({ decode: boom }).start })).rejects.toMatchObject({ code: "decode_failed" });
    await expect(matteStill(a, { ort, session: session() as never, start: fakeStart({ encode: boom }).start })).rejects.toMatchObject({ code: "encode_failed" });
    await expect(matteStill({ ...a, input: "/nope/missing.png" }, { ort, session: session() as never, start: fakeStart().start })).rejects.toMatchObject({ code: "bad_input" });
    await expect(matteStill(a, { ort, session: session(new Float32Array(4)) as never, start: fakeStart().start })).rejects.toMatchObject({ code: "model_bad" });
    await expect(matteStill(a, { ort, session: session() as never, start: fakeStart({ size: { width: 8000, height: 6000 } }).start })).rejects.toMatchObject({ code: "bad_input" });
    await expect(matteStill(a, { ort, session: session() as never, start: fakeStart({ frame: Buffer.alloc(10) }).start })).rejects.toMatchObject({ code: "bad_input" });
  });
});

describe("runner main and the fetch script", () => {
  it("takes matte-still and checks its arguments before any model loads (exit 2)", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      expect(await main(["matte-still", "--model", "relative.onnx", "--in", fixture, "--out", join(tmp, "o.png")])).toBe(2);
      expect(String(write.mock.calls[0]![0])).toContain('"code":"usage"');
      stderr.mockRestore();
    } finally {
      write.mockRestore();
    }
  });

  it("fetch-model.mjs names u2netp and refuses an unknown model", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await fetchMain(["--check", "nope"])).toBe(1);
      expect(String(write.mock.calls[0]![0])).toContain("usage");
    } finally {
      write.mockRestore();
    }
    expect(U2NETP).toMatchObject({ file: "u2netp.onnx", bytes: 4_574_861, engine: "matte-still" });
  });
});

const runner = join(pkg, "dist/ml/runner.mjs");
const real = !process.env.CI && existsSync(runner) && existsSync("/usr/bin/prlimit") && existsSync(externalModelPath(U2NETP)) && spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!real)("runner.mjs matte-still (real process, after pnpm build)", () => {
  it("cuts the disc out: opaque inside, transparent outside, the PNG has an alpha channel at the source size", () => {
    const outFile = join(tmp, "sticker.png");
    const r = spawnSync("/usr/bin/timeout", ["-k", "30", "300", "/usr/bin/prlimit", `--as=${6 * 1024 ** 3}`, "--fsize=209715200", "--", process.execPath, runner, "matte-still", "--model", externalModelPath(U2NETP), "--in", fixture, "--out", outFile], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, engine: "u2netp", width: 640, height: 480 });
    const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=pix_fmt,width,height", "-of", "csv=p=0", outFile], { encoding: "utf8" }).stdout.trim();
    expect(probe).toBe("640,480,rgba");
    const alpha = spawnSync("ffmpeg", ["-v", "error", "-i", outFile, "-vf", "alphaextract,format=gray", "-frames:v", "1", "-f", "rawvideo", "pipe:1"], { maxBuffer: 1 << 24 }).stdout;
    expect(alpha.length).toBe(640 * 480);
    const at = (x: number, y: number) => alpha[y * 640 + x]!;
    for (const [x, y] of [[320, 240], [250, 200], [400, 300], [320, 120]] as const) expect(at(x, y)).toBeGreaterThanOrEqual(250);
    for (const [x, y] of [[5, 5], [635, 5], [5, 475], [635, 475], [100, 240], [540, 240]] as const) expect(at(x, y)).toBeLessThanOrEqual(5);
  });
});

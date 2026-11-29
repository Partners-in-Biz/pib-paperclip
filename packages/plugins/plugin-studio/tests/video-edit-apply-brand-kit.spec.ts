/** Apply brand kit ops (PAR-10186): placement, idempotence, undo, and a real render probe of the logo's corner. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BRAND_IDS, brandKitOps, LOGO_MARGIN, LOGO_SIZE, logoTransform, type BrandPlan } from "../src/video-edit/apply-brand-kit.js";
import { compileVideo, inputKey, type CompileInputs } from "../src/video-edit/compile-video.js";
import { applyOps } from "../src/video-edit/ops.js";
import { clipDuration, normalizeEdit, type Clip, type EditDoc } from "../src/video-edit/timeline.js";

const media = (id: string, assetId: string, start: number, out: number, extra: Record<string, unknown> = {}) => ({ id, assetId, version: 1, start, in: 0, out, ...extra });
const before = normalizeEdit({
  project: { size: "9:16", fps: 30 },
  tracks: [
    { id: "v", kind: "video", clips: [media("c1", "clip-1", 0, 3), media("c2", "clip-2", 3, 2, { look: { id: "warm", intensity: 0.5 } })] },
    { id: "t", kind: "text", clips: [{ id: "title", text: "Hello", start: 0.5, duration: 2, font: null, color: "#FFFFFF" }] },
    { id: "cap", kind: "caption", clips: [{ id: "cap1", start: 1, style: "plain", words: [{ text: "hi", start: 0, end: 0.4 }] }] },
    { id: "a", kind: "audio", clips: [media("music", "song", 0, 5)] },
  ],
});
const PLAN: BrandPlan = {
  logo: { assetId: "logo", version: 2, width: 400, height: 200, corner: "top-right" },
  intro: { assetId: "intro", version: 1, duration: 1.5 },
  outro: { assetId: "outro", version: 1, duration: 2 },
  text: { font: "serif", color: "#aa0000" },
  captionStyle: "karaoke",
  look: "teal-orange",
};
const clipOf = (doc: EditDoc, id: string) => doc.tracks.flatMap((t) => t.clips as Clip[]).find((c) => c.id === id)!;

describe("brandKitOps", () => {
  it("puts the intro first, the outro cross-faded after the last clip, the logo over the content, and styles text, captions and look", () => {
    const { doc } = brandKitOps(before, PLAN);
    const main = doc.tracks.find((t) => t.id === "v")!;
    expect(main.clips.map((c) => [c.id, c.start])).toEqual([[BRAND_IDS.intro, 0], ["c1", 1.5], ["c2", 4.5], [BRAND_IDS.outro, 6]]);
    expect(clipOf(doc, BRAND_IDS.outro)).toMatchObject({ assetId: "outro", in: 0, out: 2, transitionIn: { type: "fade", duration: 0.5 } });
    // Every track moved with the intro; caption words stay relative to their clip.
    expect([clipOf(doc, "title").start, clipOf(doc, "cap1").start, clipOf(doc, "music").start]).toEqual([2, 2.5, 1.5]);
    const logoTrack = doc.tracks.at(-1)!;
    expect(logoTrack).toMatchObject({ id: BRAND_IDS.logoTrack, kind: "overlay" });
    expect(logoTrack.clips).toEqual([expect.objectContaining({ id: BRAND_IDS.logo, assetId: "logo", version: 2, start: 1.5, in: 0, out: 4.5 })]);
    expect(clipOf(doc, "title")).toMatchObject({ font: "serif", color: "#AA0000" });
    expect(clipOf(doc, "cap1")).toMatchObject({ style: "karaoke" });
    for (const id of ["c1", "c2"]) expect(clipOf(doc, id)).toMatchObject({ look: { pack: "pib-basic", id: "teal-orange", intensity: 1 } });
    expect("look" in clipOf(doc, BRAND_IDS.outro)).toBe(false);
  });

  it("is idempotent: the same kit again gives no ops", () => {
    const { doc } = brandKitOps(before, PLAN);
    expect(brandKitOps(doc, PLAN)).toEqual({ ops: [], undo: [], doc });
  });

  it("undo puts the edit back, after a first apply and after a re-apply with a longer intro", () => {
    const first = brandKitOps(before, PLAN);
    expect(applyOps(first.doc, first.undo)).toEqual(before);
    const longer = { ...PLAN, intro: { ...PLAN.intro!, duration: 2.5 }, logo: { ...PLAN.logo!, corner: "bottom-left" as const } };
    const again = brandKitOps(first.doc, longer);
    expect(clipOf(again.doc, "c1").start).toBe(2.5); // moved by the change in intro length only
    expect(clipOf(again.doc, BRAND_IDS.logo).start).toBe(2.5);
    expect(again.doc.tracks.filter((t) => t.id === BRAND_IDS.logoTrack)).toHaveLength(1);
    expect(applyOps(again.doc, again.undo)).toEqual(first.doc);
  });

  it("applies only the parts in the plan", () => {
    const { doc, ops } = brandKitOps(before, { captionStyle: "bold" });
    expect(ops).toEqual([{ op: "setProps", clipId: "cap1", props: { style: "bold" } }]);
    expect(doc.tracks.map((t) => t.id)).toEqual(["v", "t", "cap", "a"]);
  });

  it("refuses an intro on an edit with no video track and a logo with nothing under it", () => {
    const audioOnly = normalizeEdit({ tracks: [{ id: "a", kind: "audio", clips: [media("m", "song", 0, 2)] }] });
    expect(() => brandKitOps(audioOnly, { intro: PLAN.intro })).toThrow(/no video track/);
    expect(() => brandKitOps(normalizeEdit({ tracks: [] }), { logo: PLAN.logo })).toThrow(/nothing on the timeline/);
  });
});

describe("logoTransform", () => {
  it("fits the logo in a square of LOGO_SIZE of the short side, LOGO_MARGIN from the corner", () => {
    const p = { width: 1080, height: 1920 };
    // box 194.4 x 97.2, margin 43.2: x = (1080 - 194.4) / 2 - 43.2, y = (1920 - 97.2) / 2 - 43.2.
    expect([LOGO_SIZE, LOGO_MARGIN]).toEqual([0.18, 0.04]);
    expect(logoTransform(p, 400, 200, "top-left")).toEqual({ x: -399.6, y: -868.2, scale: 0.18 });
    expect(logoTransform(p, 400, 200, "bottom-right")).toEqual({ x: 399.6, y: 868.2, scale: 0.18 });
    // A tall logo on a wide frame is bound by its height.
    expect(logoTransform({ width: 1920, height: 1080 }, 100, 200, "top-right").scale).toBe(LOGO_SIZE);
  });
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
describe.skipIf(!hasFfmpeg)("logo position in a real render", () => {
  const W = 1080;
  const H = 1920;
  let dir = "";
  const inputs: CompileInputs = { [inputKey("base", 1)]: { path: "base.mp4", kind: "video" }, [inputKey("logo", 2)]: { path: "logo.png", kind: "image" } };
  const run = (args: string[]) => expect(spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { cwd: dir }).status).toBe(0);
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "studio-brand-"));
    run(["-f", "lavfi", "-i", "color=c=black:s=108x192:r=30:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "base.mp4"]);
    run(["-f", "lavfi", "-i", "color=c=red:s=400x200,format=rgba", "-frames:v", "1", "logo.png"]);
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** The box of reddish pixels in frame 5 of the edit with the logo at `corner`. */
  function logoBox(corner: "top-left" | "bottom-right") {
    const edit = normalizeEdit({ project: { size: "9:16", fps: 30 }, tracks: [{ id: "v", kind: "video", clips: [media("b", "base", 0, 1)] }] });
    const { doc } = brandKitOps(edit, { logo: { ...PLAN.logo!, corner } });
    const compiled = compileVideo(doc, inputs, "out.mp4");
    for (const f of compiled.files) writeFileSync(join(dir, f.name), f.content);
    run(compiled.args.filter((a) => a !== "-hide_banner" && a !== "-nostdin" && a !== "-y"));
    const r = spawnSync("ffmpeg", ["-v", "error", "-i", "out.mp4", "-vf", "select='eq(n,5)',format=rgb24", "-frames:v", "1", "-f", "rawvideo", "-"], { cwd: dir, maxBuffer: 1 << 24 });
    expect(r.stdout.length).toBe(W * H * 3);
    let [x0, y0, x1, y1] = [W, H, -1, -1];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      if (r.stdout[i]! > 128 && r.stdout[i + 1]! < 80) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    }
    return { x0, y0, x1, y1, clip: clipDuration(doc.tracks.at(-1)!.clips[0] as Clip) };
  }

  // Expected: a 2:1 logo is LOGO_SIZE x 1080 = 194.4 px wide, 97.2 tall, 43.2 px from the corner. Tolerance 3 px:
  // the scale filter rounds to even sizes and 4:2:0 chroma smears the edge by about a pixel.
  it.each([
    ["top-left", { x0: 43.2, y0: 43.2 }],
    ["bottom-right", { x1: W - 43.2, y1: H - 43.2 }],
  ] as const)("%s", (corner, want) => {
    const box = logoBox(corner);
    expect(box.clip).toBe(1);
    expect(Math.abs(box.x1 - box.x0 + 1 - 194.4)).toBeLessThanOrEqual(3);
    expect(Math.abs(box.y1 - box.y0 + 1 - 97.2)).toBeLessThanOrEqual(3);
    for (const [k, v] of Object.entries(want)) expect(Math.abs(box[k as keyof typeof box] - v), `${k} = ${box[k as keyof typeof box]}`).toBeLessThanOrEqual(3);
  }, 60_000);
});

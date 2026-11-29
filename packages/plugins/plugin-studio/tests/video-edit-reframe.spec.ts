import { describe, expect, it } from "vitest";
import type { Track } from "../src/ml/track.js";
import { fakeReframeTrack } from "../src/providers/registry.js";
import { STUDIO_TOOLS } from "../src/tools.js";
import { buildPreviewPlan, frameAt } from "../src/ui/editor/preview-plan.js";
import { compileVideo, inputKey, type CompileInputs } from "../src/video-edit/compile-video.js";
import { valueAt } from "../src/video-edit/keyframes.js";
import { applyOps } from "../src/video-edit/ops.js";
import { parseDisplaySize, parseTrack, reframeOps, savedScale, sizeArgs } from "../src/video-edit/reframe.js";
import { reframePath } from "../src/video-edit/reframe-path.js";
import { normalizeEdit, type MediaClip } from "../src/video-edit/timeline.js";

const k = (t: number, value: number) => ({ t, value, ease: "linear" });
const doc = (extra: Record<string, unknown> = {}) =>
  normalizeEdit({ project: { size: "9:16", fps: 30 }, tracks: [{ id: "v", kind: "video", clips: [{ id: "c1", assetId: "a1", version: 1, in: 0, out: 6, start: 0, ...extra }] }] });

/** A 16:9 face walking from the left third to the right. */
const walking: Track = {
  fps: 5,
  width: 1920,
  height: 1080,
  samples: Array.from({ length: 30 }, (_, i) => ({ t: i / 5, boxes: [{ x: 500 + i * 25, y: 300, w: 200, h: 250, score: 0.9 }] })),
};

const clipOf = (d: ReturnType<typeof doc>) => d.tracks[0]!.clips[0] as MediaClip;

describe("reframe ops (PAR-10271)", () => {
  it("one setProps: cover scale and x keys that normalise, replacing the old framing", () => {
    const before = doc({ transform: { x: 40, scale: 0.8, rotate: 10, crop: { left: 0.1 } }, keyframes: { x: [k(0, 5), k(1, 9)], scale: [k(0, 1), k(2, 1.2)], opacity: [k(0, 1), k(3, 0.5)] } });
    const path = reframePath(walking, clipOf(before), before.project);
    expect(path.keyframes.x!.length).toBeGreaterThan(1);
    expect(path.keyframes.y).toBeUndefined();
    const ops = reframeOps("c1", path);
    expect(ops).toHaveLength(1);
    const after = applyOps(before, ops);
    expect(normalizeEdit(after)).toEqual(after);
    const c = clipOf(after);
    expect(savedScale(3.1601)).toBe(3.161);
    expect(savedScale(3.16)).toBe(3.16);
    expect(c.transform).toEqual({ x: 0, y: 0, scale: savedScale(path.scale), rotate: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } });
    expect(c.keyframes?.x).toEqual(path.keyframes.x);
    expect(c.keyframes?.scale).toBeUndefined();
    // Not framing: left as it was.
    expect(c.keyframes?.opacity).toEqual([k(0, 1), k(3, 0.5)]);
  });

  it("the preview plan and the compiled graph carry the keys", () => {
    const d = applyOps(doc(), reframeOps("c1", reframePath(walking, clipOf(doc()), doc().project)));
    const keys = clipOf(d).keyframes!.x!;
    const plan = buildPreviewPlan(d);
    expect(plan.segments[0]!.keyframes.x).toEqual(keys);
    for (const t of [0.5, 2.5, 5]) expect(frameAt(plan, t).layers[0]!.x).toBeCloseTo(valueAt(keys, t, 0), 6);
    const inputs: CompileInputs = { [inputKey("a1", 1)]: { path: "a1.mp4", kind: "video" } };
    const graph = compileVideo(d, inputs, "out.mp4").files[0]!.content;
    expect(graph).toContain("x='(W-w)/2+if(lt(t,0),");
    expect(graph).toContain(String(keys[0]!.value));
    expect(graph).toContain(String(keys[keys.length - 1]!.value));
  });

  it("no face (centre): scale only, no keys left on the clip", () => {
    const before = doc({ keyframes: { x: [k(0, 5), k(1, 9)] } });
    const path = reframePath({ fps: 5, width: 1920, height: 1080, samples: [] }, clipOf(before), before.project);
    const c = clipOf(applyOps(before, reframeOps("c1", path)));
    expect(c.transform.scale).toBeGreaterThan(3);
    expect(c.keyframes).toBeUndefined();
  });

  it("the fake engine's centred face gives a still x key", () => {
    const track = fakeReframeTrack({ from: 0, to: 6, width: 1920, height: 1080 });
    const path = reframePath(track, clipOf(doc()), doc().project);
    expect(path.keyframes.x).toEqual([k(0, 0)]);
  });
});

describe("runner output and picture size", () => {
  it("reads a track line and drops malformed boxes", () => {
    const line = JSON.stringify({ fps: 5, width: 1920, height: 1080, samples: [{ t: 0, boxes: [{ x: 1, y: 2, w: 3, h: 4, score: 0.9 }, { x: 1 }] }, { t: 0.2, boxes: [] }] });
    expect(parseTrack(`noise\n${line}\n`)).toEqual({ fps: 5, width: 1920, height: 1080, samples: [{ t: 0, boxes: [{ x: 1, y: 2, w: 3, h: 4, score: 0.9 }] }, { t: 0.2, boxes: [] }] });
  });

  it("turns a runner error, cut-off output and a bad shape into track_failed", () => {
    expect(() => parseTrack('{"ok":false,"code":"model_missing","error":"x"}')).toThrow(/model_missing/);
    expect(() => parseTrack('{"fps":5,"width":1920,"samp')).toThrow(/could not read/);
    expect(() => parseTrack('{"fps":5,"width":0,"height":1080,"samples":[]}')).toThrow(/could not read/);
  });

  it("swaps width and height for a quarter turn", () => {
    expect(parseDisplaySize(JSON.stringify({ streams: [{ width: 1920, height: 1080 }] }))).toEqual({ width: 1920, height: 1080 });
    expect(parseDisplaySize(JSON.stringify({ streams: [{ width: 1920, height: 1080, side_data_list: [{ rotation: -90 }] }] }))).toEqual({ width: 1080, height: 1920 });
    expect(parseDisplaySize(JSON.stringify({ streams: [{ width: 1920, height: 1080, tags: { rotate: "270" } }] }))).toEqual({ width: 1080, height: 1920 });
    expect(() => parseDisplaySize(JSON.stringify({ streams: [] }))).toThrow(/no picture/);
    expect(sizeArgs("/w/source.bin").at(-1)).toBe("file:/w/source.bin");
  });
});

describe("tool declaration", () => {
  it("says the clip's x/y keyframes are replaced and takes the reframe engines", () => {
    const tool = STUDIO_TOOLS.find((t) => t.name === "video-edit-reframe")!;
    expect(tool.description).toMatch(/existing x\/y keyframes on the clip are replaced/);
    const schema = tool.parametersSchema as { required: string[]; properties: { provider: { enum: string[] } } };
    expect(schema.required).toEqual(["editId", "baseRevision", "clipId"]);
    expect(schema.properties.provider.enum).toEqual(["local-face", "centre"]);
  });
});

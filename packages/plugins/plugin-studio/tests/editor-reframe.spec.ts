import { describe, expect, it, vi } from "vitest";
import { createEditorStore, type EditorApi } from "../src/ui/editor/editor-store.js";
import { defaultEngine, frameLabel, hasPositionKeys } from "../src/ui/editor/reframe-panel.js";

const doc = { schemaVersion: 1, project: { size: "9:16", width: 1080, height: 1920, fps: 30 }, tracks: [{ id: "v1", kind: "video", clips: [{ id: "c1" }] }] };
const edit = (revision: number) => ({ id: "e1", title: "Ad", revision, doc });

function make(reframe?: EditorApi["reframe"]) {
  const api = { get: vi.fn(async () => edit(1)), applyOps: vi.fn(), reframe } as unknown as EditorApi;
  return createEditorStore(api);
}

describe("store.reframe", () => {
  it("sends the clip and engine at the page's revision, adopts the answer and returns the server's line", async () => {
    const call = vi.fn(async () => ({ id: "e1", revision: 2, doc, reframe: { message: "Following the face." } }));
    const store = make(call as unknown as EditorApi["reframe"]);
    await store.load("e1");
    expect(await store.reframe({ clipId: "c1", provider: "centre" })).toEqual({ ok: true, message: "Following the face." });
    expect(call).toHaveBeenCalledWith({ editId: "e1", baseRevision: 1, clipId: "c1", provider: "centre" });
    expect(store.getState()).toMatchObject({ revision: 2, busy: false });
  });
  it("a refusal becomes the toast and no message; a page with no action does nothing", async () => {
    const store = make((async () => { throw new Error("This clip has no picture to reframe."); }) as unknown as EditorApi["reframe"]);
    await store.load("e1");
    expect(await store.reframe({ clipId: "c1" })).toEqual({ ok: false, message: null });
    expect(store.getState().toast).toBe("This clip has no picture to reframe.");
    const none = make();
    await none.load("e1");
    expect(await none.reframe({ clipId: "c1" })).toEqual({ ok: false, message: null });
  });
});

describe("reframe panel helpers", () => {
  it("labels the frame by its ratio", () => {
    expect(frameLabel(doc as never)).toBe("9:16 (1080 × 1920)");
    expect(frameLabel(null)).toBeNull();
  });
  it("sees x or y keys only", () => {
    expect(hasPositionKeys({ keyframes: { x: [{ t: 0, value: 1 }] } })).toBe(true);
    expect(hasPositionKeys({ keyframes: { y: [{}] } })).toBe(true);
    expect(hasPositionKeys({ keyframes: { x: [], scale: [{}] } as never })).toBe(false);
    expect(hasPositionKeys({})).toBe(false);
  });
  it("preselects the company default, else the first", () => {
    expect(defaultEngine([{ key: "local-face", label: "A" }, { key: "centre", label: "B", isDefault: true }])).toBe("centre");
    expect(defaultEngine([{ key: "local-face", label: "A" }])).toBe("local-face");
    expect(defaultEngine([])).toBe("");
  });
});

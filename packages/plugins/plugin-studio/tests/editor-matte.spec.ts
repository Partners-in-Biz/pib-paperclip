import { describe, expect, it, vi } from "vitest";
import { createEditorStore, type EditorApi } from "../src/ui/editor/editor-store.js";
import { backgroundValue, ENGINE_HINT, isFinished, isOpen, statusLine } from "../src/ui/editor/matte-panel.js";

const doc = { schemaVersion: 1, project: { size: "9:16", width: 1080, height: 1920, fps: 30 }, tracks: [{ id: "v1", kind: "video", clips: [{ id: "c1" }] }] };
const edit = (revision: number) => ({ id: "e1", title: "Ad", revision, doc });
const make = (extra: Partial<EditorApi>) => createEditorStore({ get: vi.fn(async () => edit(1)), applyOps: vi.fn(), ...extra } as unknown as EditorApi);

describe("store cut-out calls", () => {
  it("startCutOut sends the edit, clip and background and returns the job id; the doc is untouched", async () => {
    const call = vi.fn(async () => ({ generationId: "g1", status: "matte_queued" }));
    const store = make({ removeBackground: call });
    await store.load("e1");
    expect(await store.startCutOut({ clipId: "c1", background: "#00FF00" })).toBe("g1");
    expect(call).toHaveBeenCalledWith({ editId: "e1", clipId: "c1", background: "#00FF00" });
    expect(store.getState()).toMatchObject({ revision: 1, busy: false, toast: null });
  });
  it("startCutOut passes the chosen engine (PAR-15819)", async () => {
    const call = vi.fn(async () => ({ generationId: "g2", status: "matte_queued" }));
    const store = make({ removeBackground: call });
    await store.load("e1");
    expect(await store.startCutOut({ clipId: "c1", background: "#00FF00", provider: "local-fine" })).toBe("g2");
    expect(call).toHaveBeenCalledWith({ editId: "e1", clipId: "c1", background: "#00FF00", provider: "local-fine" });
  });
  it("a refusal is the toast and no job", async () => {
    const store = make({ removeBackground: async () => { throw new Error("Studio is already cutting out 3 clips."); } });
    await store.load("e1");
    expect(await store.startCutOut({ clipId: "c1", background: "#00FF00" })).toBeNull();
    expect(store.getState().toast).toBe("Studio is already cutting out 3 clips.");
  });
  it("useCutOut saves at the page's revision and adopts the answer", async () => {
    const call = vi.fn(async () => ({ id: "e1", revision: 2, doc }));
    const store = make({ useCutOut: call });
    await store.load("e1");
    expect(await store.useCutOut({ clipId: "c1", generationId: "g1" })).toBe(true);
    expect(call).toHaveBeenCalledWith({ editId: "e1", baseRevision: 1, clipId: "c1", generationId: "g1" });
    expect(store.getState().revision).toBe(2);
  });
  it("change background and cancel pass the job id; a page without the action does nothing", async () => {
    const change = vi.fn(async () => ({}));
    const cancel = vi.fn(async () => ({ cancelled: true }));
    const store = make({ changeBackground: change, cancelMatte: cancel });
    await store.load("e1");
    expect(await store.changeBackground({ generationId: "g1", background: "#112233" })).toBe(true);
    expect(await store.cancelCutOut({ generationId: "g1" })).toBe(true);
    expect(change).toHaveBeenCalledWith({ generationId: "g1", background: "#112233" });
    expect(cancel).toHaveBeenCalledWith({ generationId: "g1" });
    const none = make({});
    await none.load("e1");
    expect(await none.changeBackground({ generationId: "g1", background: "#112233" })).toBe(false);
    expect(await none.useCutOut({ clipId: "c1", generationId: "g1" })).toBe(false);
    expect(await none.startCutOut({ clipId: "c1", background: "#000000" })).toBeNull();
  });
});

describe("cut-out panel helpers", () => {
  it("knows open and finished states", () => {
    expect(isOpen("matte_queued") && isOpen("matte_running")).toBe(true);
    expect(isOpen("succeeded")).toBe(false);
    expect(["succeeded", "failed", "cancelled"].every(isFinished)).toBe(true);
    expect(isFinished("matte_running")).toBe(false);
  });
  it("accepts a #RRGGBB colour or a picture id only", () => {
    expect(backgroundValue("colour", "#1a2b3c", "")).toBe("#1A2B3C");
    expect(backgroundValue("colour", "red", "")).toBeNull();
    expect(backgroundValue("picture", "#000000", "a1")).toBe("a1");
    expect(backgroundValue("picture", "#000000", "")).toBeNull();
  });
  it("words each state; a failure shows the server's reason", () => {
    expect(statusLine({ status: "matte_running" })).toMatch(/Cutting out/);
    expect(statusLine({ status: "failed", error: "Took too long; try a shorter part of the clip." })).toBe("Took too long; try a shorter part of the clip.");
    expect(statusLine({ status: "failed", error: null })).toMatch(/did not work/);
    expect(statusLine(null)).toBe("");
    expect(statusLine({ status: "matte_running" }, "local-fine")).toMatch(/with Fine/);
    expect(statusLine({ status: "matte_queued" }, "local-fine")).toBe("Waiting its turn. Cutting out starts soon.");
  });
  it("hints when to pick Fine", () => {
    expect(ENGINE_HINT).toMatch(/^Busy background or hair: use Fine\./);
  });
});

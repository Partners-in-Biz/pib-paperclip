import { describe, expect, it, vi } from "vitest";
import { STUDIO_ACCESS_TABLE } from "../src/access-table.js";
import { createEditorStore } from "../src/ui/editor/editor-store.js";
import { AGENT_BRIEF_PRESETS, buildAgentEditBrief, pickDefaultVideoAgent } from "../src/ui/editor/GiveEditToAgent.js";
import type { EditDoc } from "../src/video-edit/timeline.js";

const sampleDoc: EditDoc = {
  schemaVersion: 6,
  project: { size: "9:16", width: 1080, height: 1920, fps: 30 },
  tracks: [],
};

describe("Modern NLE Video Editor upgrades", () => {
  it("picks the Creative Producer agent first for video-edit handoffs", () => {
    const id = pickDefaultVideoAgent([
      { id: "a1", name: "Ada", title: "Engineer" },
      { id: "a2", name: "Theo", title: "Content & Social Marketer" },
      { id: "a3", name: "Cleo", title: "Creative Producer" },
      { id: "a4", name: "Zara", title: "Product Designer" },
    ]);
    expect(id).toBe("a3");
  });

  it("builds a structured agent brief with Edit ID, timeline metadata, and Gemini/Stock guidance", () => {
    const doc = sampleDoc;
    const brief = buildAgentEditBrief({
      editId: "9cc37565-626a-407e-81ae-28e56046f2d6",
      title: "elemental-about-waterfall-v1",
      doc,
      instructions: AGENT_BRIEF_PRESETS[0]!.instruction,
    });
    expect(brief.title).toContain("elemental-about-waterfall-v1");
    expect(brief.description).toContain("9cc37565-626a-407e-81ae-28e56046f2d6");
    expect(brief.description).toContain("/studio-editor?edit=9cc37565-626a-407e-81ae-28e56046f2d6");
    expect(brief.description).toContain("9:16 (1080x1920 @ 30fps)");
    expect(brief.description).toContain("gemini-omni-1.2-flash");
    expect(brief.description).toContain("studio-search-stock");
    expect(brief.description).toContain("studio-qa-asset");
  });

  it("registers studio-qa-asset as a VIEW page action in STUDIO_ACCESS_TABLE", () => {
    expect(STUDIO_ACCESS_TABLE["studio-qa-asset"]).toEqual({ resource: "studio.work", action: "view" });
  });

  it("forwards explicit music provider (gemini / stability) through EditorStore.music", async () => {
    const doc = sampleDoc;
    const musicSpy = vi.fn().mockResolvedValue({ revision: 2, doc, duration: 5, clipId: "aud-1" });
    const store = createEditorStore({
      get: async () => ({ id: "edit-1", title: "Test", revision: 1, doc }),
      applyOps: async () => ({ revision: 1, doc }),
      music: musicSpy,
    });
    await store.load("edit-1");
    const out = await store.music({ prompt: "Warm cinematic piano bed", duration: 15, at: 0, provider: "gemini" });
    expect(out).toEqual({ kind: "placed", clipId: "aud-1" });
    expect(musicSpy).toHaveBeenCalledWith({
      editId: "edit-1",
      baseRevision: 1,
      prompt: "Warm cinematic piano bed",
      duration: 15,
      at: 0,
      provider: "gemini",
    });
  });
});

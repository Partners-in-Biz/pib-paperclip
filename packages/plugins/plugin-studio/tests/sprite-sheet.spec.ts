import { describe, expect, it } from "vitest";
import {
  SPRITE_ACTIONS,
  SPRITE_EXAMPLES,
  SPRITE_VIEWS,
  buildParallelFramePrompts,
  buildSingleSheetPrompt,
  buildSpriteAtlasJson,
  samplePhases,
} from "../src/sprite-sheet.js";

describe("sprite-sheet pure logic", () => {
  it("samples requested frame counts for preset and custom actions", () => {
    expect(samplePhases("jump", 4)).toHaveLength(4);
    expect(samplePhases("jump", 6)).toHaveLength(6);
    expect(samplePhases("jump", 8)).toHaveLength(8);
    expect(samplePhases("jump", 4)[0]).toContain("anticipation crouch");
    expect(samplePhases("jump", 4)[3]).toContain("recovery");

    const custom = samplePhases("backflip", 5);
    expect(custom).toHaveLength(5);
    expect(custom[0]).toContain("backflip");
    expect(custom[4]).toContain("step 5 of 5");
  });

  it("builds parallel transparent frame prompts with and without a reference photo", () => {
    const withRef = buildParallelFramePrompts({
      hasReferenceImage: true,
      characterDescription: "keep the yellow scarf",
      view: "platformer",
      action: "jump",
      style: "pixel",
      frameCount: 6,
    });
    expect(withRef).toHaveLength(6);
    expect(withRef[0]).toContain("attached reference photo");
    expect(withRef[0]).toContain("yellow scarf");
    expect(withRef[0]).toContain("100% pure transparent background");
    expect(withRef[0]).toContain("keyframe 1 of 6");
    expect(withRef[5]).toContain("keyframe 6 of 6");

    const fromText = buildParallelFramePrompts({
      hasReferenceImage: false,
      characterDescription: "Porcelain teakettle golem",
      view: "isometric",
      action: "run",
      style: "painted",
      frameCount: 4,
    });
    expect(fromText).toHaveLength(4);
    expect(fromText[0]).not.toContain("attached reference photo");
    expect(fromText[0]).toContain("Porcelain teakettle golem");
    expect(fromText[0]).toContain("isometric");
  });

  it("builds single-sheet grid prompt with exact cell count and transparency rules", () => {
    const prompt = buildSingleSheetPrompt(
      { hasReferenceImage: true, view: "top-down", action: "walk", style: "cel", frameCount: 6 },
      3,
      2,
    );
    expect(prompt).toContain("3x2");
    expect(prompt).toContain("6 evenly spaced");
    expect(prompt).toContain("top-down");
    expect(prompt).toContain("100% pure transparent RGBA background");
  });

  it("exports Phaser/Pixi/Godot compatible JSON atlas with exact frame rects", () => {
    const atlas = buildSpriteAtlasJson({
      action: "Double Jump!",
      view: "platformer",
      fps: 12,
      cellWidth: 256,
      cellHeight: 256,
      cols: 3,
      frameCount: 6,
      imageName: "double_jump_platformer_sheet.png",
    });
    expect(atlas.meta.format).toBe("RGBA8888");
    expect(atlas.meta.size).toEqual({ w: 768, h: 512 });
    expect(atlas.meta.fps).toBe(12);
    expect(atlas.meta.view).toBe("platformer");
    expect(atlas.animations.double_jump).toHaveLength(6);
    expect(atlas.frames["double_jump_00.png"]?.frame).toEqual({ x: 0, y: 0, w: 256, h: 256 });
    expect(atlas.frames["double_jump_03.png"]?.frame).toEqual({ x: 0, y: 256, w: 256, h: 256 });
    expect(atlas.frames["double_jump_05.png"]?.frame).toEqual({ x: 512, y: 256, w: 256, h: 256 });
  });

  it("ships non-cliche examples spanning all supported views", () => {
    const views = new Set(SPRITE_EXAMPLES.map((e) => e.view));
    for (const v of SPRITE_VIEWS) expect(views.has(v.id)).toBe(true);
    expect(SPRITE_ACTIONS.some((a) => a.id === "jump")).toBe(true);
  });
});

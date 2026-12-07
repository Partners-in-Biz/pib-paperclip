import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertAllowedStockUrl } from "../src/stock.js";
import { normalizeKit } from "../src/video-edit/brand-kits.js";
import { buildAudioGraph, SIDECHAIN_DUCK } from "../src/video-edit/compile-audio.js";
import { captionAss } from "../src/video-edit/compile-text.js";
import { MOTION_TEMPLATE_IDS, MOTION_TEMPLATES, renderMotionSvg } from "../src/video-edit/motion-cards.js";
import { DEFAULT_MOTION_STYLE, facecamSlotPlacement, MOTION_PALETTE_IDS } from "../src/video-edit/motion-style.js";
import { applyOps } from "../src/video-edit/ops.js";
import { SFX_CATALOG, sfxRelPath } from "../src/video-edit/sfx-packs.js";
import { sfxDir } from "../src/video-edit/sfx.js";
import { buildTranscriptSegments, invertKeepRanges, normalizeCutRanges } from "../src/video-edit/smart-cut.js";
import { normalizeEdit, SCHEMA_VERSION } from "../src/video-edit/timeline.js";

const baseDoc = () =>
  normalizeEdit({
    project: { size: "9:16", fps: 30 },
    tracks: [
      { id: "v", kind: "video", clips: [{ id: "v1", assetId: "a1", version: 1, in: 0, out: 10, start: 0 }] },
      { id: "a", kind: "audio", clips: [{ id: "m1", assetId: "mus1", version: 1, in: 0, out: 10, start: 0, volume: 0.3 }] },
    ],
  });

describe("Studio Pro Video Editor Upgrade", () => {
  it("schema v6 stays rollback-safe: v1-v5 docs keep low version, v6 fields stamp 6", () => {
    expect(SCHEMA_VERSION).toBe(6);
    const plain = baseDoc();
    expect(plain.schemaVersion).toBe(1);

    const ducked = applyOps(plain, [{ op: "setProps", clipId: "m1", props: { duckUnderSpeech: true } }]);
    expect(ducked.schemaVersion).toBe(6);
    expect((ducked.tracks[1]!.clips[0] as { duckUnderSpeech?: boolean }).duckUnderSpeech).toBe(true);

    // Clearing duckUnderSpeech drops the field and reverts back to schema v1.
    const reverted = applyOps(ducked, [{ op: "setProps", clipId: "m1", props: { duckUnderSpeech: false } }]);
    expect(reverted.schemaVersion).toBe(1);
    expect("duckUnderSpeech" in reverted.tracks[1]!.clips[0]!).toBe(false);
  });

  it("compiles sidechain ducking when duckUnderSpeech is active alongside speech", () => {
    const doc = applyOps(baseDoc(), [{ op: "setProps", clipId: "m1", props: { duckUnderSpeech: true } }]);
    const graph = buildAudioGraph(
      doc,
      {
        "a1@1": { path: "in/v1.mp4", kind: "video", hasAudio: true },
        "mus1@1": { path: "in/mus.mp3", kind: "audio", hasAudio: true },
      },
      1,
      { loudnorm: true },
    );
    const joined = graph.filters.join(";\n");
    expect(joined).toContain(SIDECHAIN_DUCK);
    expect(joined).toContain("loudnorm=I=-14");
    expect(graph.outLabel).toBe("aout");
  });

  it("applies custom captionFormat (font, color, highlightColor, yPercent) in ASS output", () => {
    const doc = normalizeEdit({
      project: { size: "9:16", fps: 30 },
      tracks: [
        {
          id: "c",
          kind: "caption",
          clips: [
            {
              id: "c1",
              start: 0,
              style: "karaoke",
              captionFormat: { font: "display", color: "#FFFFFF", highlightColor: "#E8491D", yPercent: 75 },
              words: [{ text: "Hello", start: 0, end: 0.5 }, { text: "world", start: 0.5, end: 1 }],
            },
          ],
        },
      ],
    });
    expect(doc.schemaVersion).toBe(6);
    const ass = captionAss(doc, doc.tracks[0]!.kind === "caption" ? doc.tracks[0]!.clips : []);
    expect(ass).toContain("\\fnChakra Petch");
    expect(ass).toContain("\\1c&H001D49E8");
    expect(ass).toContain("\\2c&H00FFFFFF");
  });

  it("ships all 16 valid CC0 WAV files in sfx/pib-sfx", () => {
    const dir = sfxDir();
    expect(SFX_CATALOG).toHaveLength(16);
    for (const entry of SFX_CATALOG) {
      const full = join(dir, sfxRelPath(entry.id));
      expect(statSync(full).size).toBeGreaterThan(2000);
      const header = readFileSync(full).subarray(0, 12).toString("ascii");
      expect(header.startsWith("RIFF")).toBe(true);
      expect(header.includes("WAVE")).toBe(true);
    }
  });

  it("detects retakes, false starts, and fillers in transcripts and normalizes cut ranges", () => {
    const words = [
      { text: "In", start: 0.1, end: 0.25 },
      { text: "this", start: 0.25, end: 0.45 },
      { text: "video", start: 0.45, end: 0.8 },
      { text: "uh", start: 1.5, end: 1.7 },
      { text: "screwed", start: 2.3, end: 2.6 },
      { text: "up", start: 2.6, end: 2.8 },
      { text: "let's", start: 2.8, end: 3.0 },
      { text: "restart.", start: 3.0, end: 3.4 },
      { text: "In", start: 4.2, end: 4.35 },
      { text: "this", start: 4.35, end: 4.55 },
      { text: "video", start: 4.55, end: 4.9 },
      { text: "I'll", start: 4.9, end: 5.1 },
      { text: "show", start: 5.1, end: 5.3 },
      { text: "you", start: 5.3, end: 5.5 },
    ];
    const segs = buildTranscriptSegments(words, 0);
    expect(segs.length).toBeGreaterThanOrEqual(3);
    expect(segs.some((s) => s.flags.includes("filler_only"))).toBe(true);
    expect(segs.some((s) => s.flags.includes("retake_phrase"))).toBe(true);

    const clip = { start: 0, in: 0, out: 10, speed: 1 };
    const cuts = normalizeCutRanges(clip, [{ start: 1.4, end: 3.5 }], 30, 0);
    expect(cuts).toHaveLength(1);
    const inv = invertKeepRanges(clip, [{ start: 4, end: 6 }]);
    expect(inv).toEqual([{ start: 0, end: 4 }, { start: 6, end: 10 }]);
  });

  it("enforces strict Pexels/Pixabay host allowlist for stock imports", () => {
    expect(assertAllowedStockUrl("https://videos.pexels.com/video-files/123/hd.mp4").hostname).toBe("videos.pexels.com");
    expect(assertAllowedStockUrl("https://cdn.pixabay.com/video/2026/01/clip.mp4").hostname).toBe("cdn.pixabay.com");
    expect(() => assertAllowedStockUrl("http://videos.pexels.com/a.mp4")).toThrow();
    expect(() => assertAllowedStockUrl("https://169.254.169.254/latest/meta-data")).toThrow();
    expect(() => assertAllowedStockUrl("https://evil.example.com/clip.mp4")).toThrow();
  });

  it("renders all 12 motion templates cleanly across 16:9 and 9:16 + saves motionStyle on brand kits", () => {
    expect(MOTION_TEMPLATE_IDS).toHaveLength(12);
    for (const tpl of MOTION_TEMPLATES) {
      for (const size of ["16:9", "9:16"] as const) {
        const svg = renderMotionSvg({
          template: tpl.id,
          style: { ...DEFAULT_MOTION_STYLE, facecamSlot: size === "16:9" ? "right" : "bottom" },
          data: tpl.sampleData,
          size,
          progress: 0.75,
          showFacecamGuide: true,
        });
        expect(svg.startsWith("<svg ")).toBe(true);
        expect(svg).toContain("</svg>");
        expect(svg).toContain("FACECAM SLOT");
      }
    }
    expect(MOTION_PALETTE_IDS).toContain("paper");
    const camRight = facecamSlotPlacement("16:9", "right");
    expect(camRight?.overlayProps.frame.cornerRadius).toBe(8);

    const kit = normalizeKit({
      name: "PiB Brand",
      font: "display",
      motionStyle: { palette: "paper", background: "grain", card: "lifted", headingFont: "display", bodyFont: "sans", facecamSlot: "right" },
    });
    expect(kit.font).toBe("display");
    expect(kit.motionStyle?.palette).toBe("paper");
  });
});

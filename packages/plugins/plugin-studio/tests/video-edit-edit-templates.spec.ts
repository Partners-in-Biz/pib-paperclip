/** Edit template strip (PAR-10187): a max-content edit keeps its shape and loses every asset id, text and caption word. */
import { describe, expect, it } from "vitest";
import { BRAND_IDS } from "../src/video-edit/apply-brand-kit.js";
import { assertNoContent, stripEdit, type TemplateDoc } from "../src/video-edit/edit-templates.js";
import { STICKER_PACKS, stickerIds } from "../src/video-edit/sticker-packs.js";
import { BLEND_MODES, EFFECTS, KEYFRAME_PROPS, normalizeEdit, TEXT_ANIMATIONS } from "../src/video-edit/timeline.js";

/** Every content string in the fixture carries this mark, so one search finds any that leaks. */
const MARK = "acmesecret";
const media = (extra: Record<string, unknown> = {}) => ({ id: `${MARK}-clip`, assetId: `${MARK}-video`, version: 3, in: 0, out: 4, start: 0, ...extra });
const sticker = (extra: Record<string, unknown> = {}) => ({ id: `${MARK}-sticker`, sticker: { pack: "noto-emoji", id: "fire" }, in: 0, out: 4, start: 0, ...extra });
const title = (extra: Record<string, unknown> = {}) => ({ id: `${MARK}-title`, start: 0, text: `${MARK} 50% off`, duration: 2, font: `${MARK} Brand Sans`, ...extra });

/** Every field of every track kind, with client-looking track and clip ids, a custom font and many caption words. */
const MAX_DOC = normalizeEdit({
  project: { size: "16:9", fps: 60 },
  tracks: [
    { id: `${MARK}-main`, kind: "video", clips: [
      media({ id: `${MARK}-v1`, fadeIn: 0.5, fadeOut: 0.5, speed: 2, volume: 0.5, transform: { x: 1, y: 2, scale: 1.5, rotate: 10, crop: { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1 } }, transitionIn: { type: "fade", duration: 1 },
        keyframes: Object.fromEntries(KEYFRAME_PROPS.map((p) => [p, [{ t: 0, value: 1 }, { t: 1, value: 0.5, ease: "easeIn" }]])), adjust: { brightness: 0.2, contrast: 1.3, saturation: 0.5, temperature: 4000, blur: 10, vignette: 0.4 }, look: { id: "mono", intensity: 0.5 },
        effects: EFFECTS.slice(0, 3).map((id) => ({ id, intensity: 0.5 })) }),
      media({ id: `${MARK}-v2`, start: 2, transitionIn: { type: "wipeleft", duration: 0.5 }, effects: EFFECTS.slice(3).map((id) => ({ id })), assetId: `${MARK}-video-2`, version: 1 }),
    ] },
    { id: `${MARK}-over`, kind: "overlay", clips: BLEND_MODES.filter((m) => m !== "normal").map((m, i) => media({ id: `${MARK}-o${i}`, start: i * 4, out: 4, blendMode: m, ...(i ? {} : { chromaKey: { color: "#00FF00" }, frame: { borderWidth: 2, borderColor: "#123456" } }) })) },
    { id: `${MARK}-stickers`, kind: "overlay", clips: STICKER_PACKS.map((pack, i) => sticker({ id: `${MARK}-s${i}`, start: i * 4, sticker: { pack, id: stickerIds(pack)[0] } })) },
    { id: BRAND_IDS.logoTrack, kind: "overlay", clips: [media({ id: BRAND_IDS.logo, assetId: `${MARK}-logo`, version: 2 })] },
    { id: `${MARK}-music`, kind: "audio", clips: [media({ id: `${MARK}-a1`, assetId: `${MARK}-song`, out: 9 }), media({ id: `${MARK}-a2`, start: 10, assetId: `${MARK}-video`, out: 6 })] },
    { id: `${MARK}-titles`, kind: "text", clips: [
      ...TEXT_ANIMATIONS.map((a, i) => title({ id: `${MARK}-t${i}`, start: i * 2, animation: { in: a, out: TEXT_ANIMATIONS[(i + 1) % TEXT_ANIMATIONS.length] } })),
      title({ id: `${MARK}-tf`, start: 40, font: "serif", color: "#ABCDEF" }),
    ] },
    { id: `${MARK}-subs`, kind: "caption", clips: [{ id: `${MARK}-k1`, start: 1, style: "karaoke", words: Array.from({ length: 40 }, (_, i) => ({ text: `${MARK}${i}`, start: i * 0.5, end: i * 0.5 + 0.4 })) }] },
  ],
});

describe("stripEdit", () => {
  const { doc, slots, placeholders, captions } = stripEdit(MAX_DOC);
  const json = JSON.stringify(doc);

  it("holds no asset id, no text string, no caption word and no client-named id", () => {
    expect(json.toLowerCase()).not.toContain(MARK);
    expect(json).not.toMatch(/"(assetId|version|text|words)":/); // keys; the "text" track kind is fine
    expect(() => assertNoContent(doc)).not.toThrow();
  });

  it("turns each library asset into one numbered slot, whatever track uses it", () => {
    expect(slots).toEqual([
      { slot: 1, accepts: "visual", uses: 1 + 8 + 1, sourceSeconds: 6 }, // main v1, 8 overlays, the audio clip of the same video
      { slot: 2, accepts: "visual", uses: 1, sourceSeconds: 4 },
      { slot: 3, accepts: "visual", uses: 1, sourceSeconds: 4 }, // the brand logo
      { slot: 4, accepts: "audio", uses: 1, sourceSeconds: 9 },
    ]);
    const music = doc.tracks.find((t) => t.kind === "audio")!;
    expect(music.clips.map((c) => c.slot)).toEqual([4, 1]);
  });

  it("numbers text placeholders, keeps only bundled fonts, and drops caption words but keeps timing and style", () => {
    const texts = doc.tracks.find((t) => t.kind === "text")!.clips;
    expect(placeholders).toBe(TEXT_ANIMATIONS.length + 1);
    expect(texts.map((c) => c.placeholder)).toEqual(Array.from({ length: placeholders }, (_, i) => i + 1));
    expect(texts.at(0)).toMatchObject({ font: null, color: "#FFFFFF", duration: 2, animation: { in: TEXT_ANIMATIONS[0] } });
    expect(texts.at(-1)).toMatchObject({ font: "serif", color: "#ABCDEF" });
    expect(captions).toBe(1);
    expect(doc.tracks.find((t) => t.kind === "caption")!.clips).toEqual([{ id: "c25", start: 1, style: "karaoke", duration: 19.9 }]);
  });

  it("keeps keyframes, transitions, looks, effects, layers, stickers and the brand kit ids", () => {
    const [v1, v2] = doc.tracks[0].clips;
    expect(v1).toMatchObject({ fadeIn: 0.5, speed: 2, transitionIn: { type: "fade", duration: 1 }, look: { pack: "pib-basic", id: "mono", intensity: 0.5 }, effects: EFFECTS.slice(0, 3).map((id) => ({ id, intensity: 0.5 })) });
    expect(Object.keys(v1.keyframes as object)).toEqual([...KEYFRAME_PROPS]);
    expect(v2.transitionIn).toEqual({ type: "wipeleft", duration: 0.5 });
    expect(doc.tracks[1].clips[0]).toMatchObject({ blendMode: "multiply", chromaKey: { color: "#00FF00" }, frame: { borderColor: "#123456" } });
    expect(doc.tracks[2].clips.map((c) => c.sticker)).toEqual(STICKER_PACKS.map((pack) => ({ pack, id: stickerIds(pack)[0] })));
    expect(doc.tracks[3]).toMatchObject({ id: BRAND_IDS.logoTrack, clips: [{ id: BRAND_IDS.logo, slot: 3 }] });
    expect(doc.tracks.map((t) => t.id)).toEqual(["t1", "t2", "t3", BRAND_IDS.logoTrack, "t5", "t6", "t7"]);
    expect(doc.project).toEqual(MAX_DOC.project);
  });
});

describe("assertNoContent", () => {
  const base = stripEdit(MAX_DOC).doc;
  const leak = (mutate: (d: TemplateDoc) => void) => {
    const d = structuredClone(base);
    mutate(d);
    return () => assertNoContent(d);
  };

  it("refuses any string that is not an id we wrote or a closed value", () => {
    expect(leak((d) => (d.tracks[0].clips[0].note = "hello"))).toThrow(/clip\.note/);
    expect(leak((d) => (d.tracks[0].id = "Acme main"))).toThrow(/tracks\[\]\.id/);
    expect(leak((d) => (d.tracks[5].clips[0].font = "Acme Sans"))).toThrow(/clip\.font/);
    expect(leak((d) => ((d.tracks[0].clips[0].keyframes as Record<string, Array<{ ease: string }>>).x[0].ease = "acme"))).toThrow(/ease/);
    expect(leak((d) => ((d.tracks[2].clips[0].sticker as { id: string }).id = "acme-logo"))).toThrow(/clip\.sticker\.id/);
    expect(leak((d) => (d.tracks[0].clips[0].color = "red"))).toThrow(/clip\.color/);
  });
});

import { describe, expect, it, vi } from "vitest";
import { PROVIDERS } from "../src/providers/registry.js";
import { ELEVENLABS_VOICES, GEMINI_DEFAULT_VOICE, GEMINI_TTS_VOICES, XAI_VOICES } from "../src/video-edit/tts.js";
import { MAX_SCRIPT_CHARS, ttsCredits } from "../src/video-edit/tts-price.js";
import { TTS_PRICE_SWITCH } from "../src/gemini/price.js";
import { GEMINI_TTS_PRICE_SWITCH, VOICEOVER_DEFAULT_VOICE, VOICEOVER_MAX_CHARS, VOICEOVER_PROVIDERS, VOICEOVER_VOICES, VOICEOVER_VOICES_BY_PROVIDER, voiceoverChoices, voiceoverCredits, voiceoverParams } from "../src/ui/editor/audio-track.js";
import { createEditorStore, type EditorApi } from "../src/ui/editor/editor-store.js";

const doc = (clips: string[]) => ({ schemaVersion: 1, project: { size: "9:16", width: 1080, height: 1920, fps: 30 }, tracks: [{ id: "v1", kind: "video", clips: clips.map((id) => ({ id })) }] });

describe("voiceover form", () => {
  it("mirrors the server's limit, providers, voices and prices (PAR-16132 mirror-constant test)", () => {
    expect(VOICEOVER_MAX_CHARS).toBe(MAX_SCRIPT_CHARS);
    expect([...VOICEOVER_PROVIDERS]).toEqual(PROVIDERS.tts.map((p) => p.key));
    expect([...VOICEOVER_VOICES]).toEqual([...XAI_VOICES]);
    expect(VOICEOVER_VOICES_BY_PROVIDER.xai.map((v) => v.id)).toEqual([...XAI_VOICES]);
    expect(VOICEOVER_VOICES_BY_PROVIDER.elevenlabs.map((v) => v.id)).toEqual([...ELEVENLABS_VOICES]);
    expect(VOICEOVER_VOICES_BY_PROVIDER.gemini.map((v) => v.id)).toEqual([...GEMINI_TTS_VOICES]);
    expect(VOICEOVER_DEFAULT_VOICE).toEqual({ xai: XAI_VOICES[0], elevenlabs: ELEVENLABS_VOICES[0], gemini: GEMINI_DEFAULT_VOICE });
    expect(GEMINI_TTS_PRICE_SWITCH).toBe(TTS_PRICE_SWITCH);
    const dates = [new Date("2026-12-02T00:00:00Z"), new Date(TTS_PRICE_SWITCH - 1), new Date(TTS_PRICE_SWITCH), new Date("2027-06-01T00:00:00Z")];
    for (const n of [0, 1, 7, 500, 1234, 4000]) {
      expect(voiceoverCredits(n)).toBe(ttsCredits(n));
      expect(voiceoverCredits(n, "elevenlabs")).toBe(ttsCredits(n, "elevenlabs"));
      for (const at of dates) expect(voiceoverCredits(n, "gemini", at)).toBe(ttsCredits(n, "gemini", at));
    }
    expect(voiceoverCredits(4000)).toBe(0.96);
  });

  it("trims the script, defaults an unknown voice to the provider's default and refuses empty or over-long text", () => {
    expect(voiceoverParams("  hello ", "rex", 2.5)).toEqual({ script: "hello", voice: "rex", at: 2.5, provider: "xai" });
    expect(voiceoverParams("hi", "nope", -1)).toEqual({ script: "hi", voice: "eve", at: 0, provider: "xai" });
    expect(voiceoverParams("hi", "Puck", 0, "gemini")).toEqual({ script: "hi", voice: "Puck", at: 0, provider: "gemini" });
    expect(voiceoverParams("hi", "eve", 0, "gemini")).toMatchObject({ voice: "Kore", provider: "gemini" });
    expect(voiceoverParams("hi", "pNInz6obpgDQGcFmaJgB", 0, "elevenlabs")).toMatchObject({ voice: "pNInz6obpgDQGcFmaJgB", provider: "elevenlabs" });
    expect(voiceoverParams("hi", "x", 0, "bogus")).toMatchObject({ provider: "xai", voice: "eve" });
    expect(voiceoverParams("   ", "eve", 0)).toHaveProperty("error");
    expect(voiceoverParams("x".repeat(4001), "eve", 0)).toHaveProperty("error");
    expect(voiceoverParams("x".repeat(4000), "eve", 0)).not.toHaveProperty("error");
  });

  it("offers only providers with a key, the default first; with none, only the default", () => {
    const opts = [
      { key: "xai", label: "xAI (Grok)", isDefault: false, configured: true },
      { key: "elevenlabs", label: "ElevenLabs", isDefault: false, configured: false },
      { key: "gemini", label: "Google Gemini", isDefault: true, configured: true },
    ];
    expect(voiceoverChoices(opts).map((c) => c.key)).toEqual(["gemini", "xai"]);
    expect(voiceoverChoices(opts.map((o) => ({ ...o, configured: o.key === "xai" }))).map((c) => c.key)).toEqual(["xai"]); // Gemini hidden without its key
    expect(voiceoverChoices(opts.map((o) => ({ ...o, configured: false })))).toEqual([{ key: "gemini", label: "Google Gemini" }]);
    expect(voiceoverChoices(undefined)).toEqual([{ key: "xai", label: "xAI (Grok)" }]);
  });
});

describe("store.voiceover", () => {
  const make = (voiceover: EditorApi["voiceover"]) => {
    const api = { get: vi.fn(async () => ({ id: "e1", revision: 1, doc: doc(["c1"]) })), applyOps: vi.fn(), voiceover } as unknown as EditorApi;
    return createEditorStore(api);
  };
  it("calls video-edit-voiceover with editId, baseRevision, script, voice, at and provider, and returns the new clip id", async () => {
    const call = vi.fn(async () => ({ revision: 2, doc: doc(["c1", "vo1"]), duration: 9, clipId: "vo1" }));
    const store = make(call);
    await store.load("e1");
    expect(await store.voiceover({ script: "hello", voice: "Kore", at: 3, provider: "gemini" })).toEqual({ kind: "placed", clipId: "vo1" });
    expect(call).toHaveBeenCalledWith({ editId: "e1", baseRevision: 1, script: "hello", voice: "Kore", at: 3, provider: "gemini" });
    expect(store.getState().revision).toBe(2);
  });
  it("a Gemini voice past the wait answers synthesizing: no retry, the revision is unchanged", async () => {
    const store = make(vi.fn(async () => ({ status: "synthesizing", generationId: "g1", message: "Still making the voiceover." })));
    await store.load("e1");
    const out = await store.voiceover({ script: "hi", voice: "Kore", at: 0, provider: "gemini" });
    expect(out).toMatchObject({ kind: "synthesizing", message: expect.stringContaining("Library") });
    expect(store.getState()).toMatchObject({ revision: 1, busy: false });
  });
  it("a maybe-charged failure offers no retry; a not-charged one does; a raw RPC timeout may have been charged", async () => {
    const maybe = make(vi.fn(async () => { throw Object.assign(new Error("Gemini did not answer in time. It may have been charged."), { code: "provider_timeout" }); }));
    await maybe.load("e1");
    expect(await maybe.voiceover({ script: "hi", voice: "Kore", at: 0, provider: "gemini" })).toMatchObject({ kind: "failed", retry: false });
    const no = make(vi.fn(async () => { throw Object.assign(new Error("Gemini could not read this request. Nothing was charged."), { code: "bad_request" }); }));
    await no.load("e1");
    expect(await no.voiceover({ script: "hi", voice: "Kore", at: 0, provider: "gemini" })).toMatchObject({ kind: "failed", retry: true });
    const raw = make(vi.fn(async () => { throw new Error("RPC timed out"); }));
    await raw.load("e1");
    expect(await raw.voiceover({ script: "hi", voice: "eve", at: 0 })).toMatchObject({ kind: "failed", retry: false, message: expect.stringContaining("may have been charged") });
  });
  it("toasts the xAI voice setting on not_configured, but keeps Gemini's own key message", async () => {
    const store = make(vi.fn(async () => { throw Object.assign(new Error("not set"), { code: "not_configured" }); }));
    await store.load("e1");
    expect(await store.voiceover({ script: "hi", voice: "eve", at: 0 })).toMatchObject({ kind: "failed", retry: true });
    expect(store.getState().toast).toContain("xAI voice");
    const gem = make(vi.fn(async () => { throw Object.assign(new Error("Gemini needs a key: set it under \"Google Gemini\" in Studio's plugin settings."), { code: "not_configured" }); }));
    await gem.load("e1");
    await gem.voiceover({ script: "hi", voice: "Kore", at: 0, provider: "gemini" });
    expect(gem.getState().toast).toContain("Google Gemini");
  });
});

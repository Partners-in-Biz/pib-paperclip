/** Gemini TTS as a voiceover option (PAR-16132, plan PAR-16114 T4 AC1-AC3): request, outcome, voices, price, default. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioConfig } from "../src/config.js";
import { instanceConfigSchema } from "../src/config.js";
import { StudioError } from "../src/errors.js";
import { GEMINI_INTERACTIONS_URL } from "../src/gemini/client.js";
import { PROVIDERS, resolveProvider, ttsFor } from "../src/providers/registry.js";
import { GEMINI_DEFAULT_VOICE, GEMINI_TTS_TIMEOUT_MS, GEMINI_TTS_VOICES, geminiTextToSpeech, geminiTtsBody, TtsChargedError } from "../src/video-edit/tts.js";
import { geminiTtsCeiling, geminiTtsCredits, MAX_SCRIPT_CHARS, ttsCredits, ttsEstimate } from "../src/video-edit/tts-price.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const KEY = "gem-secret-key-123";
const BEFORE = new Date("2026-12-31T23:59:59Z");
const AFTER = new Date("2027-01-01T00:00:00Z");

/** A 0.05 s mono 8 kHz 16-bit WAV. */
function wav(): Uint8Array {
  const samples = 400;
  const b = Buffer.alloc(44 + samples * 2);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write("WAVE", 8, "ascii");
  b.write("fmt ", 12, "ascii");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(16000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36, "ascii");
  b.writeUInt32LE(samples * 2, 40);
  return new Uint8Array(b);
}
const answer = (data: Uint8Array, usage: unknown = { total_input_tokens: 10, total_output_tokens: 25, total_thought_tokens: 0 }) =>
  new Response(JSON.stringify({ id: "v1_x", status: "completed", steps: [{ type: "model_output", content: [{ type: "audio", mime_type: "audio/wav", data: Buffer.from(data).toString("base64") }] }], usage }), { status: 200 });
const input = { text: "Hello there", voice: "Kore", language: "en" };

describe("AC1: geminiTextToSpeech", () => {
  it("posts the pinned unary WAV body with store:false to the Interactions URL, key in the header only", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const tts = geminiTextToSpeech(KEY, async (url, init) => (calls.push({ url, init }), answer(wav())));
    const out = await tts.synthesize(input);
    expect(out.mime).toBe("audio/wav");
    expect(out.audio).toEqual(wav());
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(GEMINI_INTERACTIONS_URL);
    expect(calls[0]!.url).not.toContain("key=");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe(KEY);
    expect(headers["Api-Revision"]).toBe("2026-05-20");
    expect(String(calls[0]!.init.body)).toBe(
      '{"model":"gemini-3.8-flash-tts","input":[{"type":"user_input","content":[{"type":"text","text":"Hello there"}]}],"response_format":{"type":"audio","mime_type":"audio/wav"},"generation_config":{"speech_config":[{"voice":"Kore"}]},"store":false}',
    );
    expect(JSON.stringify(geminiTtsBody("a", "Puck"))).toContain('"store":false');
  });

  it("has the 30 Voice-plugin voices, default Kore", () => {
    expect(GEMINI_TTS_VOICES).toHaveLength(30);
    expect(GEMINI_TTS_VOICES[0]).toBe("Zephyr");
    expect(GEMINI_TTS_VOICES).toContain("Kore");
    expect(GEMINI_DEFAULT_VOICE).toBe("Kore");
    const tts = geminiTextToSpeech(KEY, async () => answer(wav()));
    expect(tts).toMatchObject({ key: "gemini", model: "gemini-3.8-flash-tts", defaultVoice: "Kore" });
  });

  it("output must sniff as WAV: MP3 or text labelled audio/wav is a maybe-charged provider error", async () => {
    const mp3 = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x64, 0, 0]);
    for (const bytes of [mp3, new TextEncoder().encode("<html>not audio</html>")]) {
      const err = await geminiTextToSpeech(KEY, async () => answer(bytes)).synthesize(input).catch((e) => e);
      expect(err).toBeInstanceOf(TtsChargedError);
      expect(err).toMatchObject({ code: "provider_error", charged: "maybe" });
    }
  });

  it("prices Google's usage at the request date", async () => {
    const usage = { total_input_tokens: 1_000_000, total_output_tokens: 1_000_000, total_thought_tokens: 0 };
    const before = await geminiTextToSpeech(KEY, async () => answer(wav(), usage), { now: () => BEFORE.getTime() }).synthesize(input);
    const after = await geminiTextToSpeech(KEY, async () => answer(wav(), usage), { now: () => AFTER.getTime() }).synthesize(input);
    expect(before.usageCredits).toBe(Math.round(((0.5 + 9) / 0.0625) * 1e4) / 1e4);
    expect(after.usageCredits).toBe(Math.round(((1 + 18) / 0.0625) * 1e4) / 1e4);
    const none = await geminiTextToSpeech(KEY, async () => answer(wav(), null)).synthesize(input);
    expect(none.usageCredits).toBeNull();
  });

  it("maps the T1 outcome: 400/401/403/404/429 charged no; 500/503, network and timeout charged maybe; never the key", async () => {
    for (const status of [400, 401, 403, 404, 429]) {
      const err = await geminiTextToSpeech(KEY, async () => new Response(`bad ${KEY}`, { status })).synthesize(input).catch((e) => e);
      expect(err).toMatchObject({ charged: "no" });
      expect(String(err.message)).not.toContain(KEY);
    }
    for (const status of [500, 503]) {
      const err = await geminiTextToSpeech(KEY, async () => new Response("down", { status })).synthesize(input).catch((e) => e);
      expect(err).toMatchObject({ charged: "maybe", code: "provider_error" });
    }
    const net = await geminiTextToSpeech(KEY, async () => Promise.reject(new Error(`ECONNRESET ${KEY}`))).synthesize(input).catch((e) => e);
    expect(net).toMatchObject({ charged: "maybe" });
    expect(String(net.message)).not.toContain(KEY);
    const slow = await geminiTextToSpeech(KEY, () => new Promise<Response>(() => undefined), { timeoutMs: 20 }).synthesize(input).catch((e) => e);
    expect(slow).toMatchObject({ charged: "maybe", code: "provider_timeout" });
  });

  it("the default budget is GEMINI_TTS_TIMEOUT_MS = 180 s", async () => {
    expect(GEMINI_TTS_TIMEOUT_MS).toBe(180_000);
    vi.useFakeTimers();
    let settled = false;
    const call = geminiTextToSpeech(KEY, () => new Promise<Response>(() => undefined)).synthesize(input).catch((e) => e).finally(() => void (settled = true));
    await vi.advanceTimersByTimeAsync(179_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await call).toMatchObject({ charged: "maybe", code: "provider_timeout" });
  });
});

describe("AC2: provider list, config enum, default", () => {
  it("PROVIDERS.tts is xAI, ElevenLabs, Gemini; the default stays xAI", () => {
    expect(PROVIDERS.tts.map((p) => p.key)).toEqual(["xai", "elevenlabs", "gemini"]);
    expect(resolveProvider("tts").key).toBe("xai");
    expect(resolveProvider("tts", undefined, undefined).key).toBe("xai");
    expect(resolveProvider("tts", "gemini").key).toBe("gemini");
    const tts = (instanceConfigSchema() as { properties: { providers: { properties: { tts: { enum: string[]; default: string } } } } }).properties.providers.properties.tts;
    expect(tts.enum).toEqual(["xai", "elevenlabs", "gemini"]);
    expect(tts.default).toBe("xai");
  });

  it("ttsFor gemini: no key refuses before any call; with a key it is the Gemini seam; fake mode never fetches", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const noKey = { providerDefault: async () => undefined, geminiKey: async () => Promise.reject(new StudioError("Gemini needs a key", "not_configured")) } as unknown as StudioConfig;
    await expect(ttsFor("gemini", noKey)).rejects.toMatchObject({ code: "not_configured" });
    const keyed = { providerDefault: async () => undefined, geminiKey: async () => KEY } as unknown as StudioConfig;
    expect(await ttsFor("gemini", keyed)).toMatchObject({ key: "gemini", defaultVoice: "Kore" });
    expect((await ttsFor(undefined, { ...keyed, providerDefault: async () => "gemini" } as unknown as StudioConfig)).key).toBe("gemini");
    vi.stubEnv("PIB_STUDIO_FAKE_PROVIDER", "1");
    const fake = await ttsFor("gemini", noKey);
    expect(fake.key).toBe("gemini");
    expect((await fake.synthesize(input)).mime).toBe("audio/wav");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("AC3: Gemini price by request date", () => {
  it("chars / 12 seconds at USD/s plus chars / 4 input tokens, on both sides of 2027-01-01", () => {
    // 1,200 chars = 100 s and 300 input tokens.
    expect(geminiTtsCredits(1200, BEFORE)).toBe(Math.round(((100 * 0.000225 + (300 * 0.5) / 1e6) / 0.0625) * 1e4) / 1e4);
    expect(geminiTtsCredits(1200, BEFORE)).toBe(0.3624);
    expect(geminiTtsCredits(1200, AFTER)).toBe(0.7248);
    expect(ttsCredits(1200, "gemini", AFTER)).toBe(0.7248);
    expect(geminiTtsCredits(0, AFTER)).toBe(0);
  });

  it("the ceiling is the cost of 4,000 chars on that date; above it is refused", () => {
    expect(geminiTtsCeiling(BEFORE)).toBe(1.208);
    expect(geminiTtsCeiling(AFTER)).toBe(2.416);
    expect(ttsEstimate(MAX_SCRIPT_CHARS, undefined, "gemini", BEFORE)).toBe(1.208);
    expect(ttsEstimate(MAX_SCRIPT_CHARS, undefined, "gemini", AFTER)).toBe(2.416);
    expect(() => ttsEstimate(MAX_SCRIPT_CHARS, 2, "gemini", AFTER)).toThrow(expect.objectContaining({ code: "over_ceiling" }));
    expect(ttsEstimate(MAX_SCRIPT_CHARS)).toBe(0.96); // xAI unchanged
  });
});

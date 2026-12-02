/** Gemini Lyria music generator (PAR-16130): models, prompt, MP3 sniff, charged table, pinned timeout. No key, no network. */
import { describe, expect, it } from "vitest";
import { FAKE_MUSIC_MP3 } from "../src/music/fake-mp3.js";
import { GEMINI_MUSIC_TIMEOUT_MS, geminiMusic, geminiMusicPlan, geminiMusicPrompt } from "../src/music/gemini-music.js";

const answer = (data: Uint8Array | string, status = 200) => {
  const b64 = typeof data === "string" ? data : Buffer.from(data).toString("base64");
  return new Response(JSON.stringify({ id: "i1", status: "completed", steps: [{ type: "model_output", content: [{ type: "audio", mime_type: "audio/mpeg", data: b64 }] }] }), { status });
};
const spy = (make: () => Response | Promise<Response>) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return { calls, fetchImpl: async (url: string, init: RequestInit) => (calls.push({ url, init }), make()) };
};

describe("geminiMusic", () => {
  it("pins the timeout under the 10 minute sweep", () => {
    expect(GEMINI_MUSIC_TIMEOUT_MS).toBe(180_000);
  });
  it("up to 30 s: the clip model at USD 0.04, prompt unchanged; longer: lyria-3.5 at USD 0.08 with the length added", async () => {
    expect(geminiMusicPlan(30)).toEqual({ model: "lyria-3-clip-preview", usd: 0.04 });
    expect(geminiMusicPlan(31)).toEqual({ model: "lyria-3.5", usd: 0.08 });
    expect(geminiMusicPrompt("calm piano", 30)).toBe("calm piano");
    expect(geminiMusicPrompt("calm piano", 90)).toBe("calm piano\n\nAbout 90 seconds long, instrumental.");
    const s = spy(() => answer(FAKE_MUSIC_MP3));
    const gen = geminiMusic("test-key", s.fetchImpl);
    expect(gen.key).toBe("gemini");
    const short = await gen.generate({ prompt: "calm piano", duration: 20 });
    expect(short).toMatchObject({ ok: true, mime: "audio/mpeg" });
    const long = await gen.generate({ prompt: "calm piano", duration: 90 });
    expect(long.ok).toBe(true);
    const bodies = s.calls.map((c) => JSON.parse(String(c.init.body)));
    expect(bodies[0]).toEqual({ model: "lyria-3-clip-preview", input: "calm piano", store: false });
    expect(bodies[1]).toEqual({ model: "lyria-3.5", input: "calm piano\n\nAbout 90 seconds long, instrumental.", store: false });
    expect(s.calls[0]!.url).not.toContain("test-key");
  });
  it("a 200 that is not an MP3 is charged maybe, whatever the mime label says", async () => {
    const s = spy(() => answer(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])));
    const out = await geminiMusic("k", s.fetchImpl).generate({ prompt: "x", duration: 10 });
    expect(out).toMatchObject({ ok: false, charged: "maybe", code: "provider_error" });
  });
  it("refusals Google does not bill are charged no; 5xx is maybe", async () => {
    for (const [status, charged] of [[400, "no"], [401, "no"], [403, "no"], [404, "no"], [429, "no"], [500, "maybe"], [503, "maybe"]] as const) {
      const s = spy(() => new Response("{}", { status }));
      expect(await geminiMusic("k", s.fetchImpl).generate({ prompt: "x", duration: 10 })).toMatchObject({ ok: false, charged, httpStatus: status });
    }
  });
  it("a call that never answers times out as charged maybe, and the result carries no audio", async () => {
    const never = (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))));
    const out = await geminiMusic("k", never, { timeoutMs: 30 }).generate({ prompt: "x", duration: 10 });
    expect(out).toMatchObject({ ok: false, charged: "maybe", httpStatus: null });
    expect(out).not.toHaveProperty("audio");
  });
});

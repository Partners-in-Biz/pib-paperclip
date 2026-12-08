/** Gemini base (PAR-16129, plan PAR-16114 T1): key setting, client contract and outcomes, prices, fake, old-code marker. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { instanceConfigSchema, StudioConfig } from "../src/config.js";
import { downloadOutput, type DownloadTransport } from "../src/generation.js";
import {
  backgroundState,
  create,
  GEMINI_API_REVISION,
  GEMINI_INTERACTIONS_URL,
  geminiClientFor,
  geminiOutput,
  GeminiReadError,
  get,
  remove,
  type FetchLike,
  type GeminiConnection,
  type GeminiCreateBody,
  type GeminiInteraction,
} from "../src/gemini/client.js";
import { FAKE_GEMINI_USAGE, fakeGeminiClient } from "../src/gemini/fake.js";
import {
  assertGeminiCapFits,
  estimateCredits,
  estimateInput,
  GEMINI_MONTHLY_USD_CAP,
  GEMINI_PRICING_URL,
  geminiCapCredits,
  hydrogenUsd,
  imageUsd,
  lyriaUsd,
  omniUsd,
  settleCredits,
  ttsUsd,
  usageCost,
  usdToCredits,
} from "../src/gemini/price.js";
import { GEMINI, PROVIDERS } from "../src/providers/registry.js";
import { sniffMime } from "../src/storage.js";

/** Not a real key: a marker the tests look for in every message and log line. */
const KEY = "test-gemini-key-NOT-REAL-7f3a91";
const SAMPLE = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "gemini-interaction.json"), "utf8")) as unknown;

type Call = { url: string; init: RequestInit };
type Logged = { event: string; fields: Record<string, unknown> };

function conn(respond: (call: Call) => Response | Promise<Response>, extra: Partial<GeminiConnection> = {}) {
  const calls: Call[] = [];
  const logs: Logged[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return respond(call);
  };
  const c: GeminiConnection = { apiKey: KEY, fetchImpl, log: (event, fields) => logs.push({ event, fields }), ...extra };
  return { c, calls, logs };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const IMAGE_BODY: GeminiCreateBody = { model: "gemini-nano-banana-2.1", input: [{ type: "text", text: "a red chair" }], response_format: { type: "image", aspect_ratio: "9:16", image_size: "2K" }, background: true };
const TEXT_BODY: GeminiCreateBody = { model: "gemini-4-hydrogen", input: "write", generation_config: { max_output_tokens: 2048, thinking_level: "low" }, store: false, stream: false };
const textAnswer = (extra: Record<string, unknown> = {}) => ({ id: "i1", status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "hello" }] }], usage: { total_input_tokens: 10, total_output_tokens: 5 }, ...extra });
const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)[name];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("AC1: gemini.apiKey setting and geminiKey()", () => {
  const cfg = (value: string | null) => {
    const c = Object.create(StudioConfig.prototype) as { secrets: Promise<{ get(p: string): Promise<string | null> }> };
    c.secrets = Promise.resolve({ get: async (path: string) => (path === "gemini.apiKey" ? value : null) });
    return c as unknown as StudioConfig;
  };

  it("the schema has a secret-ref field under \"Google Gemini\"", () => {
    const gemini = (instanceConfigSchema().properties as Record<string, { title: string; properties: Record<string, { format?: string }> }>).gemini!;
    expect(gemini.title).toBe("Google Gemini");
    expect(gemini.properties.apiKey!.format).toBe("secret-ref");
  });

  it("a missing key throws not_configured with the settings hint", async () => {
    await expect(cfg(null).geminiKey()).rejects.toMatchObject({ code: "not_configured", message: "Gemini needs a key: set it under \"Google Gemini\" in Studio's plugin settings." });
    expect(await cfg("k-live").geminiKey()).toBe("k-live");
  });

  it("geminiClientFor with no key refuses before any network call or write", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(geminiClientFor(cfg(null))).rejects.toMatchObject({ code: "not_configured" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the registry has a Gemini entry on gemini.apiKey, listed in music and tts only (T2, T4)", () => {
    expect(GEMINI).toEqual({ key: "gemini", label: "Google Gemini", secret: "gemini.apiKey" });
    expect(PROVIDERS.music.map((p) => p.key)).toEqual(["gemini", "stability"]);
    expect(PROVIDERS.tts.map((p) => p.key)).toEqual(["xai", "elevenlabs", "gemini"]);
    for (const [cap, list] of Object.entries(PROVIDERS)) if (cap !== "music" && cap !== "tts") expect(list.map((p) => p.key)).not.toContain("gemini");
  });
});

describe("AC2: request contract", () => {
  it("create: POST to the exact URL, key and revision headers, body as given, no key in the URL", async () => {
    const { c, calls } = conn(() => json(200, { id: "v1_abc", status: "in_progress" }));
    const out = await create(c, IMAGE_BODY);
    expect(out).toMatchObject({ ok: true, httpStatus: 200, interaction: { id: "v1_abc", status: "in_progress" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(calls[0]!.url).toBe(GEMINI_INTERACTIONS_URL);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toEqual({ "x-goog-api-key": KEY, "Api-Revision": "2026-05-20", "Content-Type": "application/json" });
    expect(GEMINI_API_REVISION).toBe("2026-05-20");
    expect(calls[0]!.init.body).toBe(JSON.stringify(IMAGE_BODY));
  });

  it("get and remove: exact URLs, same headers without a body type", async () => {
    const { c, calls } = conn(({ init }) => (init.method === "DELETE" ? new Response(null, { status: 200 }) : json(200, SAMPLE)));
    const got = await get(c, "v1_abc");
    expect(got.status).toBe("completed");
    expect(await remove(c, "v1_abc")).toEqual({ ok: true, httpStatus: 200 });
    expect(calls.map((x) => [x.init.method, x.url])).toEqual([
      ["GET", "https://generativelanguage.googleapis.com/v1beta/interactions/v1_abc"],
      ["DELETE", "https://generativelanguage.googleapis.com/v1beta/interactions/v1_abc"],
    ]);
    for (const x of calls) expect(x.init.headers).toEqual({ "x-goog-api-key": KEY, "Api-Revision": "2026-05-20" });
  });

  it("no URL ever carries key=", async () => {
    const { c, calls } = conn(({ init }) => (init.method === "POST" ? json(200, textAnswer()) : json(200, SAMPLE)));
    await create(c, TEXT_BODY);
    await get(c, "v1_abc");
    await remove(c, "v1_abc");
    expect(calls).toHaveLength(3);
    for (const x of calls) {
      expect(x.url).not.toMatch(/[?&]key=/i);
      expect(x.url).not.toContain(KEY);
      expect(new URL(x.url).search).toBe("");
    }
  });

  it("an id that is not a plain token is refused without a request", async () => {
    const { c, calls } = conn(() => json(200, SAMPLE));
    await expect(get(c, "../models?key=x")).rejects.toBeInstanceOf(GeminiReadError);
    expect(await remove(c, "a/b")).toEqual({ ok: false, httpStatus: null });
    expect(calls).toHaveLength(0);
  });
});

describe("AC2: create outcomes, one per class", () => {
  const refused: Array<[number, string]> = [
    [400, "bad_request"],
    [401, "provider_auth"],
    [403, "provider_refused"],
    [404, "not_found"],
    [429, "rate_limited"],
  ];
  for (const [status, code] of refused) {
    it(`${status}: charged "no" (refund), code ${code}`, async () => {
      const { c, calls } = conn(() => json(status, { error: { code: status, status: "SOME_STATUS", message: "x" } }));
      expect(await create(c, IMAGE_BODY)).toMatchObject({ ok: false, charged: "no", httpStatus: status, code });
      expect(calls).toHaveLength(1);
    });
  }

  for (const status of [500, 503]) {
    it(`${status}: charged "maybe" (kept), provider_error`, async () => {
      const { c } = conn(() => json(status, { error: { status: "UNAVAILABLE" } }));
      expect(await create(c, IMAGE_BODY)).toMatchObject({ ok: false, charged: "maybe", httpStatus: status, code: "provider_error", message: expect.stringContaining("may still have been charged") });
    });
  }

  it("timeout: charged \"maybe\", provider_timeout, even when fetch ignores the abort", async () => {
    const { c } = conn(() => new Promise<Response>(() => undefined), { timeoutMs: 20 });
    const started = Date.now();
    expect(await create(c, TEXT_BODY)).toMatchObject({ ok: false, charged: "maybe", httpStatus: null, code: "provider_timeout" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a fetch that never settles: still pending 1 ms before the limit, maybe-charged at the limit, one request (fake timers)", async () => {
    vi.useFakeTimers();
    try {
      const { c, calls } = conn(() => new Promise<Response>(() => undefined), { timeoutMs: 5_000 });
      let settled: unknown = null;
      void create(c, TEXT_BODY).then((out) => (settled = out));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toMatchObject({ ok: false, charged: "maybe", code: "provider_timeout" });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.init.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("network error: charged \"maybe\", provider_unknown", async () => {
    const { c } = conn(() => Promise.reject(new TypeError("fetch failed")));
    expect(await create(c, TEXT_BODY)).toMatchObject({ ok: false, charged: "maybe", httpStatus: null, code: "provider_unknown" });
  });

  it("200 without output: charged \"maybe\", no_output", async () => {
    const { c } = conn(() => json(200, { id: "i1", status: "completed", steps: [{ type: "thought", summary: [] }] }));
    expect(await create(c, TEXT_BODY)).toMatchObject({ ok: false, charged: "maybe", httpStatus: 200, code: "no_output" });
  });

  it("200 with non-JSON: charged \"maybe\", bad_body", async () => {
    const { c } = conn(() => new Response("<html>oops</html>", { status: 200 }));
    expect(await create(c, TEXT_BODY)).toMatchObject({ ok: false, charged: "maybe", httpStatus: 200, code: "bad_body" });
  });

  it("200 incomplete (hit max_output_tokens): charged \"maybe\", incomplete", async () => {
    const { c } = conn(() => json(200, textAnswer({ status: "incomplete" })));
    expect(await create(c, TEXT_BODY)).toMatchObject({ ok: false, charged: "maybe", code: "incomplete" });
  });

  it("200 failed or cancelled on create: charged \"maybe\", job_failed", async () => {
    for (const status of ["failed", "cancelled"]) {
      const { c } = conn(() => json(200, { id: "i1", status }));
      expect(await create(c, IMAGE_BODY)).toMatchObject({ ok: false, charged: "maybe", code: "job_failed" });
    }
  });

  it("background 200 without an id: charged \"maybe\", bad_body", async () => {
    const { c } = conn(() => json(200, { status: "in_progress" }));
    expect(await create(c, IMAGE_BODY)).toMatchObject({ ok: false, charged: "maybe", code: "bad_body" });
  });

  it("unary 200 with the expected output is ok; `expect` overrides response_format", async () => {
    const { c } = conn(() => json(200, textAnswer()));
    const out = await create(c, TEXT_BODY);
    expect(out.ok).toBe(true);
    const music = conn(() => json(200, { id: "m", status: "completed", steps: [{ type: "model_output", content: [{ type: "audio", mime_type: "audio/mpeg", data: "QUJD" }] }] }));
    expect((await create(music.c, { model: "lyria-3-clip-preview", input: "calm", store: false }, { expect: "audio" })).ok).toBe(true);
    expect(await create(music.c, { model: "lyria-3-clip-preview", input: "calm", store: false })).toMatchObject({ ok: false, code: "no_output" });
  });

  it("no message or log line carries the key, even when Google or fetch echoes it", async () => {
    const echoes: Array<() => Response | Promise<Response>> = [
      () => Promise.reject(new Error(`connect failed for ${GEMINI_INTERACTIONS_URL}?key=${KEY} with x-goog-api-key: ${KEY}`)),
      () => json(400, { error: { status: "INVALID_ARGUMENT", message: `API key ${KEY} not valid` } }),
      () => json(500, { error: { status: `BAD_${KEY}`, message: KEY } }),
      () => new Response(`not json ${KEY}`, { status: 200 }),
    ];
    for (const respond of echoes) {
      const { c, logs } = conn(respond);
      const out = await create(c, TEXT_BODY);
      expect(out.ok).toBe(false);
      expect(logs.length).toBeGreaterThan(0);
      expect(JSON.stringify(out)).not.toContain(KEY);
      expect(JSON.stringify(logs)).not.toContain(KEY);
      expect(JSON.stringify(logs)).not.toContain("key=");
    }
    const { c, logs } = conn(() => json(400, { error: { status: "INVALID_ARGUMENT" } }));
    await create(c, TEXT_BODY);
    expect(logs[0]).toEqual({ event: "studio.gemini.create_failed", fields: expect.objectContaining({ httpStatus: 400, code: "bad_request", charged: "no", google: "INVALID_ARGUMENT" }) });
    const failing = conn(() => Promise.reject(new Error(`boom ${KEY}`)));
    expect(await remove(failing.c, "v1_abc")).toEqual({ ok: false, httpStatus: null });
    await expect(get(failing.c, "v1_abc")).rejects.toSatisfy((e: Error) => !e.message.includes(KEY));
    expect(JSON.stringify(failing.logs)).not.toContain(KEY);
  });
});

describe("AC2: get and remove", () => {
  it("get throws a GeminiReadError on any failure: 404, 503, timeout, non-JSON", async () => {
    for (const respond of [() => json(404, {}), () => json(503, {}), () => new Promise<Response>(() => undefined), () => new Response("x", { status: 200 })]) {
      const { c } = conn(respond, { timeoutMs: 20 });
      await expect(get(c, "v1_abc")).rejects.toBeInstanceOf(GeminiReadError);
    }
  });

  it("remove is best effort: a 500 or a network error returns ok false, logs, never throws", async () => {
    const bad = conn(() => json(500, {}));
    expect(await remove(bad.c, "v1_abc")).toEqual({ ok: false, httpStatus: 500 });
    expect(bad.logs[0]).toEqual({ event: "studio.gemini.delete_failed", fields: { httpStatus: 500, reason: "answer" } });
    const down = conn(() => Promise.reject(new Error("down")));
    expect(await remove(down.c, "v1_abc")).toEqual({ ok: false, httpStatus: null });
  });
});

describe("AC2: output extractor on sample JSON", () => {
  it("takes the last model_output block, skipping thoughts and the earlier draft", () => {
    expect(geminiOutput(SAMPLE, "image")).toEqual({ type: "image", mimeType: "image/png", data: "TEFURVNU", text: null });
    expect(geminiOutput(SAMPLE, "text")).toEqual({ type: "text", mimeType: null, data: null, text: "Here is the final poster." });
    expect(geminiOutput(SAMPLE, "audio")).toBeNull();
    expect(geminiOutput(SAMPLE, "video")).toBeNull();
  });

  it("returns null on shapes that are not an interaction", () => {
    for (const body of [null, undefined, "x", 1, {}, { steps: "x" }, { steps: [null, 1, { type: "model_output" }, { type: "model_output", content: [{ type: "image", data: "" }] }] }]) {
      expect(geminiOutput(body, "image")).toBeNull();
    }
  });

  it("backgroundState: in_progress pending, completed done, everything else failed with charged maybe", () => {
    const of = (status: string | null, body: unknown = SAMPLE): GeminiInteraction => ({ id: "i", status, body });
    expect(backgroundState(of("in_progress"), "image")).toEqual({ state: "pending" });
    expect(backgroundState(of("completed"), "image")).toMatchObject({ state: "done", output: { data: "TEFURVNU" } });
    expect(backgroundState(of("completed", { steps: [] }), "image")).toMatchObject({ state: "failed", charged: "maybe", code: "no_output" });
    expect(backgroundState(of("failed"), "image")).toMatchObject({ state: "failed", charged: "maybe", code: "job_failed" });
    expect(backgroundState(of("cancelled"), "image")).toMatchObject({ state: "failed", charged: "maybe", code: "job_failed" });
    expect(backgroundState(of("incomplete"), "image")).toMatchObject({ state: "failed", charged: "maybe", code: "incomplete" });
    expect(backgroundState(of(`weird ${KEY}`), "image")).toMatchObject({ state: "failed", message: expect.not.stringContaining(KEY) });
  });
});

describe("AC3: prices", () => {
  it("cites the pricing page", () => {
    expect(GEMINI_PRICING_URL).toBe("https://ai.google.dev/gemini-api/docs/pricing");
  });

  it("Lyria, Nano Banana 2.1, Omni per resolution, Hydrogen", () => {
    expect(lyriaUsd("lyria-3-clip-preview")).toBe(0.04);
    expect(lyriaUsd("lyria-3.5")).toBe(0.08);
    expect(() => lyriaUsd("lyria-9")).toThrow();
    expect(imageUsd("1K")).toBe(0.0336);
    expect(imageUsd("2K")).toBe(0.0504);
    expect(omniUsd(1, "360p")).toBeCloseTo(0.023172, 9);
    expect(omniUsd(1, "720p")).toBeCloseTo(0.069504, 9);
    expect(omniUsd(1, "1080p")).toBeCloseTo(0.104256, 9);
    expect(usdToCredits(omniUsd(10, "720p"))).toBe(11.1206);
    expect(hydrogenUsd(1_000_000, 0)).toBe(1.5);
    expect(hydrogenUsd(0, 1_000_000)).toBe(7.5);
  });

  it("TTS switches price at 2027-01-01T00:00:00Z", () => {
    expect(ttsUsd(10, new Date("2026-12-31T23:59:59Z"))).toBeCloseTo(0.00225, 12);
    expect(ttsUsd(10, new Date("2027-01-01T00:00:00Z"))).toBeCloseTo(0.0045, 12);
    const usage = { total_input_tokens: 1_000_000, total_output_tokens: 1_000_000 };
    expect(usageCost("gemini-3.8-flash-tts", usage, new Date("2026-12-31T23:59:59Z"))).toBe(usdToCredits(0.5 + 9));
    expect(usageCost("gemini-3.8-flash-tts", usage, new Date("2027-01-01T00:00:00Z"))).toBe(usdToCredits(1 + 18));
  });

  it("estimateInput is chars / 4 plus 1,120 tokens per reference; estimates add input to output", () => {
    expect(estimateInput(400, 0)).toBe(100);
    expect(estimateInput(401, 2)).toBe(101 + 2240);
    expect(estimateInput(-5, Number.NaN)).toBe(0);
    const bare = estimateCredits("gemini-omni-1.2-flash", omniUsd(10, "720p"), 0, 0);
    expect(bare).toBe(11.1206);
    const withRefs = estimateCredits("gemini-omni-1.2-flash", omniUsd(10, "720p"), 0, 6);
    expect(withRefs).toBe(usdToCredits(omniUsd(10, "720p") + (6 * 1120 * 1.5) / 1_000_000));
    expect(withRefs).toBeGreaterThan(bare);
    expect(estimateCredits("lyria-3-clip-preview", 0.04, 4000)).toBe(0.64);
  });

  it("usageCost: input at the input rate, output plus thought at the output rate; null when missing or garbage", () => {
    expect(usageCost("gemini-4-hydrogen", { total_input_tokens: 6000, total_output_tokens: 2000, total_thought_tokens: 48 })).toBe(usdToCredits(hydrogenUsd(6000, 2048)));
    expect(usageCost("gemini-nano-banana-2.1", (SAMPLE as { usage: unknown }).usage)).toBe(usdToCredits((1520 * 1.5 + (1680 + 210) * 30) / 1_000_000));
    expect(usageCost("gemini-4-hydrogen", undefined)).toBeNull();
    expect(usageCost("gemini-4-hydrogen", null)).toBeNull();
    expect(usageCost("gemini-4-hydrogen", { total_input_tokens: "6000", total_output_tokens: 1 })).toBeNull();
    expect(usageCost("gemini-4-hydrogen", { total_input_tokens: 1, total_output_tokens: -1 })).toBeNull();
    expect(usageCost("gemini-4-hydrogen", { total_input_tokens: 1, total_output_tokens: 1, total_thought_tokens: Number.NaN })).toBeNull();
    expect(usageCost("lyria-3.5", { total_input_tokens: 1, total_output_tokens: 1 })).toBeNull();
    expect(usageCost("gemini-foo", { total_input_tokens: 1, total_output_tokens: 1 })).toBeNull();
  });

  it("settleCredits is max(estimate, usage cost) and never below the estimate", () => {
    expect(settleCredits(0.4, 0.55)).toBe(0.55);
    expect(settleCredits(0.4, 0.1)).toBe(0.4);
    expect(settleCredits(0.4, null)).toBe(0.4);
    expect(settleCredits(0.4, Number.NaN)).toBe(0.4);
    expect(settleCredits(0.4, usageCost("gemini-4-hydrogen", "garbage"))).toBe(0.4);
  });

  it("the cap is USD 30 = 480 credits; exactly 480 passes, more is refused", () => {
    expect(GEMINI_MONTHLY_USD_CAP).toBe(30);
    expect(geminiCapCredits()).toBe(480);
    expect(() => assertGeminiCapFits(479, 1)).not.toThrow();
    expect(() => assertGeminiCapFits(479.5, 1)).toThrow(expect.objectContaining({ code: "provider_cap_reached" }));
    try {
      assertGeminiCapFits(479.5, 1);
    } catch (e) {
      expect((e as Error).message).toBe("Gemini's monthly limit of USD 30 is used up: USD 29.97 spent this month, this needs USD 0.06. Nothing was started. It resets on the 1st (UTC).");
    }
  });
});

describe("AC7: fake mode", () => {
  it("PIB_STUDIO_FAKE_PROVIDER=1: no key read and no fetch, across create, get and remove", async () => {
    vi.stubEnv("PIB_STUDIO_FAKE_PROVIDER", "1");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const geminiKey = vi.fn(async () => KEY);
    const client = await geminiClientFor({ geminiKey });
    expect(client.fake).toBe(true);
    const started = await client.create(IMAGE_BODY);
    expect(started).toMatchObject({ ok: true, interaction: { status: "in_progress" } });
    const id = started.ok ? started.interaction.id! : "";
    expect(backgroundState(await client.get(id), "image")).toMatchObject({ state: "done" });
    expect(await client.remove(id)).toEqual({ ok: true, httpStatus: 200 });
    for (const body of [TEXT_BODY, { model: "lyria-3.5", input: "calm", store: false }, { model: "gemini-3.8-flash-tts", input: [], response_format: { type: "audio", mime_type: "audio/wav" }, store: false }]) {
      expect((await client.create(body as GeminiCreateBody)).ok).toBe(true);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(geminiKey).not.toHaveBeenCalled();
  });

  it("is deterministic and its media sniffs as the real type", async () => {
    const a = fakeGeminiClient();
    const b = fakeGeminiClient();
    const cases: Array<[GeminiCreateBody, "image" | "video" | "audio", string]> = [
      [{ model: "gemini-nano-banana-2.1", input: "x", response_format: { type: "image" }, background: true }, "image", "image/png"],
      [{ model: "gemini-omni-1.2-flash", input: "x", response_format: { type: "video" }, background: true }, "video", "video/mp4"],
      [{ model: "gemini-3.8-flash-tts", input: "x", response_format: { type: "audio", mime_type: "audio/wav" }, store: false }, "audio", "audio/wav"],
      [{ model: "lyria-3-clip-preview", input: "x", store: false }, "audio", "audio/mpeg"],
    ];
    for (const [body, type, mime] of cases) {
      const one = await a.create(body);
      const two = await b.create(body);
      expect(one).toEqual(two);
      const interaction = body.background ? await a.get(one.ok ? one.interaction.id! : "") : one.ok ? one.interaction : null;
      const out = geminiOutput(interaction!.body, type)!;
      expect(sniffMime(new Uint8Array(Buffer.from(out.data!, "base64")))).toBe(mime);
      expect((interaction!.body as { usage: unknown }).usage).toEqual(FAKE_GEMINI_USAGE);
    }
    await expect(a.get("v1_unknown")).rejects.toBeInstanceOf(GeminiReadError);
    expect(a.calls.map((c) => c.op)).toContain("create");
  });
});

describe("AC9: today's downloadOutput fails the Gemini marker closed", () => {
  it("rejects gemini:interaction/abc as not https, with zero network calls", async () => {
    const t = { resolve: vi.fn(async () => []), get: vi.fn() } as unknown as DownloadTransport & { resolve: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
    await expect(downloadOutput("gemini:interaction/abc", { transport: t })).rejects.toThrow("The result is not on an https URL");
    expect(t.resolve).not.toHaveBeenCalled();
    expect(t.get).not.toHaveBeenCalled();
  });
});

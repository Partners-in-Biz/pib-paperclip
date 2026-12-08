/** Gemini media in the queue (PAR-16131, plan PAR-16114 T3): catalog, routing, body, price, outcomes, bytes, pickers. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRuntime } from "../src/generation.js";
import { geminiClient, geminiOutput, type FetchLike } from "../src/gemini/client.js";
import { fakeGeminiClient } from "../src/gemini/fake.js";
import {
  assertGeminiImageParams,
  decodeMedia,
  geminiImageBody,
  assertGeminiVideoParams,
  geminiImageCredits,
  geminiProvider,
  isProviderMarker,
  markerFor,
  MAX_REFERENCE_BYTES,
  readReferenceImages,
} from "../src/gemini/media.js";
import { usageCost } from "../src/gemini/price.js";
import { findModel, MODEL_CATALOG, NB21_RATIOS, OMNI_MAX_CREDITS_PER_JOB, providerOf } from "../src/models.js";
import { GEMINI_NOT_SET_NOTE, pageModelsFor, PAGE_MODELS } from "../src/page.js";
import { FAKE_OUTPUT_PNG_BASE64, ProviderError } from "../src/provider.js";
import { BOARD_MODELS, boardModels, geminiReadyFrom } from "../src/ui/board-generate.js";
import { geminiReady } from "../src/service.js";

const NB = "gemini-nano-banana-2.1";
const KEY = "test-gemini-key-NOT-REAL-7f3a91";
const SAMPLE = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "gemini-interaction.json"), "utf8")) as unknown;
const PNG = Buffer.from(FAKE_OUTPUT_PNG_BASE64, "base64");
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function realClient(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; method: string }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, method: String(init.method) });
    return respond(url, init);
  };
  return { client: geminiClient({ apiKey: KEY, fetchImpl, timeoutMs: 200 }), calls };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("AC1/AC4: catalog entry and routing", () => {
  it("NB2.1 is an offered, priced image model on provider gemini with Google's ratios, 1K/2K and 0-14 references", () => {
    const nb = findModel(NB)!;
    expect(nb).toMatchObject({ provider: "gemini", kind: "image", resolutions: ["1K", "2K"], refField: "inline", minRefs: 0, maxRefs: 14, offered: true, priced: true });
    expect(nb.ratios).toEqual(NB21_RATIOS);
    for (const r of ["9:16", "16:9", "1:1", "5:4"]) expect(nb.ratios).toContain(r);
  });

  it("every other catalog model, and any unknown id (gemini-foo included), routes to Higgsfield", () => {
    for (const m of MODEL_CATALOG) if (m.id !== NB && m.id !== "gemini-omni-1.2-flash") expect([m.id, m.provider, providerOf(m.id)]).toEqual([m.id, "higgsfield", "higgsfield"]);
    expect(providerOf("gemini-foo")).toBe("higgsfield");
    expect(providerOf("gemini-nano-banana-2.1/x")).toBe("higgsfield");
    expect(providerOf(NB)).toBe("gemini");
  });
});

describe("request body and price", () => {
  it("builds the exact background body with inline references", () => {
    const body = geminiImageBody(NB, { prompt: "a red chair", aspect_ratio: "9:16", resolution: "2K" }, [{ mime_type: "image/png", data: "AAAA" }]);
    expect(JSON.stringify(body)).toBe(
      '{"model":"gemini-nano-banana-2.1","input":[{"type":"text","text":"a red chair"},{"type":"image","mime_type":"image/png","data":"AAAA"}],"response_format":{"type":"image","aspect_ratio":"9:16","image_size":"2K"},"background":true}',
    );
    expect(geminiImageBody(NB, { prompt: "x" }).response_format).toEqual({ type: "image", image_size: "1K" });
  });

  it("refuses URL or unknown fields, ratios Google doesn't list and 4K", () => {
    expect(() => assertGeminiImageParams(NB, { prompt: "x", image_urls: ["https://evil.example/a.png"] })).toThrow(expect.objectContaining({ code: "bad_request" }));
    expect(() => assertGeminiImageParams(NB, { prompt: "x", aspect_ratio: "7:9" })).toThrow(expect.objectContaining({ code: "bad_request" }));
    expect(() => assertGeminiImageParams(NB, { prompt: "x", resolution: "4K" })).toThrow(expect.objectContaining({ code: "bad_request" }));
    expect(() => assertGeminiImageParams(NB, { prompt: "x", aspect_ratio: "16:9", resolution: "1K" })).not.toThrow();
  });

  it("prices output plus input: 1K with a 400-char prompt, then 2K with 14 references", () => {
    // USD 0.0336 + 100 tokens x 1.50/1M = 0.03375 -> 0.54 credits.
    expect(geminiImageCredits(NB, { prompt: "p".repeat(400) }, 0)).toBe(0.54);
    // USD 0.0504 + (1 + 14 x 1,120) tokens x 1.50/1M = 0.0739215 -> 1.1827 credits, under the 2-credit ceiling.
    const most = geminiImageCredits(NB, { prompt: "abcd", resolution: "2K" }, 14);
    expect(most).toBeCloseTo(1.1827, 4);
    expect(most).toBeLessThanOrEqual(findModel(NB)!.maxCreditsPerJob!);
  });
});

describe("AC2b: typed outcome on submit (never unavailable or out_of_credits)", () => {
  const submitWith = async (respond: () => Response | Promise<Response>) => {
    const { client } = realClient(() => respond());
    return geminiProvider(client).submit(NB, { prompt: "x" }).then(
      (id) => ({ id }),
      (error: unknown) => ({ code: (error as ProviderError).code, message: (error as Error).message }),
    );
  };

  it.each([500, 502, 503])("HTTP %s is unknown (kept, never sent again)", async (status) => {
    expect(await submitWith(() => json(status, { error: { status: "UNAVAILABLE" } }))).toMatchObject({ code: "unknown" });
  });

  it("a timeout and a network error are unknown", async () => {
    expect(await submitWith(() => new Promise<Response>(() => undefined))).toMatchObject({ code: "unknown" });
    expect(await submitWith(() => Promise.reject(new TypeError("fetch failed https://x?key=" + KEY)))).toMatchObject({ code: "unknown" });
  });

  it.each([400, 401, 403, 404, 429])("HTTP %s is rejected (refunded), never out_of_credits", async (status) => {
    const out = await submitWith(() => json(status, { error: { status: "RESOURCE_EXHAUSTED" } }));
    expect(out).toMatchObject({ code: "rejected" });
    expect(JSON.stringify(out)).not.toContain(KEY);
  });

  it("a background create returns Google's id", async () => {
    expect(await submitWith(() => json(200, { id: "v1_job", status: "in_progress" }))).toEqual({ id: "v1_job" });
  });

  it("an unknown gemini-foo id never reaches the Gemini client", async () => {
    const client = fakeGeminiClient();
    await expect(geminiProvider(client).submit("gemini-foo", { prompt: "x" })).rejects.toMatchObject({ code: "rejected" });
    await expect(geminiProvider(client).estimate("gemini-foo", { prompt: "x" })).rejects.toMatchObject({ code: "no_price" });
    expect(client.calls).toHaveLength(0);
  });
});

describe("status, output bytes and cleanup", () => {
  const getting = (body: unknown, status = 200) => realClient(() => json(status, body));

  it("in_progress is pending; failed and cancelled are failed with charged maybe", async () => {
    expect(await geminiProvider(getting({ id: "j", status: "in_progress" }).client).status("j", NB)).toEqual({ state: "pending" });
    for (const s of ["failed", "cancelled", "incomplete"]) expect(await geminiProvider(getting({ id: "j", status: s }).client).status("j", NB)).toMatchObject({ state: "failed", charged: "maybe" });
    expect(await geminiProvider(getting({ id: "j", status: "completed", steps: [] }).client).status("j", NB)).toMatchObject({ state: "failed", charged: "maybe" });
  });

  it("completed gives the marker (not a URL) and the usage cost in credits", async () => {
    const state = await geminiProvider(getting(SAMPLE).client).status("v1_job", NB);
    expect(state).toEqual({ state: "done", urls: ["gemini:interaction/v1_job"], credits: usageCost(NB, (SAMPLE as { usage: unknown }).usage) });
    expect(isProviderMarker(markerFor("v1_job"))).toBe(true);
    expect(isProviderMarker("https://cdn.example.com/a.png")).toBe(false);
  });

  it("a 404 status read (expired) is rejected, a 500 just retries", async () => {
    await expect(geminiProvider(getting({}, 404).client).status("j", NB)).rejects.toMatchObject({ code: "rejected" });
    await expect(geminiProvider(getting({}, 500).client).status("j", NB)).rejects.toMatchObject({ code: "unavailable" });
  });

  it("fetchOutput decodes a real PNG; text labelled image/png (fixture) is refused", async () => {
    const png = { id: "j", status: "completed", steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/png", data: FAKE_OUTPUT_PNG_BASE64 }] }] };
    expect(Buffer.from(await geminiProvider(getting(png).client).fetchOutput!("j", NB))).toEqual(PNG);
    await expect(geminiProvider(getting(SAMPLE).client).fetchOutput!("j", NB)).rejects.toMatchObject({ code: "unsupported_type" });
  });

  it("checks the data length against the cap before decoding", () => {
    const output = geminiOutput({ steps: [{ type: "model_output", content: [{ type: "image", data: FAKE_OUTPUT_PNG_BASE64 }] }] }, "image")!;
    const from = vi.spyOn(Buffer, "from");
    expect(() => decodeMedia(output, "image", 10)).toThrow(expect.objectContaining({ code: "too_large" }));
    expect(from).not.toHaveBeenCalled();
    from.mockRestore();
    expect(decodeMedia(output, "image").mime).toBe("image/png");
  });

  it("cleanup sends DELETE and throws (for the queue to log) on a failed delete", async () => {
    const ok = realClient(() => new Response(null, { status: 200 }));
    await geminiProvider(ok.client).cleanup!("v1_job");
    expect(ok.calls).toEqual([{ url: "https://generativelanguage.googleapis.com/v1beta/interactions/v1_job", method: "DELETE" }]);
    const bad = realClient(() => new Response(null, { status: 500 }));
    await expect(geminiProvider(bad.client).cleanup!("v1_job")).rejects.toThrow("Gemini delete failed (HTTP 500).");
  });
});

describe("AC5: reference bytes", () => {
  const row = (over: Partial<{ id: string; company_id: string; mime: string; bytes: number; r2_key: string; kind: string }> = {}) => ({ id: "a1", company_id: "co-a", kind: "image", mime: "image/png", bytes: PNG.length, r2_key: "studio/co-a/own/a1/v1.png", ...over });

  it("reads only the row's own company, sniffs the bytes and sends base64", async () => {
    const read = vi.fn(async () => new Uint8Array(PNG));
    expect(await readReferenceImages("co-a", [row()], read)).toEqual([{ mime_type: "image/png", data: FAKE_OUTPUT_PNG_BASE64 }]);
    await expect(readReferenceImages("co-b", [row()], read)).rejects.toMatchObject({ code: "unknown_asset" });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("refuses a gif, a text file posing as png, and more than 14 MB together", async () => {
    await expect(readReferenceImages("co-a", [row({ mime: "image/gif" })], async () => new Uint8Array(PNG))).rejects.toMatchObject({ code: "bad_request" });
    await expect(readReferenceImages("co-a", [row()], async () => new TextEncoder().encode("just some text, not a png"))).rejects.toMatchObject({ code: "bad_request" });
    await expect(readReferenceImages("co-a", [row({ bytes: MAX_REFERENCE_BYTES }), row({ id: "a2" })], async () => new Uint8Array(PNG))).rejects.toMatchObject({ code: "reference_too_large" });
    const big = new Uint8Array(MAX_REFERENCE_BYTES + 1);
    big.set(PNG);
    await expect(readReferenceImages("co-a", [row()], async () => big)).rejects.toMatchObject({ code: "reference_too_large" });
  });
});

describe("AC10: pickers list NB2.1 when configured", () => {
  it("the page lists it only with the key, and otherwise shows it as unavailable with the reason", () => {
    expect(PAGE_MODELS.map((m) => m.id)).toContain(NB);
    expect(pageModelsFor(true).models.map((m) => m.id)).toContain(NB);
    const off = pageModelsFor(false);
    expect(off.models.map((m) => m.id)).not.toContain(NB);
    expect(off.unavailableModels.find((m) => m.id === NB)).toMatchObject({ note: GEMINI_NOT_SET_NOTE });
    expect(off.models).toHaveLength(PAGE_MODELS.length - 2);
  });

  it("the board card lists it only with the key", () => {
    expect(BOARD_MODELS.find((m) => m.id === NB)).toMatchObject({ provider: "gemini", maxRefs: 14 });
    expect(boardModels(true).map((m) => m.id)).toContain(NB);
    expect(boardModels(false).map((m) => m.id)).not.toContain(NB);
    // The card reads readiness from Studio's page list, which the server filters by the key.
    expect(geminiReadyFrom(pageModelsFor(true).models)).toBe(true);
    expect(geminiReadyFrom(pageModelsFor(false).models)).toBe(false);
    expect(geminiReadyFrom(undefined)).toBe(false);
  });

  it("ready means the key resolves, or fake mode", async () => {
    expect(await geminiReady({ hasSecret: async () => true })).toBe(true);
    expect(await geminiReady({ hasSecret: async () => false })).toBe(false);
    expect(await geminiReady({ hasSecret: async () => Promise.reject(new Error("boom")) })).toBe(false);
    vi.stubEnv("PIB_STUDIO_FAKE_PROVIDER", "1");
    expect(await geminiReady({ hasSecret: async () => false })).toBe(true);
  });
});

describe("fake mode", () => {
  it("the default runtime's Gemini provider uses the fake client: key gemini, no fetch, no key read", async () => {
    vi.stubEnv("PIB_STUDIO_FAKE_PROVIDER", "1");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const config = { geminiKey: vi.fn(async () => KEY), higgsfieldKey: vi.fn() } as never;
    const provider = await defaultRuntime.provider(config, "gemini");
    expect(provider.key).toBe("gemini");
    const id = await provider.submit(NB, { prompt: "x" });
    expect(await provider.status(id, NB)).toMatchObject({ state: "done", urls: [`gemini:interaction/${id}`] });
    expect(Buffer.from(await provider.fetchOutput!(id, NB))).toEqual(PNG);
    await provider.cleanup!(id);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((config as { geminiKey: ReturnType<typeof vi.fn> }).geminiKey).not.toHaveBeenCalled();
    expect((await defaultRuntime.provider(config)).key).toBe("fake");
  });
});

const OMNI = "gemini-omni-1.2-flash";

describe("T5: Gemini Omni 1.2 Flash video (PAR-16133)", () => {
  it("AC1: the catalog entry is offered and priced on gemini with Google's ratios, resolutions, 3-15 s (default 10) and 0-6 references", () => {
    expect(findModel(OMNI)).toMatchObject({
      provider: "gemini", kind: "video", ratios: ["9:16", "16:9"], resolutions: ["360p", "720p", "1080p"], refField: "inline", minRefs: 0, maxRefs: 6,
      durationField: "duration", defaultDuration: 10, offered: true, priced: true, maxCreditsPerJob: 26,
    });
    expect(findModel(OMNI)!.durations).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(OMNI_MAX_CREDITS_PER_JOB).toBe(26);
    expect(providerOf(OMNI)).toBe("gemini");
  });

  it("AC2: the body is pinned (duration as \"<n>s\", background true)", () => {
    const body = geminiImageBody(OMNI, { prompt: "a dog runs", aspect_ratio: "9:16", resolution: "720p", duration: 10 }, [{ mime_type: "image/png", data: "AAAA" }]);
    expect(JSON.stringify(body)).toBe(
      '{"model":"gemini-omni-1.2-flash","input":[{"type":"text","text":"a dog runs"},{"type":"image","mime_type":"image/png","data":"AAAA"}],"response_format":{"type":"video","aspect_ratio":"9:16","duration":"10s","resolution":"720p"},"background":true}',
    );
    expect(geminiImageBody(OMNI, { prompt: "x" }).response_format).toEqual({ type: "video", duration: "10s", resolution: "720p" });
  });

  it("AC2: 10 s 720p, no references, empty prompt is 11.1206 credits; 6 references add the input", () => {
    expect(geminiImageCredits(OMNI, { prompt: "", resolution: "720p", duration: 10 }, 0)).toBe(11.1206);
    const six = geminiImageCredits(OMNI, { prompt: "", resolution: "720p", duration: 10 }, 6);
    // 6 x 1,120 tokens x USD 1.50/1M = USD 0.01008 = 0.16128 credits
    expect(six).toBeCloseTo(11.1206 + 0.1613, 3);
    expect(six).toBeGreaterThan(11.1206);
    expect(geminiImageCredits(OMNI, { prompt: "", resolution: "1080p", duration: 15 }, 6)).toBeLessThanOrEqual(26);
  });

  it("refuses ratios, resolutions, durations and fields Google doesn't list", () => {
    expect(() => assertGeminiVideoParams(OMNI, { prompt: "x", aspect_ratio: "1:1" })).toThrow(/ratios/);
    expect(() => assertGeminiVideoParams(OMNI, { prompt: "x", resolution: "4K" })).toThrow(/resolution/);
    expect(() => assertGeminiVideoParams(OMNI, { prompt: "x", duration: 2 })).toThrow(/3 to 15/);
    expect(() => assertGeminiVideoParams(OMNI, { prompt: "x", image_url: "https://x" })).toThrow(/takes only/);
  });

  it("AC3: Veo 3.1 and 3.1 Lite stay unavailable with the shutdown note", () => {
    for (const id of ["veo3_1", "veo3_1_lite"]) {
      const veo = MODEL_CATALOG.find((m) => m.id === id)!;
      expect(veo).toMatchObject({ offered: false, priced: false, note: "Shut down in the Gemini API on 22 Oct 2026: use Gemini Omni Flash" });
    }
  });

  it("AC4: in_progress, then completed gives a stored mp4, and cleanup sends DELETE", async () => {
    const mp4 = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]);
    let reads = 0;
    const { client, calls } = realClient((_url, init) => {
      if (init.method === "DELETE") return new Response(null, { status: 200 });
      reads += 1;
      return reads === 1
        ? json(200, { id: "v1_vid", status: "in_progress" })
        : json(200, { id: "v1_vid", status: "completed", steps: [{ type: "model_output", content: [{ type: "video", mime_type: "video/mp4", data: mp4.toString("base64") }] }], usage: { total_input_tokens: 10, total_output_tokens: 57920 } });
    });
    const provider = geminiProvider(client);
    expect(await provider.status("v1_vid", OMNI)).toEqual({ state: "pending" });
    expect(await provider.status("v1_vid", OMNI)).toMatchObject({ state: "done", urls: ["gemini:interaction/v1_vid"] });
    expect(Buffer.from(await provider.fetchOutput!("v1_vid", OMNI))).toEqual(mp4);
    await provider.cleanup!("v1_vid");
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "GET", "DELETE"]);
  });
});

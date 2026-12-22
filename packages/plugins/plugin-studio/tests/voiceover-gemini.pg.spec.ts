/**
 * Voiceover on Gemini TTS (PAR-16132, plan PAR-16114 T4 AC4-AC5) against real Postgres: provider row, cap under the
 * provider lock, refund only on charged "no", kept "maybe" and store failures, usage adjust up, RPC budget.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { recordStoredAsset, type StoreInput } from "../src/assets.js";
import { StudioError } from "../src/errors.js";
import { geminiCapCredits, GEMINI_MONTHLY_USD_CAP } from "../src/gemini/price.js";
import { COMPANY_SCOPE, currentPeriod, setCap } from "../src/ledger.js";
import { createEditAction } from "../src/video-edit/actions.js";
import { GEMINI_WAIT_MS, withChargeNote } from "../src/video-edit/gemini-voiceover.js";
import type { ProbeResult } from "../src/video-edit/probe.js";
import { fakeTextToSpeech, GEMINI_TTS_VOICES, geminiTextToSpeech, type TextToSpeech, type TtsResult } from "../src/video-edit/tts.js";
import { ttsCredits } from "../src/video-edit/tts-price.js";
import { voiceoverAction, type VoiceoverDeps } from "../src/video-edit/voiceover.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const USER = { userId: "owner-1" };
const SCRIPT = "Welcome to the spring sale. Everything is twenty percent off, secret-launch-code.";
const NOW = Date.parse("2026-12-15T10:00:00Z");
const C = ttsCredits(SCRIPT.length, "gemini", new Date(NOW));
const PERIOD = currentPeriod();

const available = await embeddedAvailable();
let pg: Pg;
beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});
afterEach(() => vi.unstubAllEnvs());

const T = (name: string) => `${pg.db.namespace}.${name}`;
const logs: Array<[string, string]> = [];
const makeCtx = (): PluginContext =>
  ({
    db: pg.db,
    logger: { info: (...a: unknown[]) => logs.push(["info", JSON.stringify(a)]), warn: (...a: unknown[]) => logs.push(["warn", JSON.stringify(a)]), error: (...a: unknown[]) => logs.push(["error", JSON.stringify(a)]), debug: () => undefined },
    config: { get: async () => ({}) },
    state: { get: async () => null, set: async () => undefined, delete: async () => undefined },
    projects: { get: async () => null },
  }) as unknown as PluginContext;

const sound = (durationSec: number): ProbeResult => ({ durationSec, width: null, height: null, fps: null, videoCodec: null, audioCodec: "pcm_s16le", hasVideo: false, hasAudio: true, formatName: "wav", sizeBytes: 44 }) as unknown as ProbeResult;

function wav(): Uint8Array<ArrayBuffer> {
  const b = Buffer.alloc(44 + 800);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + 800, 4);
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
  b.writeUInt32LE(800, 40);
  return new Uint8Array(b);
}
const ok = (usageCredits: number | null = null): TtsResult => ({ audio: wav(), mime: "audio/wav", usageCredits });
/** A Gemini seam whose answer the test decides; counts calls. */
const gem = (result: TtsResult | (() => Promise<TtsResult>)): TextToSpeech & { calls: number } => {
  const g = { key: "gemini", model: "gemini-3.8-flash-tts", voices: GEMINI_TTS_VOICES, defaultVoice: "Kore", calls: 0, synthesize: async () => (g.calls++, typeof result === "function" ? result() : result) };
  return g;
};
/** The real Gemini seam over an injected fetch (the T1 outcome mapping end to end). */
const real = (fetchImpl: (url: string, init: RequestInit) => Promise<Response>, timeoutMs?: number) => geminiTextToSpeech("test-gemini-key", fetchImpl, { timeoutMs });
const never = () => new Promise<void>(() => undefined);
/** The fields of a voiceover answer these tests read (placed or synthesizing). */
type VoiceoverOut = { status: string; assetId?: string; generationId?: string; creditsCharged?: number; start?: number; revision?: number; message?: string };

describe("withChargeNote", () => {
  it("says the charge once, whatever the client already said", () => {
    expect(withChargeNote("Gemini failed (HTTP 503); it may still have been charged.", false)).toBe("Gemini failed (HTTP 503). It may have been charged.");
    expect(withChargeNote("Gemini refused this request (key permission or content policy). Nothing was charged.", true)).toBe("Gemini refused this request (key permission or content policy). Nothing was charged.");
    expect(withChargeNote("Gemini could not read this request. Check the prompt and settings.", true)).toBe("Gemini could not read this request. Check the prompt and settings. Nothing was charged.");
  });
});

describe.skipIf(!available)("Voiceover on Gemini against real Postgres", () => {
  let ctx: PluginContext;
  let stored: string[];
  let deps: (tts?: TextToSpeech, over?: Partial<VoiceoverDeps>) => VoiceoverDeps;
  beforeEach(async () => {
    await pg.reset();
    logs.length = 0;
    ctx = makeCtx();
    stored = [];
    for (const co of [CO, OTHER]) await setCap(ctx, co, COMPANY_SCOPE, 1000, "owner-1");
    const store = async (input: StoreInput) => {
      const id = input.id!;
      await recordStoredAsset(ctx, { ...input, id, key: `studio/${input.companyId}/own/${id}/v1.wav`, size: input.bytes.length, sha256: "x" });
      stored.push(id);
      return id;
    };
    // A fixed clock; the wait and the deadline never fire unless a test says so.
    deps = (tts = gem(ok()), over = {}) => ({ tts, store, probe: async () => sound(4.5), now: () => NOW, sleep: never, ...over });
  });

  const rows = async (sql: string, params: unknown[] = []) => (await pg.db.query(sql, params)) as Record<string, unknown>[];
  const ledger = () => rows(`SELECT kind, credits::float AS credits FROM ${T("credit_ledger")} ORDER BY kind`);
  const gens = () => rows(`SELECT status, provider, model, error_code, asset_id, params, actual_credits::float AS actual FROM ${T("generations")}`);
  const newEdit = async (companyId = CO) => createEditAction(ctx, companyId, { title: "Spring ad" }, USER);
  const p = (edit: { id: string; revision: number }, extra: Record<string, unknown> = {}) => ({ editId: edit.id, baseRevision: edit.revision, script: SCRIPT, at: 2, ...extra });
  const useCap = async (credits: number) => {
    const id = `00000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, "0")}`;
    await pg.db.execute(`INSERT INTO ${T("generations")} (id, group_id, company_id, provider, model, prompt, period, estimated_credits) VALUES ($1, $1, $2, 'gemini', 'm', 'p', $3, 1)`, [id, CO, PERIOD]);
    await pg.db.execute(`INSERT INTO ${T("credit_ledger")} (generation_id, kind, company_id, period, credits) VALUES ($1, 'reserve', $2, $3, $4)`, [id, CO, PERIOD, credits]);
  };

  it("speaks with Kore by default, ledger provider gemini, one reserve, placed at `at`; no script in logs", async () => {
    const edit = await newEdit();
    const out = (await voiceoverAction(ctx, CO, p(edit), USER, deps())) as VoiceoverOut;
    expect(C).toBeGreaterThan(0);
    expect(out).toMatchObject({ status: "succeeded", creditsCharged: C, start: 2, revision: edit.revision + 1 });
    expect(await ledger()).toEqual([{ kind: "reserve", credits: C }]);
    const [g] = await gens();
    expect(g).toMatchObject({ status: "succeeded", provider: "gemini", model: "gemini-3.8-flash-tts", asset_id: out.assetId, actual: C });
    expect(g!.params).toMatchObject({ voice: "Kore", licence: "gemini-api-terms", synthid: true });
    expect(logs.map((l) => l[1]).join("\n")).not.toContain("secret-launch-code");
  });

  it("usage above the estimate adds one adjust row of the difference; usage below adds none", async () => {
    const edit = await newEdit();
    await voiceoverAction(ctx, CO, p(edit), USER, deps(gem(ok(C + 0.5))));
    expect(await ledger()).toEqual([{ kind: "adjust", credits: 0.5 }, { kind: "reserve", credits: C }]);
    expect((await gens())[0]).toMatchObject({ actual: C + 0.5 });
    await pg.reset();
    await setCap(ctx, CO, COMPANY_SCOPE, 1000, "owner-1");
    const again = await newEdit();
    await voiceoverAction(ctx, CO, p(again), USER, deps(gem(ok(C / 10))));
    expect(await ledger()).toEqual([{ kind: "reserve", credits: C }]);
  });

  it("Gemini cap reached: provider_cap_reached, no call, no row, no reserve", async () => {
    const edit = await newEdit();
    await useCap(geminiCapCredits() - C / 2);
    const g = gem(ok());
    await expect(voiceoverAction(ctx, CO, p(edit), USER, deps(g))).rejects.toMatchObject({ code: "provider_cap_reached", message: expect.stringContaining(`USD ${GEMINI_MONTHLY_USD_CAP}`) });
    expect(g.calls).toBe(0);
    expect(await gens()).toHaveLength(1); // only the seeded usage row
    expect(await ledger()).toHaveLength(1);
  });

  it("two parallel calls with room for one reserve exactly once, across two companies (provider:gemini lock)", async () => {
    await useCap(geminiCapCredits() - C);
    const a = await newEdit(CO);
    const b = await newEdit(OTHER);
    const both = await Promise.allSettled([voiceoverAction(ctx, CO, p(a), USER, deps()), voiceoverAction(ctx, OTHER, p(b), USER, deps())]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(both.filter((r) => r.status === "rejected")[0]).toMatchObject({ reason: { code: "provider_cap_reached" } });
    expect(await rows(`SELECT 1 FROM ${T("credit_ledger")} WHERE kind = 'reserve' AND credits = $1`, [C])).toHaveLength(1);
  });

  it("TTS timeout: failed, reserve kept, \"It may have been charged\"", async () => {
    const edit = await newEdit();
    const err = await voiceoverAction(ctx, CO, p(edit), USER, deps(real(() => new Promise<Response>(() => undefined), 20))).catch((e) => e);
    expect(err).toMatchObject({ code: "provider_timeout", message: "Gemini did not answer in time. It may have been charged." });
    expect(await ledger()).toEqual([{ kind: "reserve", credits: C }]);
    expect((await gens())[0]).toMatchObject({ status: "failed", error_code: "provider_timeout", asset_id: null });
  });

  it("TTS 503: failed, reserve kept", async () => {
    const edit = await newEdit();
    const err = await voiceoverAction(ctx, CO, p(edit), USER, deps(real(async () => new Response("unavailable", { status: 503 })))).catch((e) => e);
    expect(err.message).toContain("It may have been charged.");
    expect(err.message).not.toContain("Nothing was charged");
    expect(await ledger()).toEqual([{ kind: "reserve", credits: C }]);
    expect((await gens())[0]).toMatchObject({ status: "failed", error_code: "provider_error" });
  });

  it("TTS 400: failed, refunded once, \"Nothing was charged\"", async () => {
    const edit = await newEdit();
    const err = await voiceoverAction(ctx, CO, p(edit), USER, deps(real(async () => new Response('{"error":{"status":"INVALID_ARGUMENT"}}', { status: 400 })))).catch((e) => e);
    expect(err).toMatchObject({ code: "bad_request", message: expect.stringContaining("Nothing was charged.") });
    expect(await ledger()).toEqual([{ kind: "refund", credits: -C }, { kind: "reserve", credits: C }]);
    expect((await gens())[0]).toMatchObject({ status: "failed", provider: "gemini" });
  });

  it("store failure after a good synth: failed store_failed, reserve kept, \"charged, not saved\"", async () => {
    const edit = await newEdit();
    const err = await voiceoverAction(ctx, CO, p(edit), USER, deps(gem(ok()), { store: async () => Promise.reject(new Error("R2 down")) })).catch((e) => e);
    expect(err).toMatchObject({ code: "store_failed", message: expect.stringContaining("charged, not saved") });
    expect(await ledger()).toEqual([{ kind: "reserve", credits: C }]);
    expect((await gens())[0]).toMatchObject({ status: "failed", error_code: "store_failed" });
  });

  it("an xAI error is still refunded with \"Nothing was charged\" (unchanged path)", async () => {
    const edit = await newEdit();
    const xai = { ...fakeTextToSpeech(), key: "xai", synthesize: async () => Promise.reject(new StudioError("Text to speech failed (500).", "provider_error")) } as TextToSpeech;
    const err = await voiceoverAction(ctx, CO, p(edit), USER, { tts: xai, store: async () => "x", probe: async () => sound(1) }).catch((e) => e);
    expect(err.message).toContain("Nothing was charged.");
    const c = ttsCredits(SCRIPT.length);
    expect(await ledger()).toEqual([{ kind: "refund", credits: -c }, { kind: "reserve", credits: c }]);
    expect((await gens())[0]).toMatchObject({ provider: "xai", status: "failed" });
  });

  it("fake mode with provider gemini: the Gemini fake (WAV), never the network", async () => {
    vi.stubEnv("PIB_STUDIO_FAKE_PROVIDER", "1");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const edit = await newEdit();
      const d = deps();
      delete d.tts;
      const out = (await voiceoverAction(ctx, CO, p(edit, { provider: "gemini", voice: "puck" }), USER, d)) as VoiceoverOut;
      expect(out).toMatchObject({ status: "succeeded" });
      expect((await gens())[0]).toMatchObject({ provider: "gemini", params: expect.objectContaining({ voice: "Puck" }) });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("an unknown Gemini voice is refused before anything is written", async () => {
    const edit = await newEdit();
    const g = gem(ok());
    await expect(voiceoverAction(ctx, CO, p(edit, { voice: "eve" }), USER, deps(g))).rejects.toMatchObject({ code: "bad_request" });
    expect(g.calls).toBe(0);
    expect(await gens()).toEqual([]);
  });

  describe("RPC budget (30 s host limit)", () => {
    const clock = (start = NOW) => {
      let t = start;
      const sleepers: Array<{ at: number; wake: () => void }> = [];
      return {
        now: () => t,
        sleep: (ms: number) => new Promise<void>((resolve) => sleepers.push({ at: t + ms, wake: resolve })),
        advance(ms: number) {
          t += ms;
          for (const s of sleepers.filter((x) => x.at <= t)) s.wake();
        },
      };
    };

    it("a slow voice waits 12 s, then answers synthesizing; the row settles later and the asset exists", async () => {
      const edit = await newEdit();
      let release!: (r: TtsResult) => void;
      const slow = gem(() => new Promise<TtsResult>((r) => (release = r)));
      let slept = -1;
      const out = (await voiceoverAction(ctx, CO, p(edit), USER, deps(slow, { sleep: async (ms) => void (slept = ms) }))) as VoiceoverOut;
      expect(GEMINI_WAIT_MS).toBe(12_000);
      expect(slept).toBe(12_000);
      expect(out).toMatchObject({ status: "synthesizing", generationId: expect.any(String), message: expect.stringContaining("Don't start it again") });
      release(ok());
      await expect.poll(async () => (await gens())[0]!.status).toBe("succeeded");
      expect(stored).toEqual([out.generationId]);
      expect(await ledger()).toEqual([{ kind: "reserve", credits: C }]);
      const [e] = await rows(`SELECT revision FROM ${T("video_edits")} WHERE id = $1`, [edit.id]);
      expect(Number(e!.revision)).toBe(edit.revision); // not placed
    });

    it("late finish: the voice ends at 11.99 s, the probe takes 20 s: voiceover_not_placed before 30 s, asset and charge kept", async () => {
      const edit = await newEdit();
      const c = clock();
      const probeSeen: Array<number | undefined> = [];
      const g = gem(async () => (c.advance(11_990), ok()));
      const probe = async (_key: string, timeoutSec?: number) => {
        probeSeen.push(timeoutSec);
        c.advance(20_000);
        return new Promise<ProbeResult>(() => undefined); // still running at the deadline
      };
      const err = await voiceoverAction(ctx, CO, p(edit), USER, deps(g, { now: c.now, sleep: c.sleep, probe })).catch((e) => e);
      expect(err).toMatchObject({ code: "voiceover_not_placed", message: expect.stringContaining("Add asset") });
      expect(c.now() - NOW).toBeLessThan(40_000);
      expect(probeSeen).toEqual([15]); // 27 s deadline minus 11.99 s, floored
      expect((await gens())[0]).toMatchObject({ status: "succeeded", provider: "gemini" });
      expect(await ledger()).toEqual([{ kind: "reserve", credits: C }]);
      expect(stored).toHaveLength(1);
      const [e] = await rows(`SELECT revision FROM ${T("video_edits")} WHERE id = $1`, [edit.id]);
      expect(Number(e!.revision)).toBe(edit.revision);
    });
  });
});

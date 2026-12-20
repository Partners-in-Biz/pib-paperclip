/** Gemini Live worker side (plan PAR-16196 rev 4, T1): locked mint, provider setting, budget counter, Grok fallback. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { liveSessionAction } from "../src/actions.js";
import { settingsFrom } from "../src/config.js";
import { GEMINI_LIVE_FIELD_MASK, GEMINI_LIVE_LOCKED_FIELDS, OPEN_IN_APP_DECLARATION, POST_TO_AGENT_DECLARATION } from "../src/gemini-live.js";
import { LIVE_CONTEXT_MICRO_USD_PER_MIN, LIVE_DAY_CAP_MICRO_USD, LIVE_MONTH_CAP_MICRO_USD, LIVE_SCREEN_MICRO_USD_PER_MIN, LIVE_SLICE_MINUTES, liveSliceMicroUsd } from "../src/live-price.js";
import { reserveLiveSlice } from "../src/spend.js";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const XAI_KEY = "xai-SECRETVALUE0000xai";
const GEMINI_KEY = "AIzaSECRETVALUE1111gemini";
const NOW = "2026-12-03T10:00:00.000Z";
const LOW = 610_000;
/** PAR-16828 caps: USD 2 a day, USD 10 a month. */
const DAY_CAP = 2_000_000;
const MONTH_CAP = 10_000_000;
const MASK = "model,generationConfig,realtimeInputConfig,inputAudioTranscription,outputAudioTranscription,contextWindowCompression,proactivity,tools";
const GEMINI_CFG = {
  xaiApiKey: { type: "secret_ref", secretId: "x" },
  geminiApiKey: { type: "secret_ref", secretId: "g" },
  liveProvider: "gemini",
  geminiVoice: "Puck",
  language: "en",
  keyterms: "PiB",
};

type Op = "get" | "set";
/** A fake host: an instance-scope state map with a hook to throw on chosen calls, and a logger that keeps every call. */
function host(config: Record<string, unknown> = GEMINI_CFG, initial: Record<string, number> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const calls: Array<{ op: Op; key: string; value?: unknown }> = [];
  let failOn: ((op: Op, index: number, key: string) => boolean) | null = null;
  let setIndex = 0;
  const logs: unknown[] = [];
  const log = (...args: unknown[]) => void logs.push(args);
  const state = {
    get: vi.fn(async (s: { stateKey: string; scopeKind: string }) => {
      expect(s.scopeKind).toBe("instance");
      calls.push({ op: "get", key: s.stateKey });
      await Promise.resolve();
      if (failOn?.("get", -1, s.stateKey)) throw new Error("state down");
      return store.get(s.stateKey) ?? null;
    }),
    set: vi.fn(async (s: { stateKey: string; scopeKind: string; namespace: string }, value: unknown) => {
      expect(s).toMatchObject({ scopeKind: "instance", namespace: "live-spend" });
      const index = ++setIndex;
      calls.push({ op: "set", key: s.stateKey, value });
      await Promise.resolve();
      if (failOn?.("set", index, s.stateKey)) throw new Error("state down");
      store.set(s.stateKey, value);
    }),
    delete: vi.fn(),
  };
  const resolve = vi.fn(async (_ref: unknown, opts: { configPath: string }) => (opts.configPath === "geminiApiKey" ? GEMINI_KEY : XAI_KEY));
  const ctx = {
    config: { get: vi.fn(async () => config) },
    secrets: { resolve },
    agents: { list: vi.fn(async () => [{ id: "agent-1", name: "Ren" }]) },
    state,
    logger: { info: vi.fn(log), warn: vi.fn(log), error: vi.fn(log), debug: vi.fn(log) },
  } as unknown as PluginContext;
  return { ctx, store, calls, state, resolve, logs, fail: (fn: typeof failOn) => void (failOn = fn) };
}

const user = (): PluginPerformActionContext => ({ companyId: COMPANY, actor: { type: "user", userId: "user-1", agentId: null, runId: null, companyId: COMPANY } });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Google answers `gemini`, xAI answers a Grok pass; every request is kept. */
function provider(gemini: () => Response | Promise<Response> = () => json({ name: "auth_tokens/eph-gemini" })) {
  return vi.fn(async (url: string, _init?: RequestInit) => (url.includes("generativelanguage") ? gemini() : json({ value: "eph-grok", expires_at: 99 })));
}
const asFetch = (f: ReturnType<typeof provider>) => f as unknown as typeof fetch;
const geminiCalls = (f: ReturnType<typeof provider>) => f.mock.calls.filter(([url]) => url.includes("generativelanguage"));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOW));
});
afterEach(() => vi.useRealTimers());

describe("live-price", () => {
  it("caps are USD 10 a month and USD 2 a day (PAR-17829 T1)", () => {
    expect(LIVE_MONTH_CAP_MICRO_USD).toBe(10_000_000);
    expect(LIVE_DAY_CAP_MICRO_USD).toBe(2_000_000);
  });

  it("pins the slice: 5 minutes, LOW at USD 0.61 (context 0.096/min), MINIMAL 0.595, HIGH 0.655", () => {
    expect(LIVE_SLICE_MINUTES).toBe(5);
    expect(LIVE_CONTEXT_MICRO_USD_PER_MIN).toBe(96_000);
    expect(liveSliceMicroUsd("LOW")).toBe(LOW);
    expect(liveSliceMicroUsd("MINIMAL")).toBe(595_000);
    expect(liveSliceMicroUsd("HIGH")).toBe(655_000);
  });

  it("takes three LOW slices (15 min) in one UTC day and refuses the fourth", async () => {
    const h = host();
    for (let i = 0; i < 3; i++) expect((await reserveLiveSlice(h.ctx, LOW)).ok).toBe(true);
    expect(await reserveLiveSlice(h.ctx, LOW)).toEqual({ ok: false, reason: "budget_day" });
    expect(h.store.get("day:2026-12-03")).toBe(3 * LOW);
  });
});

describe("settings", () => {
  it("defaults to Grok and LOW; only an explicit gemini and a known level are taken", () => {
    expect(settingsFrom({})).toMatchObject({ liveProvider: "grok", liveThinkingLevel: "LOW" });
    expect(settingsFrom({ liveProvider: "gemini", liveThinkingLevel: "high" })).toMatchObject({ liveProvider: "gemini", liveThinkingLevel: "HIGH" });
    expect(settingsFrom({ liveProvider: "openai", liveThinkingLevel: "ULTRA" })).toMatchObject({ liveProvider: "grok", liveThinkingLevel: "LOW" });
  });
});

describe("the Gemini mint", () => {
  it("sends exactly the locked one-use body and answers a token with no key", async () => {
    const h = host();
    const f = provider();
    const out = await liveSessionAction(h.ctx, user(), asFetch(f), { agentId: "agent-1" });
    const [[url, init]] = geminiCalls(f) as Array<[string, RequestInit]>;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/auth_tokens");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe(GEMINI_KEY);
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      uses: 1,
      expireTime: "2026-12-03T10:05:00.000Z",
      newSessionExpireTime: "2026-12-03T10:01:00.000Z",
      fieldMask: MASK,
      bidiGenerateContentSetup: {
        model: "models/gemini-4-live",
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } }, languageCode: "en-US" },
          thinkingConfig: { thinkingLevel: "LOW" },
        },
        realtimeInputConfig: { automaticActivityDetection: { disabled: false }, activityHandling: "START_OF_ACTIVITY_INTERRUPTS" },
        inputAudioTranscription: { customVocabulary: ["PiB", "Ren"] },
        outputAudioTranscription: {},
        contextWindowCompression: { triggerTokens: "8000", slidingWindow: { targetTokens: "5000" } },
        proactivity: { proactiveAudio: true, proactiveVideo: false },
        tools: [{ functionDeclarations: [POST_TO_AGENT_DECLARATION, OPEN_IN_APP_DECLARATION] }],
      },
    });
    expect(body.bidiGenerateContentSetup).not.toHaveProperty("sessionResumption");
    expect(body.bidiGenerateContentSetup).not.toHaveProperty("systemInstruction");
    expect(out).toMatchObject({
      provider: "gemini",
      token: "auth_tokens/eph-gemini",
      expiresAt: Date.parse("2026-12-03T10:05:00Z") / 1000,
      newSessionExpiresAt: Date.parse("2026-12-03T10:01:00Z") / 1000,
      url: "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained",
      voice: "Puck",
      thinkingLevel: "LOW",
    });
    expect(out).not.toHaveProperty("fallbackReason");
    expect(JSON.stringify(out)).not.toContain(GEMINI_KEY);
    expect(JSON.stringify(out)).not.toContain(XAI_KEY);
    expect(f).toHaveBeenCalledTimes(1);
    expect(h.store.get("day:2026-12-03")).toBe(LOW);
    expect(h.store.get("month:2026-12")).toBe(LOW);
  });

  it("locks top-level names only: one mask entry per setup key, and never a dot", () => {
    expect(GEMINI_LIVE_FIELD_MASK).toBe(MASK);
    expect(GEMINI_LIVE_FIELD_MASK).not.toContain(".");
    expect(GEMINI_LIVE_FIELD_MASK).not.toContain("sessionResumption");
    expect([...GEMINI_LIVE_LOCKED_FIELDS]).toEqual(MASK.split(","));
  });

  it("keys the setup and mask to each other, at every thinking level", async () => {
    const h = host({ ...GEMINI_CFG, liveThinkingLevel: "HIGH", language: "" });
    const f = provider();
    await liveSessionAction(h.ctx, user(), asFetch(f));
    const body = JSON.parse(String((geminiCalls(f)[0]![1] as RequestInit).body));
    expect(Object.keys(body.bidiGenerateContentSetup).sort()).toEqual(MASK.split(",").sort());
    expect(body.bidiGenerateContentSetup.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "HIGH" });
    // An undetected language leaves the code out; Gemini detects it.
    expect(body.bidiGenerateContentSetup.generationConfig.speechConfig).not.toHaveProperty("languageCode");
    expect(h.store.get("day:2026-12-03")).toBe(655_000);
  });
});

describe("screen share (T5)", () => {
  it("is off unless the setting is exactly true", () => {
    expect(settingsFrom({}).liveScreenShareEnabled).toBe(false);
    expect(settingsFrom({ liveScreenShareEnabled: "true" }).liveScreenShareEnabled).toBe(false);
    expect(settingsFrom({ liveScreenShareEnabled: true }).liveScreenShareEnabled).toBe(true);
  });

  it("prices the screen add-on at USD 0.004 a minute: LOW 0.61 becomes 0.63", () => {
    expect(LIVE_SCREEN_MICRO_USD_PER_MIN).toBe(4_000);
    expect(liveSliceMicroUsd("LOW", false)).toBe(LOW);
    expect(liveSliceMicroUsd("LOW", true)).toBe(630_000);
    expect(liveSliceMicroUsd("HIGH", true)).toBe(675_000);
  });

  it("on: proactiveVideo in the locked proactivity entry, same top-level mask, add-on reserved, toggle offered", async () => {
    const h = host({ ...GEMINI_CFG, liveScreenShareEnabled: true });
    const f = provider();
    const out = await liveSessionAction(h.ctx, user(), asFetch(f), { agentId: "agent-1" });
    const body = JSON.parse(String((geminiCalls(f)[0]![1] as RequestInit).body));
    expect(body.bidiGenerateContentSetup.proactivity).toEqual({ proactiveAudio: true, proactiveVideo: true });
    expect(body.fieldMask).toBe(MASK);
    expect(body.fieldMask).not.toContain(".");
    expect(body.bidiGenerateContentSetup.contextWindowCompression).toEqual({ triggerTokens: "8000", slidingWindow: { targetTokens: "5000" } });
    expect(h.store.get("day:2026-12-03")).toBe(630_000);
    expect(h.store.get("month:2026-12")).toBe(630_000);
    expect(out).toMatchObject({ provider: "gemini", screenShare: true });
  });

  it("off: no proactive video, no add-on, no toggle", async () => {
    const h = host();
    const out = await liveSessionAction(h.ctx, user(), asFetch(provider()), { agentId: "agent-1" });
    expect(h.store.get("day:2026-12-03")).toBe(LOW);
    expect(out).toMatchObject({ provider: "gemini", screenShare: false });
  });

  it("a Grok fallback never offers the toggle", async () => {
    const h = host({ ...GEMINI_CFG, liveScreenShareEnabled: true }, { "day:2026-12-03": DAY_CAP - 100_000 });
    const out = await liveSessionAction(h.ctx, user(), asFetch(provider()), { agentId: "agent-1" });
    expect(out).toMatchObject({ provider: "grok", fallbackReason: "budget_day" });
    expect(out).not.toHaveProperty("screenShare");
  });
});

describe("order and the kill switch", () => {
  it("liveEnabled false with gemini: refused before any state call or fetch", async () => {
    const h = host({ ...GEMINI_CFG, liveEnabled: false });
    const f = provider();
    await expect(liveSessionAction(h.ctx, user(), asFetch(f))).rejects.toThrow(/switched off/);
    expect(h.state.get).not.toHaveBeenCalled();
    expect(h.state.set).not.toHaveBeenCalled();
    expect(f).not.toHaveBeenCalled();
  });

  it("an agent caller is refused before config, secrets, state or fetch", async () => {
    const h = host();
    const f = provider();
    const agent: PluginPerformActionContext = { companyId: COMPANY, actor: { type: "agent", userId: null, agentId: "agent-1", runId: "r", companyId: COMPANY } };
    await expect(liveSessionAction(h.ctx, agent, asFetch(f))).rejects.toThrow(/signed-in people/);
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.state.get).not.toHaveBeenCalled();
    expect(f).not.toHaveBeenCalled();
  });

  it("no xAI key throws as before, even with gemini chosen", async () => {
    const h = host({ ...GEMINI_CFG, xaiApiKey: undefined });
    await expect(liveSessionAction(h.ctx, user(), asFetch(provider()))).rejects.toThrow(/Save the xAI key/);
    expect(h.state.get).not.toHaveBeenCalled();
  });

  it("grok (the default) never touches the counter", async () => {
    const h = host({ ...GEMINI_CFG, liveProvider: undefined });
    const out = await liveSessionAction(h.ctx, user(), asFetch(provider()));
    expect(out).toMatchObject({ provider: "grok", token: "eph-grok" });
    expect(out).not.toHaveProperty("fallbackReason");
    expect(h.state.get).not.toHaveBeenCalled();
  });

  it("provider: grok (the panel's restart on Grok) skips the counter and the Gemini mint", async () => {
    const h = host();
    const f = provider();
    const out = await liveSessionAction(h.ctx, user(), asFetch(f), { agentId: "agent-1", provider: "grok" });
    expect(out).toMatchObject({ provider: "grok", token: "eph-grok" });
    expect(out).not.toHaveProperty("fallbackReason");
    // Only the agent's voice profile is read; the Live spend counter is never touched.
    expect(h.state.get.mock.calls.every(([scope]) => scope.scopeKind !== "instance")).toBe(true);
    expect(h.state.set).not.toHaveBeenCalled();
    expect(geminiCalls(f)).toHaveLength(0);
  });
});

describe("fallback to Grok", () => {
  it("no Gemini key: Grok with no_key, no state call, no Gemini fetch", async () => {
    const h = host({ ...GEMINI_CFG, geminiApiKey: undefined });
    const f = provider();
    const out = await liveSessionAction(h.ctx, user(), asFetch(f));
    expect(out).toMatchObject({ provider: "grok", token: "eph-grok", fallbackReason: "no_key" });
    expect(h.state.get).not.toHaveBeenCalled();
    expect(geminiCalls(f)).toHaveLength(0);
  });

  it("day cap: refused with budget_day, nothing written", async () => {
    const h = host(GEMINI_CFG, { "day:2026-12-03": DAY_CAP - LOW + 1, "month:2026-12": DAY_CAP - LOW + 1 });
    const f = provider();
    expect(await liveSessionAction(h.ctx, user(), asFetch(f))).toMatchObject({ provider: "grok", fallbackReason: "budget_day" });
    expect(h.state.set).not.toHaveBeenCalled();
    expect(geminiCalls(f)).toHaveLength(0);
  });

  it("month cap: refused with budget_month even on a fresh day", async () => {
    const h = host(GEMINI_CFG, { "month:2026-12": MONTH_CAP - LOW + 1 });
    const f = provider();
    expect(await liveSessionAction(h.ctx, user(), asFetch(f))).toMatchObject({ provider: "grok", fallbackReason: "budget_month" });
    expect(h.state.set).not.toHaveBeenCalled();
    expect(geminiCalls(f)).toHaveLength(0);
  });

  it("an exact fit is allowed: a day at the cap minus one LOW slice takes one more", async () => {
    const h = host(GEMINI_CFG, { "day:2026-12-03": DAY_CAP - LOW, "month:2026-12": DAY_CAP - LOW });
    expect(await liveSessionAction(h.ctx, user(), asFetch(provider()))).toMatchObject({ provider: "gemini" });
    expect(h.store.get("day:2026-12-03")).toBe(DAY_CAP);
  });

  it("an unreadable counter value fails closed with state_error", async () => {
    const h = host(GEMINI_CFG, { "month:2026-12": "lots" as unknown as number });
    const f = provider();
    expect(await liveSessionAction(h.ctx, user(), asFetch(f))).toMatchObject({ provider: "grok", fallbackReason: "state_error" });
    expect(geminiCalls(f)).toHaveLength(0);
  });
});

describe("UTC rollover", () => {
  it("a new UTC day has a fresh day count; the month keeps adding up", async () => {
    vi.setSystemTime(new Date("2026-12-03T23:59:00Z"));
    const h = host(GEMINI_CFG, { "day:2026-12-03": DAY_CAP - 2 * LOW, "month:2026-12": DAY_CAP - 2 * LOW });
    await liveSessionAction(h.ctx, user(), asFetch(provider()));
    await liveSessionAction(h.ctx, user(), asFetch(provider()));
    expect(await liveSessionAction(h.ctx, user(), asFetch(provider()))).toMatchObject({ fallbackReason: "budget_day" });
    vi.setSystemTime(new Date("2026-12-04T00:00:01Z"));
    expect(await liveSessionAction(h.ctx, user(), asFetch(provider()))).toMatchObject({ provider: "gemini" });
    expect(h.store.get("day:2026-12-03")).toBe(DAY_CAP);
    expect(h.store.get("day:2026-12-04")).toBe(LOW);
    expect(h.store.get("month:2026-12")).toBe(DAY_CAP + LOW);
  });

  it("a new UTC month has a fresh month count", async () => {
    vi.setSystemTime(new Date("2026-12-31T23:59:59Z"));
    const h = host(GEMINI_CFG, { "month:2026-12": MONTH_CAP - 100_000 });
    expect(await liveSessionAction(h.ctx, user(), asFetch(provider()))).toMatchObject({ fallbackReason: "budget_month" });
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    expect(await liveSessionAction(h.ctx, user(), asFetch(provider()))).toMatchObject({ provider: "gemini" });
    expect(h.store.get("month:2027-01")).toBe(LOW);
    expect(h.store.get("day:2027-01-01")).toBe(LOW);
  });
});

describe("release on a failed mint", () => {
  it("non-2xx: mint_failed, Grok info, and the slice is given back day then month", async () => {
    const h = host(GEMINI_CFG, { "day:2026-12-03": 100, "month:2026-12": 200 });
    const out = await liveSessionAction(h.ctx, user(), asFetch(provider(() => json({ error: { message: "bad" } }, 500))));
    expect(out).toMatchObject({ provider: "grok", fallbackReason: "mint_failed" });
    expect(h.store.get("day:2026-12-03")).toBe(100);
    expect(h.store.get("month:2026-12")).toBe(200);
    expect(h.calls.filter((c) => c.op === "set").map((c) => c.key)).toEqual(["month:2026-12", "day:2026-12-03", "day:2026-12-03", "month:2026-12"]);
  });

  it("a throwing fetch is released too", async () => {
    const h = host();
    const out = await liveSessionAction(h.ctx, user(), asFetch(provider(() => { throw new TypeError("network down"); })));
    expect(out).toMatchObject({ provider: "grok", fallbackReason: "mint_failed" });
    expect(h.store.get("day:2026-12-03")).toBe(0);
    expect(h.store.get("month:2026-12")).toBe(0);
  });

  it("a 2xx without a token is not released: a token may exist, so it stays counted", async () => {
    const h = host();
    const out = await liveSessionAction(h.ctx, user(), asFetch(provider(() => json({}))));
    expect(out).toMatchObject({ provider: "grok", fallbackReason: "mint_failed" });
    expect(h.store.get("day:2026-12-03")).toBe(LOW);
  });
});

describe("concurrency", () => {
  it("two reservations at once are serialised: one fits, the other is refused", async () => {
    const h = host(GEMINI_CFG, { "day:2026-12-03": DAY_CAP - LOW - 100_000, "month:2026-12": DAY_CAP - LOW - 100_000 });
    const [a, b] = await Promise.all([
      liveSessionAction(h.ctx, user(), asFetch(provider())),
      liveSessionAction(h.ctx, user(), asFetch(provider())),
    ]);
    expect([a.provider, b.provider].sort()).toEqual(["gemini", "grok"]);
    expect(h.store.get("day:2026-12-03")).toBe(DAY_CAP - 100_000);
    expect(h.store.get("month:2026-12")).toBe(DAY_CAP - 100_000);
  });

  it("two that both fit both count in full", async () => {
    const h = host();
    await Promise.all([liveSessionAction(h.ctx, user(), asFetch(provider())), liveSessionAction(h.ctx, user(), asFetch(provider()))]);
    expect(h.store.get("day:2026-12-03")).toBe(2 * LOW);
    expect(h.store.get("month:2026-12")).toBe(2 * LOW);
  });
});

describe("state failures never under-count", () => {
  const WRITES = [
    { n: 1, what: "reserve month", mint: "ok", reason: "state_error", geminiFetch: 0 },
    { n: 2, what: "reserve day", mint: "ok", reason: "state_error", geminiFetch: 0 },
    { n: 3, what: "release day", mint: "fail", reason: "mint_failed", geminiFetch: 1 },
    { n: 4, what: "release month", mint: "fail", reason: "mint_failed", geminiFetch: 1 },
  ] as const;
  for (const w of WRITES) {
    it(`state.set throwing at write ${w.n} (${w.what}): Gemini refused, counters at or above the true reservations`, async () => {
      const h = host();
      h.fail((op, index) => op === "set" && index === w.n);
      const f = provider(w.mint === "ok" ? undefined : () => json({}, 503));
      const out = await liveSessionAction(h.ctx, user(), asFetch(f));
      expect(out).toMatchObject({ provider: "grok", fallbackReason: w.reason });
      expect(geminiCalls(f)).toHaveLength(w.geminiFetch);
      // No token reached the browser, so the true reservation is 0; a counter may hold more, never less.
      const day = (h.store.get("day:2026-12-03") as number | undefined) ?? 0;
      const month = (h.store.get("month:2026-12") as number | undefined) ?? 0;
      expect(day).toBeGreaterThanOrEqual(0);
      expect(month).toBeGreaterThanOrEqual(day);
      // A failed write stops at once: nothing after it is written.
      expect(h.calls.filter((c) => c.op === "set")).toHaveLength(w.n);
    });
  }

  it("state.get throwing: state_error, nothing written, no Gemini fetch", async () => {
    const h = host();
    h.fail((op) => op === "get");
    const f = provider();
    expect(await liveSessionAction(h.ctx, user(), asFetch(f))).toMatchObject({ provider: "grok", fallbackReason: "state_error" });
    expect(h.state.set).not.toHaveBeenCalled();
    expect(geminiCalls(f)).toHaveLength(0);
  });

  it("a later call after a failed write still sees the over-count", async () => {
    const h = host(GEMINI_CFG, { "day:2026-12-03": 0, "month:2026-12": MONTH_CAP - LOW - 100_000 });
    h.fail((op, index) => op === "set" && index === 2);
    await liveSessionAction(h.ctx, user(), asFetch(provider()));
    h.fail(null);
    expect(h.store.get("month:2026-12")).toBe(MONTH_CAP - 100_000);
    expect(await liveSessionAction(h.ctx, user(), asFetch(provider()))).toMatchObject({ fallbackReason: "budget_month" });
  });
});

describe("no key anywhere", () => {
  it("no response, error or logger call carries either key, even when Google echoes the key", async () => {
    const seen: string[] = [];
    const cases: Array<[Record<string, unknown>, ReturnType<typeof provider>]> = [
      [GEMINI_CFG, provider()],
      [GEMINI_CFG, provider(() => json({ error: { message: `bad key ${GEMINI_KEY}` } }, 400))],
      [GEMINI_CFG, provider(() => { throw new Error(`socket ${GEMINI_KEY}`); })],
      [{ ...GEMINI_CFG, geminiApiKey: undefined }, provider()],
    ];
    for (const [cfg, f] of cases) {
      const h = host(cfg);
      try {
        seen.push(JSON.stringify(await liveSessionAction(h.ctx, user(), asFetch(f))));
      } catch (err) {
        seen.push(String(err), (err as Error).stack ?? "");
      }
      seen.push(JSON.stringify(h.logs));
    }
    // Both engines down: the xAI error path too.
    const h = host();
    const down = vi.fn(async () => json({ error: `no ${XAI_KEY}` }, 500)) as unknown as typeof fetch;
    await liveSessionAction(h.ctx, user(), down).catch((err: Error) => seen.push(String(err), err.message));
    seen.push(JSON.stringify(h.logs));
    const all = seen.join("\n");
    expect(all).toContain("mint_failed");
    expect(all).not.toContain(GEMINI_KEY);
    expect(all).not.toContain(XAI_KEY);
  });
});

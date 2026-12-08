/** PAR-16196 T4: per-agent Live voice and thinking level, and the cached Google voice list. Real SDK harness. */
import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { LIVE_VOICES_TTL_MS, listLiveVoicesAction, liveSessionAction, parseLiveVoices } from "../src/actions.js";

const COMPANY = "a4f00000-0000-4000-8000-000000000001";
const AGENT = "a4f00000-0000-4000-8000-0000000000a1";
const OWNER = "a4f00000-0000-4000-8000-000000000010";
const GEMINI_KEY = "AIzaSECRETVALUE9999gemini";
const REF = (id: string) => ({ type: "secret_ref", secretId: id });
const CONFIG = { xaiApiKey: REF("x"), geminiApiKey: REF("g"), liveProvider: "gemini", geminiVoice: "Puck", liveThinkingLevel: "MEDIUM" };
const profileScope = { scopeKind: "agent" as const, scopeId: AGENT, stateKey: "voice-profile" };
const cacheScope = { scopeKind: "company" as const, scopeId: COMPANY, namespace: "live-voices", stateKey: "prebuilt" };
const caller = (): PluginPerformActionContext => ({ companyId: COMPANY, actor: { type: "user", userId: OWNER, agentId: null, runId: null, companyId: COMPANY } });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function setup(config: Record<string, unknown> = CONFIG) {
  const harness = createTestHarness({ manifest, config });
  const at = new Date().toISOString();
  harness.seed({
    accessMembers: [{ id: "m-1", companyId: COMPANY, principalType: "user" as const, principalId: OWNER, status: "active" as const, membershipRole: "owner", grants: [], createdAt: at, updatedAt: at }],
    agents: [{ id: AGENT, companyId: COMPANY, name: "Ren" }] as never,
  });
  harness.ctx.secrets.resolve = vi.fn(async (_ref: unknown, opts?: { configPath?: string }) => (opts?.configPath === "geminiApiKey" ? GEMINI_KEY : "xai-key-VALUE")) as never;
  await plugin.definition.setup(harness.ctx);
  return harness;
}
type H = Awaited<ReturnType<typeof setup>>;
const act = <T = Record<string, unknown>>(h: H, key: string, params: Record<string, unknown> = {}) =>
  h.performAction<T>(key, params, { companyId: COMPANY, actor: { type: "user", userId: OWNER } });

const GOOGLE_LIST = {
  voices: [
    { name: "voices/Zephyr", type: "PREBUILT" },
    { name: "voices/Kore", type: "PREBUILT" },
    { name: "voices/my-clone", type: "CUSTOM" },
    { voiceName: "Puck", voiceType: "prebuilt", custom: true },
    { name: "voices/Kore", type: "PREBUILT" },
    { name: "bad voice!", type: "PREBUILT" },
  ],
};

describe("agent Live profile", () => {
  it("saves liveVoice and thinkingLevel, normalises the level, clears on empty, and keeps other fields", async () => {
    const h = await setup();
    await act(h, "set-agent-voice-profile", { agentId: AGENT, geminiVoice: "Puck", liveVoice: "Zephyr", thinkingLevel: "high" });
    expect(h.getState(profileScope)).toEqual({ geminiVoice: "Puck", liveVoice: "Zephyr", thinkingLevel: "HIGH" });
    await act(h, "set-agent-voice-profile", { agentId: AGENT, thinkingLevel: null });
    expect(h.getState(profileScope)).toEqual({ geminiVoice: "Puck", liveVoice: "Zephyr" });
    await act(h, "set-agent-voice-profile", { agentId: AGENT, liveVoice: "" });
    expect(h.getState(profileScope)).toEqual({ geminiVoice: "Puck" });
    expect(await h.getData("agent-voice", { companyId: COMPANY, agentId: AGENT })).toMatchObject({
      company: { thinkingLevel: "MEDIUM" },
      thinkingLevels: ["MINIMAL", "LOW", "MEDIUM", "HIGH"],
    });
  });

  it("rejects any other thinking level and a malformed voice id, writing nothing", async () => {
    const h = await setup();
    for (const bad of ["ULTRA", "none", "L OW", 3, {}]) {
      await expect(act(h, "set-agent-voice-profile", { agentId: AGENT, thinkingLevel: bad })).rejects.toThrow(/thinking level/);
    }
    for (const bad of ["../x", "a b", "x".repeat(65), 7]) {
      await expect(act(h, "set-agent-voice-profile", { agentId: AGENT, liveVoice: bad })).rejects.toThrow(/Live voice/);
    }
    expect(h.getState(profileScope)).toBeUndefined();
  });

  it("the mint uses the agent's liveVoice and thinkingLevel, and falls back to the company ones", async () => {
    const h = await setup();
    const f = vi.fn(async (url: string) => (url.includes("generativelanguage") ? json({ name: "auth_tokens/eph" }) : json({ value: "g", expires_at: 9 })));
    const setupOf = (call: unknown[]) => JSON.parse(String((call[1] as RequestInit).body)).bidiGenerateContentSetup.generationConfig;

    await liveSessionAction(h.ctx, caller(), f as unknown as typeof fetch, { agentId: AGENT });
    expect(setupOf(f.mock.calls[0]!)).toMatchObject({ speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Puck" } } }, thinkingConfig: { thinkingLevel: "MEDIUM" } });

    await act(h, "set-agent-voice-profile", { agentId: AGENT, liveVoice: "Zephyr", thinkingLevel: "MINIMAL", geminiStyle: "warm, brisk and reassuring" });
    const out = await liveSessionAction(h.ctx, caller(), f as unknown as typeof fetch, { agentId: AGENT });
    expect(setupOf(f.mock.calls[1]!)).toMatchObject({ speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Zephyr" } } }, thinkingConfig: { thinkingLevel: "MINIMAL" } });
    expect(out).toMatchObject({ provider: "gemini", voiceStyle: "warm, brisk and reassuring" });
  });

  it("an invalid stored level or voice is ignored on read", async () => {
    const h = await setup();
    await h.ctx.state.set(profileScope, { liveVoice: "../x", thinkingLevel: "ULTRA", geminiVoice: "Puck" });
    expect(await h.getData("agent-voice", { companyId: COMPANY, agentId: AGENT })).toMatchObject({ profile: { geminiVoice: "Puck" } });
  });
});

describe("list-live-voices", () => {
  it("parses prebuilt voices only, de-duplicated and sorted", () => {
    expect(parseLiveVoices(GOOGLE_LIST)).toEqual(["Kore", "Zephyr"]);
    expect(parseLiveVoices(null)).toEqual([]);
    expect(parseLiveVoices({ voices: ["Puck", "Aoede", 5] })).toEqual(["Aoede", "Puck"]);
  });

  it("calls GET /v1beta/voices?type=prebuilt, drops custom voices, caches 24 h, and never echoes the key", async () => {
    const h = await setup();
    const f = vi.fn(async () => json(GOOGLE_LIST));
    const t0 = 1_800_000_000_000;
    const first = await listLiveVoicesAction(h.ctx, caller(), f as unknown as typeof fetch, t0);
    expect(first).toEqual({ voices: ["Kore", "Zephyr"], source: "google" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/voices?type=prebuilt");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe(GEMINI_KEY);

    // Inside 24 h: cache, no second call.
    expect(await listLiveVoicesAction(h.ctx, caller(), f as unknown as typeof fetch, t0 + LIVE_VOICES_TTL_MS - 1)).toEqual({ voices: ["Kore", "Zephyr"], source: "cache" });
    expect(f).toHaveBeenCalledTimes(1);
    // After 24 h: fetched again.
    await listLiveVoicesAction(h.ctx, caller(), f as unknown as typeof fetch, t0 + LIVE_VOICES_TTL_MS);
    expect(f).toHaveBeenCalledTimes(2);

    expect(JSON.stringify(first)).not.toContain(GEMINI_KEY);
    expect(JSON.stringify(h.getState(cacheScope))).not.toContain(GEMINI_KEY);
  });

  it("through the worker action: a failing Google answers the stale cache, then the built-in list; no key in output, errors or logs", async () => {
    const h = await setup();
    const warn = vi.spyOn(h.ctx.logger, "warn");
    const bad = vi.fn(async () => json({ error: { message: `bad key ${GEMINI_KEY}` } }, 403));
    // No cache yet: the built-in list.
    const out = await listLiveVoicesAction(h.ctx, caller(), bad as unknown as typeof fetch, 1);
    expect(out.source).toBe("builtin");
    expect(out.voices.length).toBeGreaterThan(0);
    // A stale cache wins over the built-in list.
    await h.ctx.state.set(cacheScope, { fetchedAt: 0, voices: ["Kore"] });
    expect(await listLiveVoicesAction(h.ctx, caller(), bad as unknown as typeof fetch, LIVE_VOICES_TTL_MS + 5)).toEqual({ voices: ["Kore"], source: "cache" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(GEMINI_KEY);
    expect(JSON.stringify(out)).not.toContain(GEMINI_KEY);
    // The worker action itself is registered behind the access guard.
    expect(await act(h, "list-live-voices").catch((e: Error) => e.message)).not.toContain(GEMINI_KEY);
  });

  it("without a Gemini key it says so; an agent key cannot call it", async () => {
    const h = await setup({ xaiApiKey: REF("x") });
    h.ctx.secrets.resolve = vi.fn(async () => "") as never;
    await expect(listLiveVoicesAction(h.ctx, caller(), vi.fn() as unknown as typeof fetch)).rejects.toThrow(/Gemini key/);
    const agent = { companyId: COMPANY, actor: { type: "agent", userId: null, agentId: AGENT, runId: null, companyId: COMPANY } } as unknown as PluginPerformActionContext;
    await expect(listLiveVoicesAction(h.ctx, agent, vi.fn() as unknown as typeof fetch)).rejects.toThrow(/signed-in people/);
  });
});

// PAR-16199 T2b: setting, secret, manifest, budget arithmetic, output parsing and the finance mapping (no DB).
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { geminiCallBudget, parseGeminiOutput, TELEPHONY_GEMINI_CAPS } from "../src/gemini-transcribe.js";
import { transcribeEvent, type RecordingFinanceRow } from "../src/finance-emit.js";
import manifest, { instanceConfigSchema } from "../src/manifest.js";
import { readSettings, readTranscriptionProvider, saveSettings } from "../src/settings.js";
import { TELEPHONY_SECRET_NAMES } from "../src/secret-names.js";
import { toFormState, toSavePayload } from "../src/ui/settings-form.js";
import { PLUGIN_VERSION } from "../src/namespace.js";

const CO = "11111111-1111-4111-8111-111111111111";

function ctxWith(saved: unknown, opts: { throws?: boolean; config?: Record<string, unknown> } = {}) {
  let value = saved;
  return {
    config: { get: async () => opts.config ?? {} },
    state: {
      get: vi.fn(async () => {
        if (opts.throws) throw new Error("state down");
        return value;
      }),
      set: vi.fn(async (_k: unknown, v: unknown) => void (value = v)),
    },
  } as unknown as PluginContext;
}

describe("transcriptionProvider setting", () => {
  it("defaults to deepgram, saves gemini, rejects anything else", async () => {
    const ctx = ctxWith(null);
    expect((await readSettings(ctx, CO)).transcriptionProvider).toBe("deepgram");
    expect(await readTranscriptionProvider(ctx, CO)).toBe("deepgram");
    expect(await saveSettings(ctx, CO, { transcriptionProvider: "gemini" })).toMatchObject({ ok: true, settings: { transcriptionProvider: "gemini" } });
    expect(await readTranscriptionProvider(ctx, CO)).toBe("gemini");
    expect(await saveSettings(ctx, CO, { transcriptionProvider: "whisper" })).toMatchObject({ ok: false, errors: { transcriptionProvider: expect.any(String) } });
    expect(await readTranscriptionProvider(ctx, CO)).toBe("gemini");
  });

  it("the pipeline read throws when the settings cannot be read (readSettings would silently say deepgram)", async () => {
    const ctx = ctxWith(null, { throws: true });
    await expect(readTranscriptionProvider(ctx, CO)).rejects.toThrow("state down");
    expect((await readSettings(ctx, CO)).transcriptionProvider).toBe("deepgram");
  });

  it("the settings form round-trips the provider", () => {
    const form = toFormState({ transcriptionProvider: "gemini", allowedHours: { start: "08:00", end: "18:00" }, callerIds: [], voiceAllowedUserIds: [], smsHolidays: [], numbers: [] } as never);
    expect(form.transcriptionProvider).toBe("gemini");
    expect(toSavePayload({ ...form, transcriptionProvider: "deepgram" }).transcriptionProvider).toBe("deepgram");
  });
});

describe("secret, job and caps", () => {
  it("declares GEMINI_API_KEY next to DEEPGRAM_API_KEY and the 10-minute gemini-sweep job", () => {
    expect(TELEPHONY_SECRET_NAMES).toContain("GEMINI_API_KEY");
    const secrets = (instanceConfigSchema as { properties: { secrets: { properties: Record<string, unknown> } } }).properties.secrets.properties;
    expect(Object.keys(secrets)).toContain("GEMINI_API_KEY");
    expect(manifest.jobs?.find((j) => j.jobKey === "gemini-sweep")?.schedule).toBe("*/10 * * * *");
    expect(manifest.version).toBe(PLUGIN_VERSION);
  });

  it("caps: USD 3 a month, USD 0.50 a day, 60% per company", () => {
    expect(TELEPHONY_GEMINI_CAPS).toEqual({ monthCapMicroUsd: 3_000_000, dayCapMicroUsd: 500_000, companyShare: 0.6 });
  });

  it("budget follows the plan arithmetic: 30 min reserves about USD 0.28, 5 min about USD 0.08", () => {
    expect(geminiCallBudget(30)).toEqual({ maxOutputTokens: 25_000, reserveMicroUsd: 88_500 + 187_500 });
    expect(geminiCallBudget(5)).toEqual({ maxOutputTokens: 7_500, reserveMicroUsd: 21_000 + 56_250 });
    expect(geminiCallBudget(0.2).maxOutputTokens).toBe(4_700); // at least one minute
    // One worst-case 30-min call fits the company share and the day cap.
    expect(geminiCallBudget(30).reserveMicroUsd).toBeLessThanOrEqual(TELEPHONY_GEMINI_CAPS.dayCapMicroUsd * TELEPHONY_GEMINI_CAPS.companyShare);
  });
});

describe("parseGeminiOutput", () => {
  it("derives channel from speaker, drops bad segments, keeps the summary separate", () => {
    const out = parseGeminiOutput(JSON.stringify({
      segments: [{ speaker: "contact", start: 1, end: 2, text: " Hallo " }, { speaker: "robot", start: 0, end: 1, text: "x" }, { speaker: "agent", start: -1, end: 1, text: "y" }],
      summary: "S", next_actions: [], sentiment: "neutral",
    }));
    expect(out?.segments).toEqual([{ channel: 1, speaker: "contact", start: 1, end: 2, text: "Hallo", labelledBy: "model" }]);
    expect(out?.summary).toEqual({ summary: "S", nextActions: [], sentiment: "neutral" });
  });
  it("is null for text that is not JSON or has no segment list; summary null when only it is bad", () => {
    expect(parseGeminiOutput("not json")).toBeNull();
    expect(parseGeminiOutput(JSON.stringify({ summary: "S" }))).toBeNull();
    expect(parseGeminiOutput(JSON.stringify({ segments: [], summary: "", next_actions: [], sentiment: "neutral" }))?.summary).toBeNull();
  });
});

describe("finance mapping", () => {
  const row: RecordingFinanceRow = { id: "i", company_id: CO, recording_sid: "RE1", call_sid: "CA1", user_id: "u1", duration_s: 300, created_at: "2026-12-08T10:00:00Z" };
  const rates = { callCentsPerMinute: 2, transcribeCentsPerMinute: 1, summaryCentsPerMinute: 0.2 };
  it("Deepgram rows are unchanged", () => {
    expect(transcribeEvent(row, rates)).toMatchObject({ biller: "deepgram", amountCents: 5, estimated: true });
    expect(transcribeEvent({ ...row, provider: "deepgram", cost_micro_usd: null }, rates)).toMatchObject({ biller: "deepgram" });
  });
  it("Gemini rows use biller google and the settled cost; an unsettled cost stays an estimate", () => {
    expect(transcribeEvent({ ...row, provider: "gemini", cost_micro_usd: "51000", cost_settled: "true" }, rates)).toMatchObject({ biller: "google", amountCents: 5.1, estimated: false, metadataJson: { provider: "gemini", costMicroUsd: 51_000 } });
    expect(transcribeEvent({ ...row, provider: "gemini", cost_micro_usd: "77250", cost_settled: "false" }, rates)).toMatchObject({ biller: "google", amountCents: 7.725, estimated: true });
  });
});

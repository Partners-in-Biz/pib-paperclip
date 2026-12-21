import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { memorySpendState } from "@partnersinbiz/pib-plugin-kit/decisions-testing";
import { qaStudioAsset } from "../src/qa.js";
import { STUDIO_TOOLS } from "../src/tools.js";
import type { PrivateBucket } from "../src/storage.js";

const BUCKET: PrivateBucket = { accountId: "acc", bucket: "pib-private", accessKeyId: "ak", secretAccessKey: "sk" };

function fakeStudioCtx(asset: Record<string, unknown>, prompt: string | null = null): PluginContext {
  return {
    db: {
      namespace: "plugin_studio_test",
      query: vi.fn(async (sql: string) => {
        if (sql.includes("asset_versions")) return [asset];
        if (sql.includes("generations")) return prompt ? [{ prompt }] : [];
        return [];
      }),
    },
    projects: { get: vi.fn(async () => null) },
    state: memorySpendState().state,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as PluginContext;
}

describe("studio-qa-asset", () => {
  it("loads a video asset from R2, pairs it with its generation prompt, and pinpoints defects via Gemini Decisions", async () => {
    const ctx = fakeStudioCtx(
      {
        id: "asset-1",
        company_id: "co-1",
        client_kind: null,
        client_ref: null,
        client_name: null,
        project_id: null,
        name: "coffee-reel.mp4",
        kind: "video",
        alt_text: null,
        status: "draft",
        source: "generated",
        generation_id: "gen-1",
        current_version: 1,
        created_at: "2026-12-07T08:00:00Z",
        r2_key: "studio/co-1/own/asset-1/v1.mp4",
        mime: "video/mp4",
        bytes: 120_000,
      },
      "Slow-motion espresso pour with crisp text 'Morning Fuel'",
    );

    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(
        JSON.stringify({
          answers: {
            visual_artifacts: { type: "noul", noul: 0.06, confidence: 0.94 },
            garbled_text: { type: "noul", noul: 0.91, confidence: 0.91 },
            flicker_or_glitch: { type: "noul", noul: 0.04, confidence: 0.96 },
            lip_sync_off: { type: "noul", noul: 0.02, confidence: 0.98 },
            audio_defect: { type: "noul", noul: 0.03, confidence: 0.97 },
            watermark_or_border: { type: "noul", noul: 0.02, confidence: 0.98 },
            matches_brief: { type: "noul", noul: 0.89, confidence: 0.89 },
            client_ready: { type: "score", score: 1.05, probabilities: { "1": 0.95, "2": 0.05 }, confidence: 0.95 },
          },
          usage: { total_input_tokens: 3100 },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const result = await qaStudioAsset(
      ctx,
      "co-1",
      { assetId: "asset-1", brief: "Check spelling of Morning Fuel" },
      null,
      {
        fetchImpl,
        getBytes: async () => new Uint8Array([1, 2, 3, 4]),
        config: { geminiKey: async () => "studio-gemini-key", bucket: async () => BUCKET },
      },
    );

    expect(result.preset).toBe("video-qa");
    expect(result.briefUsed).toBe(true);
    expect(result.qa.verdict).toBe("fail");
    expect(result.qa.failedChecks.map((f) => f.key)).toEqual(["garbled_text"]);
    expect(result.inputTokens).toBe(3100);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(calls[0]!.headers["x-goog-api-key"]).toBe("studio-gemini-key");
    expect(calls[0]!.body.model).toBe("gemini-decision-1");
    expect(calls[0]!.body.input).toEqual([
      {
        type: "text",
        text: "Original generation prompt:\nSlow-motion espresso pour with crisp text 'Morning Fuel'\n\nQA brief / requirements:\nCheck spelling of Morning Fuel",
      },
      {
        type: "video",
        mime_type: "video/mp4",
        data: Buffer.from([1, 2, 3, 4]).toString("base64"),
        resolution: "medium",
      },
    ]);
  });

  it("refuses oversized assets over 60 MB", async () => {
    const ctx = fakeStudioCtx({
      id: "asset-big",
      company_id: "co-1",
      client_kind: null,
      client_ref: null,
      client_name: null,
      project_id: null,
      name: "huge.mp4",
      kind: "video",
      alt_text: null,
      status: "draft",
      source: "generated",
      generation_id: null,
      current_version: 1,
      created_at: "2026-12-07T08:00:00Z",
      r2_key: "studio/co-1/own/asset-big/v1.mp4",
      mime: "video/mp4",
      bytes: 75 * 1024 * 1024,
    });

    await expect(
      qaStudioAsset(ctx, "co-1", { assetId: "asset-big" }, null, {
        config: { geminiKey: async () => "k", bucket: async () => BUCKET },
      }),
    ).rejects.toThrow(/60 MB/);
  });
});

describe("studio-qa-asset tool budget (PAR-21816)", () => {
  it("declares a budget above the 10 s gateway default so a slow Gemini call is not cut off", () => {
    const tool = STUDIO_TOOLS.find((t) => t.name === "studio-qa-asset");
    expect(tool?.timeoutMs).toBeGreaterThan(10_000);
  });
});

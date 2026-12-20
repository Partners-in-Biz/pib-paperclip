import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, ToolRunContext } from "@paperclipai/plugin-sdk";
import { memorySpendState } from "@partnersinbiz/pib-plugin-kit/decisions-testing";
import { runDecideTool } from "../src/decision-tool.js";
import type { Env } from "../src/env.js";
import { clearMemoryJevCache } from "../src/memory/jev.js";

function makeEnv(config: Record<string, unknown>, fetchImpl?: typeof fetch): Env {
  const ctx = {
    config: { get: vi.fn(async () => config) },
    secrets: { resolve: vi.fn(async (ref: string) => ref) },
    state: memorySpendState().state,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as PluginContext;
  return {
    ctx,
    skills: { ensure: vi.fn(), soon: vi.fn(), force: vi.fn() },
    now: () => new Date("2026-12-07T08:00:00Z"),
    fetchImpl,
  };
}

const RUN: ToolRunContext = { companyId: "co-1", agentId: "agent-1", runId: "run-1", projectId: "proj-1" };

beforeEach(() => {
  clearMemoryJevCache();
});

describe("cockpit:decide tool", () => {
  it("evaluates a multimodal video-qa preset and pinpoints failing checks", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(
        JSON.stringify({
          answers: {
            visual_artifacts: { type: "noul", noul: 0.08, confidence: 0.92 },
            garbled_text: { type: "noul", noul: 0.93, confidence: 0.93 },
            flicker_or_glitch: { type: "noul", noul: 0.04, confidence: 0.96 },
            lip_sync_off: { type: "noul", noul: 0.05, confidence: 0.95 },
            audio_defect: { type: "noul", noul: 0.03, confidence: 0.97 },
            watermark_or_border: { type: "noul", noul: 0.02, confidence: 0.98 },
            matches_brief: { type: "noul", noul: 0.88, confidence: 0.88 },
            client_ready: { type: "score", score: 1.1, probabilities: { "1": 0.9, "2": 0.1 }, confidence: 0.9 },
          },
          usage: { total_input_tokens: 4200 },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const result = await runDecideTool(makeEnv({ jev: { apiKey: "gemini-k" } }, fetchImpl), RUN, {
      preset: "video-qa",
      text: "Brief: 10s espresso pour ad with headline 'Freshly Roasted'",
      media: [{ mimeType: "video/mp4", data: "AAAA", resolution: "medium" }],
    });

    expect(result.error).toBeUndefined();
    expect(result.content).toContain("video-qa: FAIL");
    expect(result.content).toContain("garbled_text (93%)");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(calls[0]!.headers["x-goog-api-key"]).toBe("gemini-k");
    expect(calls[0]!.body.input).toEqual([
      { type: "text", text: "Brief: 10s espresso pour ad with headline 'Freshly Roasted'" },
      { type: "video", mime_type: "video/mp4", data: "AAAA", resolution: "medium" },
    ]);
  });

  it("refuses private or non-https media URLs", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const res = await runDecideTool(makeEnv({ jev: { apiKey: "gemini-k" } }, fetchImpl), RUN, {
      preset: "image-qa",
      media: [{ mimeType: "image/png", uri: "http://127.0.0.1:3100/secret.png" }],
    });
    expect(res.error).toMatch(/public https/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("explains clearly when GEMINI_API_KEY is not configured", async () => {
    const res = await runDecideTool(makeEnv({}), RUN, {
      preset: "screenshot-qa",
      media: [{ mimeType: "image/png", data: "AAAA" }],
    });
    expect(res.error).toMatch(/GEMINI_API_KEY/);
  });
});

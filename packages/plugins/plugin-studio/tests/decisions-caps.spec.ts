/**
 * PAR-17829 T2b: Studio QA's Gemini Decisions cap (kit namespace `gemini-decisions-spend`, USD 0.50 a month, 0.10 a day).
 * A QA run sends media, so each attempt reserves the API ceiling (262,144 tokens = 26,215 micro).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { resetDecisionBudgetWarnings } from "@partnersinbiz/pib-plugin-kit";
import { decisionsDaySpent, exhaustDecisionsDay, memorySpendState } from "@partnersinbiz/pib-plugin-kit/decisions-testing";
import { DECISIONS_GEMINI_CAPS } from "../src/decisions-caps.js";
import { qaStudioAsset } from "../src/qa.js";
import type { PrivateBucket } from "../src/storage.js";

/** QA calls `jevEvaluate` with `maxRetries: 2` = 3 attempts, each holding its reserve. */
const ATTEMPTS = 3;
const BUCKET: PrivateBucket = { accountId: "acc", bucket: "pib-private", accessKeyId: "ak", secretAccessKey: "sk" };
const ASSET = {
  id: "asset-1", company_id: "co-1", client_kind: null, client_ref: null, client_name: null, project_id: null, name: "pic.png", kind: "image", alt_text: null,
  status: "draft", source: "generated", generation_id: null, current_version: 1, created_at: "2026-12-07T08:00:00Z", r2_key: "studio/co-1/own/asset-1/v1.png", mime: "image/png", bytes: 1_000,
};

function host() {
  const spend = memorySpendState();
  const warn = vi.fn();
  const ctx = {
    db: { namespace: "plugin_studio_test", query: vi.fn(async (sql: string) => (sql.includes("asset_versions") ? [ASSET] : [])) },
    projects: { get: vi.fn(async () => null) },
    state: spend.state,
    logger: { info: vi.fn(), warn, error: vi.fn() },
  } as unknown as PluginContext;
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ model: "gemini-decision-1", answers: {} }), { status: 200 })) as unknown as typeof fetch;
  const deps = { fetchImpl, getBytes: async () => new Uint8Array([1, 2, 3]), config: { geminiKey: async () => "studio-key", bucket: async () => BUCKET } };
  return { ctx, warn, fetchImpl, deps };
}

beforeEach(() => resetDecisionBudgetWarnings());

describe("Studio QA Gemini Decisions cap", () => {
  it("is USD 0.50 a month and USD 0.10 a day, all of it open to one company", () => {
    expect(DECISIONS_GEMINI_CAPS).toEqual({ monthCapMicroUsd: 500_000, dayCapMicroUsd: 100_000, companyShare: 1 });
  });

  it("over the day cap: no request, QA fails with the budget message, and the refusal is logged once", async () => {
    const { ctx, warn, fetchImpl, deps } = host();
    await exhaustDecisionsDay(ctx.state, DECISIONS_GEMINI_CAPS);
    for (let i = 0; i < 2; i += 1) {
      await expect(qaStudioAsset(ctx, "co-1", { assetId: "asset-1" }, null, deps)).rejects.toThrow("Gemini Decisions budget for this day is used up");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter(([m]) => String(m).includes("Gemini Decisions budget"))).toHaveLength(1);
  });

  it("a media QA reserves the API ceiling (26,215 micro), and every attempt of one run held at once fits the day cap", async () => {
    const { ctx, fetchImpl, deps } = host();
    await qaStudioAsset(ctx, "co-1", { assetId: "asset-1" }, null, deps);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await decisionsDaySpent(ctx.state)).toBe(26_215);
    expect(26_215 * ATTEMPTS).toBeLessThanOrEqual(DECISIONS_GEMINI_CAPS.dayCapMicroUsd);
  });
});

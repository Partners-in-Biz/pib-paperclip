/**
 * PAR-17829 T2b: SEO's Gemini Decisions cap for keyword intent (kit namespace `gemini-decisions-spend`, USD 0.25 a
 * month, 0.05 a day). The AI-visibility probe has its own cap (`gemini-probe-spend`, PAR-21286).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { resetDecisionBudgetWarnings } from "@partnersinbiz/pib-plugin-kit";
import { exhaustDecisionsDay, memorySpendState, reserveTracker } from "@partnersinbiz/pib-plugin-kit/decisions-testing";
import { DECISIONS_GEMINI_CAPS } from "../src/decisions-caps.js";
import { createEnv } from "../src/service/common.js";
import { classifyIntents, INTENT_PER_REQUEST } from "../src/service/intent.js";

/** `decideBatch` retries a chunk up to 4 attempts, each holding its reserve. */
const ATTEMPTS = 4;
const DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";

function host(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
  const spend = memorySpendState();
  const warn = vi.fn();
  const ctx = {
    db: { namespace: "plugin_seo_test", query: vi.fn(async () => []), execute: vi.fn(async () => ({ rowCount: 1 })) },
    config: { get: vi.fn(async () => ({ timezone: "Africa/Johannesburg", jev: { apiKey: "test-key" } })) },
    secrets: { resolve: vi.fn(async () => "unused") },
    companies: { get: vi.fn(async () => ({ id: "co-1", issuePrefix: "PIB" })) },
    state: spend.state,
    logger: { info: vi.fn(), error: vi.fn(), warn },
    skills: { managed: { reconcile: vi.fn(), reset: vi.fn() } },
  } as unknown as PluginContext;
  const fetchMock = vi.fn(fetchImpl);
  const env = createEnv(ctx, { now: () => new Date("2026-09-26T08:00:00Z"), fetch: fetchMock as never, site: vi.fn() as never });
  return { env, ctx, fetchMock, warn };
}

const noAnswers = async () => new Response(JSON.stringify({ model: "gemini-decision-1", answers: {} }), { status: 200 });
const phrases = (n: number, length = 200) => Array.from({ length: n }, (_, i) => ({ phrase: `${i}`.padEnd(length, "k"), fallback: "solution" as const }));

beforeEach(() => resetDecisionBudgetWarnings());

describe("SEO Gemini Decisions cap (keyword intent)", () => {
  it("is USD 0.25 a month and USD 0.05 a day, all of it open to one company", () => {
    expect(DECISIONS_GEMINI_CAPS).toEqual({ monthCapMicroUsd: 250_000, dayCapMicroUsd: 50_000, companyShare: 1 });
  });

  it("over the day cap: no request, every keyword keeps its word-rule intent, and the refusal is logged once", async () => {
    const { env, ctx, fetchMock, warn } = host(noAnswers);
    await exhaustDecisionsDay(ctx.state, DECISIONS_GEMINI_CAPS);
    const items = [{ phrase: "plumber", fallback: "solution" as const }, { phrase: "burst pipe", fallback: "problem" as const }];
    for (let i = 0; i < 3; i += 1) {
      expect(await classifyIntents(env, "co-1", items, { siteName: "Acme", sprintId: null })).toEqual([
        { intent: "solution", source: "rules", confidence: null },
        { intent: "problem", source: "rules", confidence: null },
      ]);
    }
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === DECISIONS_URL)).toHaveLength(0);
    expect(warn.mock.calls.filter(([m]) => String(m).includes("Gemini Decisions budget"))).toHaveLength(1);
  });

  it("the largest intent request (25 phrases of 200 characters and a long site name), held for every attempt, fits the day cap", async () => {
    const tracker = { current: null as ReturnType<typeof reserveTracker> | null };
    const { env, ctx } = host(async (url) => {
      if (String(url) === DECISIONS_URL) await tracker.current!.seen();
      return noAnswers();
    });
    tracker.current = reserveTracker(ctx.state);
    await classifyIntents(env, "co-1", phrases(INTENT_PER_REQUEST), { siteName: "S".repeat(200), sprintId: "sprint-1" });
    expect(tracker.current.requests).toBeGreaterThan(0);
    expect(tracker.current.max).toBeGreaterThan(1_000);
    expect(tracker.current.max * ATTEMPTS).toBeLessThanOrEqual(DECISIONS_GEMINI_CAPS.dayCapMicroUsd);
  });
});

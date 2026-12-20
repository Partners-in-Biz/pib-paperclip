/**
 * PAR-17829 T2b: Cockpit's Gemini Decisions cap (kit namespace `gemini-decisions-spend`, USD 6 a month, 0.30 a day),
 * one counter for the memory briefs and the `decide` tool.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, ToolRunContext } from "@paperclipai/plugin-sdk";
import { MEMORY_LIMITS, resetDecisionBudgetWarnings } from "@partnersinbiz/pib-plugin-kit";
import { decisionsDaySpent, exhaustDecisionsDay, memorySpendState, reserveTracker } from "@partnersinbiz/pib-plugin-kit/decisions-testing";
import { runDecideTool } from "../src/decision-tool.js";
import { DECISIONS_GEMINI_CAPS } from "../src/decisions-caps.js";
import type { Env } from "../src/env.js";
import { jevBatches, SELECTION, type MemoryFact, type RankedFact, type TaskContext } from "../src/memory/engine.js";
import { clearMemoryJevCache, jevOnce, memoryJevConfig, runJevBatches } from "../src/memory/jev.js";

const RUN: ToolRunContext = { companyId: "co-1", agentId: "agent-1", runId: "run-1", projectId: "proj-1" };
const okBody = () => new Response(JSON.stringify({ model: "gemini-decision-1", answers: {} }), { status: 200 });

function host(fetchImpl: typeof fetch) {
  const spend = memorySpendState();
  const warn = vi.fn();
  const ctx = {
    config: { get: vi.fn(async () => ({ jev: { apiKey: "test-key" } })) },
    secrets: { resolve: vi.fn(async (ref: string) => ref) },
    state: spend.state,
    logger: { info: vi.fn(), warn, error: vi.fn() },
  } as unknown as PluginContext;
  const env = { ctx, skills: { ensure: vi.fn(), soon: vi.fn(), force: vi.fn() }, now: () => new Date("2026-12-07T08:00:00Z"), fetchImpl } as unknown as Env;
  return { ctx, env, warn };
}

const factsOf = (n: number): RankedFact[] =>
  Array.from({ length: n }, (_, i) => ({
    fact: { id: `fact-${i}`, clientName: "C".repeat(120), clientRef: "company:1", area: "seo", kind: "lesson", text: "t".repeat(MEMORY_LIMITS.factMaxChars) } as unknown as MemoryFact,
    score: 1, lexical: 1, clientMatch: true, areaMatch: true,
  })) as RankedFact[];
const TASK: TaskContext = { issueId: "i", identifier: "PIB-1", title: "T".repeat(500), description: "d".repeat(5_000), context: ["x".repeat(900)], clientRefs: [], clientNames: ["N".repeat(300)], area: null };

beforeEach(() => {
  clearMemoryJevCache();
  resetDecisionBudgetWarnings();
});

describe("Cockpit Gemini Decisions cap", () => {
  it("is USD 6 a month and USD 0.30 a day, all of it open to one company", () => {
    expect(DECISIONS_GEMINI_CAPS).toEqual({ monthCapMicroUsd: 6_000_000, dayCapMicroUsd: 300_000, companyShare: 1 });
  });

  it("over the day cap: no request; memory falls back to the keyword baseline, jevOnce returns null, and the refusal is logged once", async () => {
    const fetchImpl = vi.fn(async () => okBody()) as unknown as typeof fetch;
    const { ctx, warn } = host(fetchImpl);
    await exhaustDecisionsDay(ctx.state, DECISIONS_GEMINI_CAPS);
    const config = (await memoryJevConfig(ctx, "co-1"))!;
    const batches = jevBatches(TASK, factsOf(10));
    const run = await runJevBatches(config, batches, fetchImpl);
    expect(run).toMatchObject({ answers: [null], failures: 1, model: null, inputTokens: 0 });
    expect(await jevOnce(config, { a: 1 }, { q: { type: "noul", instructions: "?" } }, fetchImpl)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter(([m]) => String(m).includes("Gemini Decisions budget"))).toHaveLength(1);
  });

  it("over the day cap the decide tool fails with the budget message and makes no request", async () => {
    const fetchImpl = vi.fn(async () => okBody()) as unknown as typeof fetch;
    const { ctx, env } = host(fetchImpl);
    await exhaustDecisionsDay(ctx.state, DECISIONS_GEMINI_CAPS);
    const res = await runDecideTool(env, RUN, { preset: "image-qa", media: [{ mimeType: "image/png", data: "AAAA" }] });
    expect(res.error).toMatch(/Gemini Decisions budget for this day is used up/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("the largest memory batch (a full chunk of longest facts), held for every attempt, fits the day cap", async () => {
    const tracker = { current: null as ReturnType<typeof reserveTracker> | null };
    const fetchImpl = vi.fn(async () => {
      await tracker.current!.seen();
      return okBody();
    }) as unknown as typeof fetch;
    const { ctx } = host(fetchImpl);
    tracker.current = reserveTracker(ctx.state);
    const config = (await memoryJevConfig(ctx, "co-1"))!;
    await runJevBatches(config, jevBatches(TASK, factsOf(SELECTION.jevChunk)), fetchImpl);
    expect(tracker.current.requests).toBe(1);
    expect(tracker.current.max).toBeGreaterThan(1_000);
    // runJevBatches calls with maxRetries 1: two attempts.
    expect(tracker.current.max * 2).toBeLessThanOrEqual(DECISIONS_GEMINI_CAPS.dayCapMicroUsd);
  });

  it("the decide tool: a media call reserves the API ceiling, text at the 100,000-character limit stays under it, and 3 attempts fit the day cap", async () => {
    const fetchImpl = vi.fn(async () => okBody()) as unknown as typeof fetch;
    const media = host(fetchImpl);
    await runDecideTool(media.env, RUN, { preset: "image-qa", media: [{ mimeType: "image/png", data: "AAAA" }] });
    expect(await decisionsDaySpent(media.ctx.state)).toBe(26_215);
    expect(26_215 * 3).toBeLessThanOrEqual(DECISIONS_GEMINI_CAPS.dayCapMicroUsd);
    clearMemoryJevCache(); // the Jev settings (and so the state they count in) are cached per company
    const text = host(fetchImpl);
    await runDecideTool(text.env, RUN, { questions: { q: { type: "noul", instructions: "Is it fine?" } }, text: "x".repeat(100_000) });
    const textReserve = await decisionsDaySpent(text.ctx.state);
    expect(textReserve).toBeGreaterThan(1_000);
    expect(textReserve).toBeLessThanOrEqual(26_215);
  });
});

/**
 * PAR-17829 T2b: the CRM's Gemini Decisions cap (kit namespace `gemini-decisions-spend`, USD 0.75 a month, 0.10 a day).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { resetDecisionBudgetWarnings } from "@partnersinbiz/pib-plugin-kit";
import { decisionsDaySpent, exhaustDecisionsDay, memorySpendState } from "@partnersinbiz/pib-plugin-kit/decisions-testing";
import { DECISIONS_GEMINI_CAPS } from "../src/decisions-caps.js";
import { checkLeadSpam, clearJevCache } from "../src/jev.js";

/** `decide` makes at most `maxRetries + 1` = 4 attempts, each holding its reserve. */
const ATTEMPTS = 4;

function fakeCtx() {
  const spend = memorySpendState();
  const warn = vi.fn();
  const ctx = {
    config: { get: vi.fn(async () => ({ jev: { apiKey: "k" } })) },
    secrets: { resolve: vi.fn(async (ref: string) => ref) },
    db: { namespace: "plugin_crm_test", execute: vi.fn(async () => ({ rowCount: 1 })) },
    state: spend.state,
    logger: { info: vi.fn(), warn, error: vi.fn() },
  } as unknown as PluginContext;
  return { ctx, warn };
}

const okFetch = () => vi.fn(async () => new Response(JSON.stringify({ answers: { is_spam: { type: "noul", noul: 0.1 } } }), { status: 200 })) as unknown as typeof fetch;
const lead = (text: string, fetchImpl: typeof fetch) => ({ key: "lead-1", email: "x".repeat(500), name: "n".repeat(500), company: "c".repeat(500), source: "email", text, fetchImpl });

beforeEach(() => {
  clearJevCache();
  resetDecisionBudgetWarnings();
});

describe("CRM Gemini Decisions cap", () => {
  it("is USD 0.75 a month and USD 0.10 a day, all of it open to one company", () => {
    expect(DECISIONS_GEMINI_CAPS).toEqual({ monthCapMicroUsd: 750_000, dayCapMicroUsd: 100_000, companyShare: 1 });
  });

  it("over the day cap: no request, and the lead spam check fails open", async () => {
    const { ctx } = fakeCtx();
    await exhaustDecisionsDay(ctx.state, DECISIONS_GEMINI_CAPS);
    const fetchImpl = okFetch();
    expect(await checkLeadSpam(ctx, "co-1", lead("hello", fetchImpl))).toEqual({ spam: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("logs one warn line for the refusals of a day", async () => {
    const { ctx, warn } = fakeCtx();
    await exhaustDecisionsDay(ctx.state, DECISIONS_GEMINI_CAPS);
    for (let i = 0; i < 3; i += 1) await checkLeadSpam(ctx, "co-1", lead("hello", okFetch()));
    expect(warn.mock.calls.filter(([message]) => String(message).includes("Gemini Decisions budget"))).toHaveLength(1);
  });

  it("the largest lead spam state, held for every attempt, fits the day cap", async () => {
    const { ctx } = fakeCtx();
    await checkLeadSpam(ctx, "co-1", lead("m".repeat(100_000), okFetch()));
    const reserve = await decisionsDaySpent(ctx.state);
    expect(reserve).toBeGreaterThan(0);
    expect(reserve * ATTEMPTS).toBeLessThanOrEqual(DECISIONS_GEMINI_CAPS.dayCapMicroUsd);
  });
});

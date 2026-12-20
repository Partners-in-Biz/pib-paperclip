/**
 * PAR-17829 T2b: Billing's Gemini Decisions cap (kit namespace `gemini-decisions-spend`, USD 0.25 a month, 0.05 a day)
 * on the expense categoriser. Without Jev's answer the expense is recorded uncategorised, for a person to check.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { resetDecisionBudgetWarnings, SecretResolver } from "@partnersinbiz/pib-plugin-kit";
import { decisionsDaySpent, exhaustDecisionsDay, memorySpendState } from "@partnersinbiz/pib-plugin-kit/decisions-testing";
import { jevFor, type BillingSettings } from "../src/config.js";
import { DECISIONS_GEMINI_CAPS } from "../src/decisions-caps.js";
import { decideExpense, expenseState } from "../src/receipts.js";

/** `decide` makes at most `maxRetries + 1` = 4 attempts, each holding its reserve. */
const ATTEMPTS = 4;
const SETTINGS = { jev: { apiKey: "test-key" } } as unknown as BillingSettings;

function host() {
  const spend = memorySpendState();
  const warn = vi.fn();
  const ctx = {
    db: { namespace: "plugin_billing_test", execute: vi.fn(async () => ({ rowCount: 1 })), query: vi.fn(async () => []) },
    secrets: { resolve: vi.fn(async (ref: string) => ref) },
    state: spend.state,
    logger: { info: vi.fn(), warn, error: vi.fn() },
  } as unknown as PluginContext;
  return { ctx, warn };
}
const okFetch = () => vi.fn(async () => new Response(JSON.stringify({ model: "gemini-decision-1", answers: {} }), { status: 200 })) as unknown as typeof fetch;
const expense = (over: Record<string, unknown> = {}) => expenseState({ vendor: "Acme", description: "Paper", amountMinor: 12_300, currency: "ZAR", vatMinor: 1_600, senderVatRegistered: true, ...over });

beforeEach(() => resetDecisionBudgetWarnings());

describe("Billing Gemini Decisions cap", () => {
  it("is USD 0.25 a month and USD 0.05 a day, all of it open to one company", () => {
    expect(DECISIONS_GEMINI_CAPS).toEqual({ monthCapMicroUsd: 250_000, dayCapMicroUsd: 50_000, companyShare: 1 });
  });

  it("over the day cap: no request, the expense gets no category (a person checks it), and the refusal is logged once", async () => {
    const { ctx, warn } = host();
    await exhaustDecisionsDay(ctx.state, DECISIONS_GEMINI_CAPS);
    const config = await jevFor(ctx, "co-1", new SecretResolver(ctx, "co-1", SETTINGS as unknown as Record<string, unknown>), SETTINGS);
    expect(config).not.toBeNull();
    const fetchImpl = okFetch();
    for (let i = 0; i < 2; i += 1) {
      expect(await decideExpense(ctx, "co-1", config, "exp-1", expense(), ["office", "other"], fetchImpl)).toEqual({ category: null, categoryConfident: false, vatClaimable: null, vatConfident: false, decisionIds: {} });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter(([m]) => String(m).includes("Gemini Decisions budget"))).toHaveLength(1);
  });

  it("the largest expense state (a 5,000-character vendor is clipped to 200) with 250 long category names, held for every attempt, fits the day cap", async () => {
    const { ctx } = host();
    const config = await jevFor(ctx, "co-1", new SecretResolver(ctx, "co-1", SETTINGS as unknown as Record<string, unknown>), SETTINGS);
    const state = expense({ vendor: "v".repeat(5_000), description: "d".repeat(5_000) });
    expect(state.vendor).toHaveLength(200);
    expect(state.description).toHaveLength(200);
    const categories = Array.from({ length: 250 }, (_, i) => `${i}_`.padEnd(60, "c"));
    await decideExpense(ctx, "co-1", config, "exp-2", state, categories, okFetch());
    const reserve = await decisionsDaySpent(ctx.state);
    expect(reserve).toBeGreaterThan(500);
    expect(reserve * ATTEMPTS).toBeLessThanOrEqual(DECISIONS_GEMINI_CAPS.dayCapMicroUsd);
  });
});

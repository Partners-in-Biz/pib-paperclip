/**
 * PAR-17829 T2b: Accounting's Gemini Decisions cap (kit namespace `gemini-decisions-spend`, USD 0.50 a month,
 * 0.05 a day) on the bank-line categoriser, on real Postgres behind the host SQL guard (no live calls).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDecisionBudgetWarnings } from "@partnersinbiz/pib-plugin-kit";
import { decisionsDaySpent, exhaustDecisionsDay } from "@partnersinbiz/pib-plugin-kit/decisions-testing";
import { DECISIONS_GEMINI_CAPS } from "../src/decisions-caps.js";
import { ensureBook } from "../src/service/books.js";
import { importStatement, jevState, saveBankAccount } from "../src/service/bank.js";
import { pgAvailable, startPgCtx, type PgCtx } from "./helpers/pg-ctx.js";

/** `decide` makes at most `maxRetries + 1` = 4 attempts, each holding its reserve. */
const ATTEMPTS = 4;
const CO = "co-decisions-caps";
const ROLES = { operatorAgentId: "agent-op", operatorStatus: "active", reviewerAgentId: null, reviewerStatus: null, ownerUserId: "user-owner", reviewOutward: false, team: { bookkeeper: { agentId: "agent-books", status: "active" } } };
const R2 = { accountId: "acc", bucket: "books-private", accessKeyId: "AK", secretAccessKey: "secret-ref-1" };
const user = { kind: "user" as const, userId: "user-owner" };

const csvWith = (description: string, reference: string) => `Date,Amount,Balance,Description,Reference\n2026/09/01,-150.00,9850.00,${description},${reference}\n`;

describe.skipIf(!pgAvailable)("Accounting Gemini Decisions cap", () => {
  let h: PgCtx;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    h = await startPgCtx();
  });
  afterAll(async () => {
    await h?.stop();
  });
  beforeEach(async () => {
    h.state.clear();
    resetDecisionBudgetWarnings();
    h.configs.set(CO, { legalName: "Caps Co", vatCategory: "B", financialYearEndMonth: 2, r2: R2, jev: { apiKey: "test-key" } });
    h.setRoles(CO, ROLES);
    await ensureBook(h.ctx, CO);
    fetchSpy = vi.fn(async () => new Response(JSON.stringify({ model: "gemini-decision-1", answers: {} }), { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is USD 0.50 a month and USD 0.05 a day, all of it open to one company", () => {
    expect(DECISIONS_GEMINI_CAPS).toEqual({ monthCapMicroUsd: 500_000, dayCapMicroUsd: 50_000, companyShare: 1 });
  });

  it("over the day cap: no request, the line keeps its rule suggestions only, and the refusal is logged once", async () => {
    const warns: string[] = [];
    h.ctx.logger.warn = (message: string) => void warns.push(message);
    await exhaustDecisionsDay(h.ctx.state, DECISIONS_GEMINI_CAPS);
    const bank = await saveBankAccount(h.ctx, CO, { name: "Cheque" });
    const result = await importStatement(h.ctx, CO, user, { bankAccountId: bank.id, content: csvWith("Mystery supplier", "REF1") + "2026/09/02,-20.00,9830.00,Another supplier,REF2\n", fileName: "s.csv" });
    expect(result).toMatchObject({ jevAsked: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warns.filter((m) => m.includes("Gemini Decisions budget"))).toHaveLength(1);
  });

  it("the largest bank-line state (the real jevState clips, the full chart's expense options), held for every attempt, fits the day cap", async () => {
    const bank = await saveBankAccount(h.ctx, CO, { name: "Cheque" });
    const big = (n: number) => "d".repeat(n);
    // The clips in jevState: description 200, counterparty 100, reference 100.
    const state = jevState({ id: "l", bankAccountId: bank.id, statementId: null, date: "2026-09-01", amountMinor: -150_00, description: big(5_000), reference: big(5_000), counterparty: big(5_000), balanceMinor: null, status: "unreconciled", suggestions: [], jev: null, match: null, journalId: null, reconciliationId: null, note: null });
    expect(JSON.stringify(state).length).toBeLessThan(700);
    await importStatement(h.ctx, CO, user, { bankAccountId: bank.id, content: csvWith(big(5_000), big(5_000)), fileName: "big.csv" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const reserve = await decisionsDaySpent(h.ctx.state);
    // Measured 105 micro (about 1,050 estimated tokens) on the ZA chart; the plan allowed up to 3,000.
    expect(reserve).toBeGreaterThan(50);
    expect(reserve).toBeLessThanOrEqual(3_000);
    expect(reserve * ATTEMPTS).toBeLessThanOrEqual(DECISIONS_GEMINI_CAPS.dayCapMicroUsd);
    // A full refresh asks for at most MAX_JEV_LINES (150) lines in one go: one reserve each still fits the day.
    expect(reserve * 150).toBeLessThanOrEqual(DECISIONS_GEMINI_CAPS.dayCapMicroUsd);
  });
});

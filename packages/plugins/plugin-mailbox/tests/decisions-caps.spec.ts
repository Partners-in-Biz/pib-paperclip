/**
 * PAR-17829 T2b: Mailbox's Gemini Decisions cap (kit namespace `gemini-decisions-spend`, USD 1.50 a month, 0.15 a day).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { resetDecisionBudgetWarnings } from "@partnersinbiz/pib-plugin-kit";
import { decisionsDaySpent, exhaustDecisionsDay } from "@partnersinbiz/pib-plugin-kit/decisions-testing";
import { DECISIONS_GEMINI_CAPS } from "../src/decisions-caps.js";
import { syncAccount } from "../src/gmail/sync.js";
import type { CrmClientRow } from "../src/gmail/types.js";
import { jevAnswers } from "./helpers/fake-gmail.js";
import { JEV_CONFIG, setup } from "./helpers/setup.js";

/** `decide` makes at most `maxRetries + 1` = 4 attempts, each holding its reserve. */
const ATTEMPTS = 4;
const noUsage = () => new Response(JSON.stringify({ model: "gemini-decision-1", answers: {} }), { status: 200 });

beforeEach(() => resetDecisionBudgetWarnings());

describe("Mailbox Gemini Decisions cap", () => {
  it("is USD 1.50 a month and USD 0.15 a day, all of it open to one company", () => {
    expect(DECISIONS_GEMINI_CAPS).toEqual({ monthCapMicroUsd: 1_500_000, dayCapMicroUsd: 150_000, companyShare: 1 });
  });

  it("over the day cap: no request, the mail is triaged by the rules only, and the refusal is logged once", async () => {
    const { gmail, env, account, loaded, run, store, host } = setup(JEV_CONFIG);
    await exhaustDecisionsDay(host.ctx.state, DECISIONS_GEMINI_CAPS);
    let requests = 0;
    gmail.jevResponse = () => {
      requests += 1;
      return jevAnswers({})();
    };
    gmail.addMessage({ id: "o1", headers: { From: "jo@newbiz.co.za", To: "peet@partnersinbiz.online", Subject: "Need a site" }, snippet: "We want a site" });
    gmail.addMessage({ id: "o2", headers: { From: "al@other.co.za", To: "peet@partnersinbiz.online", Subject: "Quote please" }, snippet: "Price?" });
    await syncAccount(env, await loaded(), account, await run());
    expect(requests).toBe(0);
    expect(store.messages.get("gm_acc-1_o1")!.triage).toMatchObject({ source: "rules" });
    expect(store.messages.get("gm_acc-1_o2")!.triage).toMatchObject({ source: "rules" });
    const budgetWarns = (host.ctx.logger.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(([m]) => String(m).includes("Gemini Decisions budget"));
    expect(budgetWarns).toHaveLength(1);
  });

  it("the largest triage state (long subject and snippet, 254 client options), held for every attempt, fits the day cap", async () => {
    const { gmail, env, account, loaded, run, store, host } = setup(JEV_CONFIG);
    const clients: CrmClientRow[] = Array.from({ length: 300 }, (_, i) => ({ kind: "company", id: `crm-${i}`, name: `Zorblat ${String(i).padStart(3, "0")} ${"Padding ".repeat(15)}`.slice(0, 120), domain: null, emails: [], accountIds: [] }));
    store.crm = clients;
    gmail.jevResponse = noUsage;
    gmail.addMessage({
      id: "m1",
      headers: { From: "boss@elsewhere.co.za", To: "peet@partnersinbiz.online", Subject: `Zorblat ${"S".repeat(2_000)}` },
      snippet: "x".repeat(5_000),
    });
    await syncAccount(env, await loaded(), account, await run());
    const reserve = await decisionsDaySpent(host.ctx.state);
    expect(reserve).toBeGreaterThan(1_500); // the 254 client options were sent
    expect(reserve * ATTEMPTS).toBeLessThanOrEqual(DECISIONS_GEMINI_CAPS.dayCapMicroUsd);
  });
});

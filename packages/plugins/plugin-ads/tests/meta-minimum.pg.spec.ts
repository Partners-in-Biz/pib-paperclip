/**
 * PAR-23185: a Meta daily budget under the account's minimum is refused before a proposal is saved or an approval opens. The December case is real:
 * Meta said "at least ZAR16.00" to 15.00, then refused 17.00 and 16.00 as "too small".
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getBrief } from "../src/briefs-db.js";
import { createBrief } from "../src/briefs.js";
import { getProposal, table, updateProposal } from "../src/db.js";
import { AdsError } from "../src/domain.js";
import { createProposal, reviseProposal } from "../src/proposals.js";
import { ProviderError } from "../src/providers/http.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";
import { CHANGE_BUDGET, CREATE, propose, syncedAccount } from "./helpers/scenario.js";
import { ADS_AGENT, COMPANY, world, type World } from "./helpers/world.js";

const available = await embeddedAvailable();
let pg: Pg;
beforeAll(async () => { if (available) pg = await startPg(); }, 120_000);
afterAll(async () => { if (available) await pg?.stop(); });

const agent = { agentId: ADS_AGENT };
const AT_LEAST = "Meta create campaign: To avoid zero results, your budget must be at least ZAR16.00. (HTTP 400)";
const TOO_SMALL = "Meta create campaign: This campaign's budget is too small. (HTTP 400)";

async function refusal(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AdsError) return { code: error.code, message: error.message };
    throw error;
  }
  throw new Error("expected a refusal");
}

describe.skipIf(!available)("Meta's minimum daily budget", () => {
  let w: World;
  let accountId: string;

  beforeEach(async () => {
    await pg.reset();
    w = await world(pg);
    ({ accountId } = await syncedAccount(w, { platform: "meta", connectionPlatform: "mock" }));
  });

  const saved = async () => ({
    proposals: (await w.ctx.db.query(`SELECT id FROM ${table(w.ctx, "proposals")}`)).length,
    issues: (await w.issues()).length,
  });
  /** A stored change that Meta refused, as `executeProposal` leaves it. */
  const failed = async (dailyBudgetMinor: number, error: string, account = accountId) => {
    const p = await propose(w, CREATE(account, { name: `Failed ${dailyBudgetMinor}`, dailyBudgetMinor }));
    await updateProposal(w.ctx, COMPANY, p.id, { status: "failed", error });
    return p.id;
  };
  const december = async () => {
    await failed(1500, AT_LEAST);
    await failed(1600, TOO_SMALL);
    return failed(1700, TOO_SMALL);
  };
  const ads = (n = 2) => Array.from({ length: n }, (_, i) => ({ angle: `Angle ${i + 1}`, headline: `Kitchens done ${i + 1}`, body: `We fit your kitchen in two days, plan ${i + 1}.`, cta: "LEARN_MORE", studioAssetId: `studio-${i + 1}`, imageHash: `hash-${i + 1}` }));
  const FULL = () => ({ totalBudgetMinor: 100_000, startDate: "2026-10-20", endDate: "2026-10-29", pageId: "111222333", pixelId: "444555666", event: "LEAD", landingUrl: "https://acme.example/kitchens", countries: ["ZA"], ageMin: 25, ageMax: 55, specialAdCategories: [], draftAds: ads() });
  const briefFor = async (totalBudgetMinor: number) =>
    (await createBrief(w.rt(), agent, {
      client: "own", title: "Spring kitchens", goal: "20 leads", accountId, ...FULL(), totalBudgetMinor,
      sources: [{ type: "own_material", state: "checked", claim: "Fitting takes two days.", link: "https://acme.example/faq", seenOn: "2026-10-14" }],
    })).briefId;
  const setOf = (briefId: string) => ({ kind: "create_campaign_set", scopeKey: "own", briefId, reason: "Spring is the busy season." });

  it.each([1500, 1600, 1700])("refuses %i after the December refusals, although Meta reports 16.00", async (amount) => {
    const highest = await december();
    w.mock.minimumDailyBudgets["ext-1"] = 1600;
    const before = await saved();
    const r = await refusal(createProposal(w.rt(), agent, CREATE(accountId, { dailyBudgetMinor: amount })));
    expect(r.code).toBe("under_minimum");
    expect(r.message).toMatch(new RegExp(`${amount / 100}[.,]00`));
    expect(r.message).toMatch(/more than .*17[.,]00/);
    expect(r.message).toContain(highest);
    expect(await saved()).toEqual(before);
  });

  it("lets the next amount above the highest refusal through, with nothing to warn about", async () => {
    await december();
    w.mock.minimumDailyBudgets["ext-1"] = 1600;
    const p = await propose(w, CREATE(accountId, { dailyBudgetMinor: 1701 }));
    expect(p.status).toBe("in_review");
    expect(p.impact).not.toHaveProperty("minimumUnchecked");
  });

  it("refuses an amount under Meta's own figure, names the source, and takes the figure itself", async () => {
    w.mock.minimumDailyBudgets["ext-1"] = 3000;
    const before = await saved();
    const r = await refusal(createProposal(w.rt(), agent, CREATE(accountId, { dailyBudgetMinor: 2999 })));
    expect(r).toMatchObject({ code: "under_minimum" });
    expect(r.message).toMatch(/29[.,]99.*30[.,]00.*read from Meta/);
    expect(await saved()).toEqual(before);
    expect((await propose(w, CREATE(accountId, { dailyBudgetMinor: 3000 }))).status).toBe("in_review");
  });

  it("refuses a budget change on propose and on revise, and leaves the standing proposal alone", async () => {
    w.mock.minimumDailyBudgets["ext-1"] = 3000;
    const before = await saved();
    expect(await refusal(createProposal(w.rt(), agent, CHANGE_BUDGET(accountId, "c1", 2000)))).toMatchObject({ code: "under_minimum" });
    expect(await saved()).toEqual(before);
    const p = await propose(w, CHANGE_BUDGET(accountId, "c1", 9000));
    const standing = { row: await getProposal(w.ctx, COMPANY, p.id), ...(await saved()) };
    expect(await refusal(reviseProposal(w.rt(), agent, p.id, { newDailyBudgetMinor: 2000 }))).toMatchObject({ code: "under_minimum" });
    expect({ row: await getProposal(w.ctx, COMPANY, p.id), ...(await saved()) }).toEqual(standing);
  });

  it("refuses a new campaign on revise, and leaves the standing proposal alone", async () => {
    w.mock.minimumDailyBudgets["ext-1"] = 3000;
    const p = await propose(w, CREATE(accountId));
    const standing = { row: await getProposal(w.ctx, COMPANY, p.id), ...(await saved()) };
    expect(await refusal(reviseProposal(w.rt(), agent, p.id, { dailyBudgetMinor: 2000 }))).toMatchObject({ code: "under_minimum" });
    expect({ row: await getProposal(w.ctx, COMPANY, p.id), ...(await saved()) }).toEqual(standing);
  });

  it("refuses a whole campaign on propose (the brief stays free) and on revise", async () => {
    w.mock.images = { "ext-1": ["hash-1", "hash-2"] };
    w.mock.minimumDailyBudgets["ext-1"] = 3000;
    // 200.00 over 10 days is 20.00 a day.
    const small = await briefFor(20_000);
    const free = await getBrief(w.ctx, COMPANY, small);
    const before = await saved();
    expect(await refusal(createProposal(w.rt(), agent, setOf(small)))).toMatchObject({ code: "under_minimum" });
    expect(await saved()).toEqual(before);
    expect(await getBrief(w.ctx, COMPANY, small)).toEqual(free);

    const { proposalId } = await createProposal(w.rt(), agent, setOf(await briefFor(100_000)));
    const standing = { row: await getProposal(w.ctx, COMPANY, proposalId), ...(await saved()) };
    expect(await refusal(reviseProposal(w.rt(), agent, proposalId, { totalBudgetMinor: 20_000 }))).toMatchObject({ code: "under_minimum" });
    expect({ row: await getProposal(w.ctx, COMPANY, proposalId), ...(await saved()) }).toEqual(standing);
  });

  it("Meta unreadable: the stored refusals still count, and the approval says the minimum was not checked live", async () => {
    await december();
    w.mock.failNext.minimum = new ProviderError("Meta is down");
    expect(await refusal(createProposal(w.rt(), agent, CREATE(accountId, { dailyBudgetMinor: 1700 })))).toMatchObject({ code: "under_minimum" });
    w.mock.failNext.minimum = new ProviderError("Meta is down");
    const p = await propose(w, CREATE(accountId, { dailyBudgetMinor: 1800 }));
    expect(p.impact).toMatchObject({ minimumUnchecked: true, highestRefusedMinor: 1700 });
    const issue = (await w.issues()).find((i) => i.id === p.approval_issue_id)!;
    expect(issue.description).toContain("was not checked live");
    expect(issue.description).toMatch(/above .*17[.,]00/);
  });

  it("counts only budget refusals, and only this account's", async () => {
    await failed(9000, "Meta create campaign: Invalid parameter. (HTTP 400)");
    const other = await syncedAccount(w, { externalId: "ext-2", platform: "meta", connectionPlatform: "mock" });
    await failed(8000, TOO_SMALL, other.accountId);
    expect((await propose(w, CREATE(accountId, { dailyBudgetMinor: 5000 }))).status).toBe("in_review");
  });

  it("does not check Google", async () => {
    const google = await syncedAccount(w, { externalId: "ext-g", platform: "google", connectionPlatform: "mock" });
    w.mock.minimumDailyBudgets["ext-g"] = 1_000_000;
    const p = await propose(w, CHANGE_BUDGET(google.accountId, "c1", 9000));
    expect(p.status).toBe("in_review");
    expect(p.impact).not.toHaveProperty("minimumUnchecked");
  });
});

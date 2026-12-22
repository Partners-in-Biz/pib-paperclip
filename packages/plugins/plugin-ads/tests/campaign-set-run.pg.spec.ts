/**
 * PAR-22253: running an approved whole Meta campaign, on real Postgres and the mock platform. The run is stopped after every single call, by an error
 * and by a cut-off, and whatever was made must be on the proposal, with its cap, and never switched on until the owner or an admin clears it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getBrief } from "../src/briefs-db.js";
import { createBrief } from "../src/briefs.js";
import { compareSet } from "../src/campaign-set-run.js";
import { briefPage } from "../src/briefs-view.js";
import { clearCampaignSet, setExecutionOf } from "../src/campaign-set-state.js";
import { getCampaignCap, getProposal, table } from "../src/db.js";
import { AdsError } from "../src/domain.js";
import { executeProposal } from "../src/execute.js";
import { createProposal, recordReview, recordSignoff, sweepProposals } from "../src/proposals.js";
import { ProviderError } from "../src/providers/http.js";
import type { CampaignSetState } from "../src/providers/types.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";
import { syncedAccount } from "./helpers/scenario.js";
import { ADMIN, ADS_AGENT, COMPANY, MEMBER, NOW, OWNER, REVIEWER, world, type World } from "./helpers/world.js";

const available = await embeddedAvailable();
let pg: Pg;
beforeAll(async () => { if (available) pg = await startPg(); }, 120_000);
afterAll(async () => { if (available) await pg?.stop(); });

const agent = { agentId: ADS_AGENT };
const A = "company:acme";
/** The calls of a two-ad set, in order. */
const CALLS = ["createCampaign", "createAdSet", "createAdCreative", "createAd", "createAdCreative", "createAd"] as const;
type Call = (typeof CALLS)[number] | "readCampaignSet";
const LATER = new Date(NOW.getTime() + 3 * 3_600_000);

describe.skipIf(!available)("running a whole campaign", () => {
  let w: World;
  let accountId: string;
  /** Every id the platform really made, in order. */
  let made: string[];
  let calls: string[];

  const row = async (id: string) => (await getProposal(w.ctx, COMPANY, id))!;
  const state = async (id: string) => setExecutionOf(await row(id))!;
  const code = async (promise: Promise<unknown>) => promise.then(() => "ok", (e: unknown) => { if (e instanceof AdsError) return e.code; throw e; });
  const savedIds = async (id: string) => {
    const { created } = await state(id);
    return [created.campaignId, created.adSetId, ...created.ads.flatMap((a) => [a.creativeId, a.adId])].filter(Boolean);
  };
  const approve = async (proposalId: string) => {
    await recordReview(w.rt(), { agentId: REVIEWER }, { proposalId, verdict: "pass" });
    return (await recordSignoff(w.rt(), { proposalId, userId: OWNER, role: "owner", decision: "approved", overCapAck: true, via: "page" })).approvalId;
  };
  const approvedSet = async (title = "Spring kitchens") => {
    const draftAds = [1, 2].map((n) => ({ angle: `Angle ${n}`, headline: `Kitchens done ${n}`, body: `We fit your kitchen in two days, plan ${n}.`, cta: "LEARN_MORE", studioAssetId: `studio-${n}`, imageHash: `hash-${n}` }));
    const { briefId } = await createBrief(w.rt(), agent, { client: A, title, goal: "20 leads", accountId, totalBudgetMinor: 100_000, startDate: "2026-10-20", endDate: "2026-10-29", pageId: "111222333", pixelId: "444555666", event: "LEAD", landingUrl: "https://acme.example/kitchens", countries: ["ZA"], ageMin: 25, ageMax: 55, specialAdCategories: [], draftAds, sources: [{ type: "own_material", state: "checked", claim: "Fitting takes two days.", link: "https://acme.example/faq", seenOn: "2026-10-14" }] });
    const { proposalId: id } = await createProposal(w.rt(), agent, { kind: "create_campaign_set", scopeKey: A, briefId, reason: "Spring is the busy season." });
    return { briefId, id, approvalId: await approve(id) };
  };
  const run = (p: { id: string; approvalId: string }) => executeProposal(w.rt(), agent, { proposalId: p.id, approvalId: p.approvalId });

  /** Puts `before` in front of the nth call to the platform (0-based), and `after` between the platform making it and us hearing so. */
  const at = (n: number, hook: { before?: () => Promise<void>; after?: () => Promise<void> }) => {
    let i = 0;
    for (const name of [...new Set<Call>([...CALLS, "readCampaignSet"])]) {
      const real = (w.mock[name] as (...args: unknown[]) => Promise<{ externalId?: string }>).bind(w.mock);
      vi.spyOn(w.mock, name as "createAd").mockImplementation((async (...args: unknown[]) => {
        const mine = i++ === n;
        calls.push(name);
        if (mine) await hook.before?.();
        const out = await real(...args);
        if (out.externalId) made.push(out.externalId);
        if (mine) await hook.after?.();
        return out;
      }) as never);
    }
  };
  const hang = () => new Promise<void>(() => undefined);
  /** Starts a run that never comes back, waits until it hangs, and lets the sweep find it hours later. */
  const cutOff = async (p: { id: string; approvalId: string }, install: (stopped: () => Promise<void>) => void) => {
    await new Promise<void>((resolve, reject) => {
      install(() => { resolve(); return hang(); });
      run(p).then(() => reject(new Error("the run was not cut off")), reject);
    });
    expect((await row(p.id)).status).toBe("executing");
    // The database stamps the real clock; put the last sign of life at the test's own time.
    await w.ctx.db.execute(`UPDATE ${table(w.ctx, "proposals")} SET updated_at = $2 WHERE id = $1`, [p.id, NOW.toISOString()]);
  };

  /** The campaign as a sync brings it in, so a resume can be asked for. */
  const syncIn = (campaignId: string, name = "Spring kitchens") =>
    w.ctx.db.execute(
      `INSERT INTO ${table(w.ctx, "campaigns")} (id, company_id, account_id, external_id, name, status, daily_budget_minor) VALUES ($1, $2, $3, $4, $5, 'paused', 10000) ON CONFLICT DO NOTHING`,
      [`row-${campaignId}`, COMPANY, accountId, campaignId, name],
    );
  const askResume = (campaignId: string) => createProposal(w.rt(), agent, { kind: "resume_campaign", scopeKey: A, targets: [{ accountId, campaignExternalId: campaignId }], reason: "It is time." });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await pg.reset();
    w = await world(pg);
    made = [];
    calls = [];
    await w.harness.emit("plugin.partnersinbiz.crm.company.upserted", { id: "acme", name: "Acme Ltd", domain: null, lifecycle: null, services: ["ads"], updatedAt: "2026-10-01T00:00:00Z", managers: { ownerUserId: OWNER, managerUserIds: [] } }, { companyId: COMPANY });
    accountId = (await syncedAccount(w, { scope: A, externalId: "ext-a", platform: "meta", connectionPlatform: "mock" })).accountId;
    w.mock.images = { "ext-a": ["hash-1", "hash-2"] };
    w.mock.writes = [];
    await w.ctx.db.execute(`UPDATE ${table(w.ctx, "scopes")} SET signoffs = 'owner'`);
  });

  it("one approval makes everything, all paused, with the cap, the variants and the brief", async () => {
    const p = await approvedSet();
    at(-1, {});
    let capBeforeAdSet: unknown = null;
    const adSet = vi.mocked(w.mock.createAdSet);
    const next = adSet.getMockImplementation()!;
    adSet.mockImplementation(async (...args) => { capBeforeAdSet = await getCampaignCap(w.ctx, COMPANY, "meta", made[0]!); return next(...args); });
    expect((await run(p)).status).toBe("executed");
    expect(calls).toEqual([...CALLS, "readCampaignSet"]);
    expect(capBeforeAdSet).toMatchObject({ cap_minor: 100_000 });
    expect(await savedIds(p.id)).toEqual(made);
    expect(await state(p.id)).toMatchObject({ verified: true, step: null, mismatches: [] });
    expect((await row(p.id)).status).toBe("executed");
    const found = await w.mock.readCampaignSet({}, {} as never, { externalId: "ext-a" } as never, made[0]!);
    expect(found.campaign).toEqual({ status: "PAUSED", dailyBudgetMinor: 10_000, lifetimeBudgetMinor: null });
    expect([...found.adSets, ...found.ads].map((x) => x.status)).toEqual(["PAUSED", "PAUSED", "PAUSED"]);
    const variants = await w.ctx.db.query<{ ad_external_id: string; label: string; creative_ref: string }>(`SELECT ad_external_id, label, creative_ref FROM ${table(w.ctx, "variants")} ORDER BY label`);
    expect(variants).toEqual([{ ad_external_id: made[3], label: "Angle 1", creative_ref: "studio-1" }, { ad_external_id: made[5], label: "Angle 2", creative_ref: "studio-2" }]);
    expect(await getBrief(w.ctx, COMPANY, p.briefId)).toMatchObject({ status: "built", campaign_external_id: made[0] });
    // The approval is used up, and a campaign that is right can be asked to resume.
    expect(await code(run(p))).toBe("not_approved");
    await syncIn(made[0]!);
    expect(await code(askResume(made[0]!))).toBe("ok");
  });

  const steps = [...CALLS.map((name, i) => [i + 1, name] as const)];
  /** What must hold however the run stopped after its nth call. */
  const holds = async (p: { id: string; briefId: string }, n: number) => {
    expect(made).toHaveLength(n);
    expect(await savedIds(p.id)).toEqual(made);
    const after = await row(p.id);
    expect(after.status).toBe("failed");
    expect(await getCampaignCap(w.ctx, COMPANY, "meta", made[0]!)).toMatchObject({ cap_minor: 100_000 });
    expect(await getBrief(w.ctx, COMPANY, p.briefId)).toMatchObject({ status: "built", campaign_external_id: made[0] });
    await syncIn(made[0]!);
    expect(await code(askResume(made[0]!))).toBe("set_not_cleared");
    // Nothing tries again: not the sweep, not another call with the same approval.
    const before = calls.length;
    await sweepProposals(w.rt(undefined, LATER));
    expect(calls).toHaveLength(before);
    expect(new Set(made).size).toBe(made.length);
  };

  it.each(steps)("fails after call %i (%s): keeps every id and the cap, and refuses a resume", async (n) => {
    const p = await approvedSet();
    at(n, { before: async () => { throw new ProviderError("Meta said no", { status: 400 }); } });
    expect((await run(p)).status).toBe("failed");
    expect(calls).toHaveLength(n + 1);
    expect((await state(p.id)).step).toBeNull();
    expect(await code(run(p))).toBe("not_approved");
    await holds(p, n);
  });

  it.each(steps)("is cut off after call %i (%s): keeps every id and the cap, and refuses a resume", async (n) => {
    const p = await approvedSet();
    await cutOff(p, (stopped) => at(n, { before: stopped }));
    // Refused while it still looks like it is running, too.
    await syncIn(made[0]!);
    expect(await code(askResume(made[0]!))).toBe("set_not_cleared");
    expect((await sweepProposals(w.rt(undefined, LATER))).interrupted).toBe(1);
    expect(await state(p.id)).toMatchObject({ interrupted: true, verified: false });
    await holds(p, n);
  });

  it.each(steps)("an answer that never came to call %i (%s) is named as in doubt", async (n) => {
    const p = await approvedSet();
    at(n - 1, { after: async () => { throw new ProviderError("Timed out", { retryable: true }); } });
    expect((await run(p)).status).toBe("failed");
    expect(calls).toHaveLength(n);
    // The platform made it, but nobody told us its id: the step says where to look.
    expect(await savedIds(p.id)).toEqual(made.slice(0, -1));
    expect((await state(p.id)).step).toMatch(/^Create /);
    await syncIn(made[0]!);
    expect(await code(askResume(made[0]!))).toBe("set_not_cleared");
  });

  it("the sweep leaves a cap a person set after the cut-off alone", async () => {
    const p = await approvedSet();
    await cutOff(p, (stopped) => at(1, { before: stopped }));
    await w.ctx.db.execute(`UPDATE ${table(w.ctx, "campaign_caps")} SET cap_minor = 70000 WHERE external_campaign_id = $1`, [made[0]]);
    await sweepProposals(w.rt(undefined, LATER));
    expect(await getCampaignCap(w.ctx, COMPANY, "meta", made[0]!)).toMatchObject({ cap_minor: 70_000 });
  });

  it("cut off between the campaign and its cap row: the sweep writes the cap", async () => {
    const p = await approvedSet();
    at(-1, {});
    const real = w.ctx.db.execute.bind(w.ctx.db);
    await cutOff(p, (stopped) => {
      vi.spyOn(w.ctx.db, "execute").mockImplementation((async (sql: string, params?: unknown[]) => {
        if (/campaign_caps/.test(sql)) await stopped();
        return real(sql, params);
      }) as never);
    });
    vi.mocked(w.ctx.db.execute).mockImplementation(real as never);
    expect(await savedIds(p.id)).toEqual([made[0]]);
    expect(await getCampaignCap(w.ctx, COMPANY, "meta", made[0]!)).toBeNull();
    await sweepProposals(w.rt(undefined, LATER));
    await holds(p, 1);
  });

  it("a cap row that cannot be written stops the run, and the campaign cannot be resumed without a cap even once cleared", async () => {
    const p = await approvedSet();
    at(-1, {});
    const real = w.ctx.db.execute.bind(w.ctx.db);
    const spy = vi.spyOn(w.ctx.db, "execute").mockImplementation((async (sql: string, params?: unknown[]) => {
      if (/campaign_caps/.test(sql)) throw new Error("database gone");
      return real(sql, params);
    }) as never);
    expect((await run(p)).status).toBe("failed");
    expect(calls).toEqual(["createCampaign"]);
    expect(await savedIds(p.id)).toEqual(made);
    spy.mockImplementation(real as never);
    await syncIn(made[0]!);
    await clearCampaignSet(w.rt(), { proposalId: p.id, userId: OWNER });
    await expect(askResume(made[0]!)).rejects.toThrow(/has no hard cap/);
  });

  /** Makes our own database refuse the writes that match, from the `from`th (0-based) on, `times` times. */
  const breakWrites = (match: RegExp, from = 0, times = 1, only: (params?: unknown[]) => boolean = () => true) => {
    const real = w.ctx.db.execute.bind(w.ctx.db);
    let seen = 0;
    const broken = { hits: 0, stop: () => { times = 0; } };
    vi.spyOn(w.ctx.db, "execute").mockImplementation((async (sql: string, params?: unknown[]) => {
      if (match.test(sql) && only(params)) {
        const n = seen++;
        if (n >= from && n < from + times) { broken.hits += 1; throw new Error("database gone"); }
      }
      return real(sql, params);
    }) as never);
    return broken;
  };
  const recorded = async (p: { briefId: string }) => {
    expect(await getCampaignCap(w.ctx, COMPANY, "meta", made[0]!)).toMatchObject({ cap_minor: 100_000 });
    expect(await getBrief(w.ctx, COMPANY, p.briefId)).toMatchObject({ status: "built", campaign_external_id: made[0] });
  };
  const SAVE = /SET execution = \$3::jsonb/;
  const CAP = /INSERT INTO \S*campaign_caps/;
  const LINK = /ad_briefs\S* SET status = 'built'/;

  // Two saves for each of the 6 creates, and one at the end. The first is before the campaign exists.
  it.each<[string, RegExp, number, ((params?: unknown[]) => boolean)?]>([
    ...Array.from({ length: 12 }, (_, i): [string, RegExp, number] => [`save ${i + 2} of the run's state`, SAVE, i + 1]),
    ["the cap row", CAP, 0],
    ["the final status", /proposals\S* SET .*status/, 0, (params) => !!params?.includes("executed")],
    ["the brief's link", LINK, 0],
    ["the first variant", /INSERT INTO \S*variants/, 0],
    ["the second variant", /INSERT INTO \S*variants/, 1],
  ])("our own write of %s fails once: the campaign has its cap and its brief, and a resume is refused", async (_what, match, from, only) => {
    const p = await approvedSet();
    at(-1, {});
    const broken = breakWrites(match, from, 1, only);
    await run(p).catch(() => undefined);
    expect(broken.hits).toBe(1);
    await recorded(p);
    const sent = calls.length;
    if ((await row(p.id)).status === "executing") {
      await w.ctx.db.execute(`UPDATE ${table(w.ctx, "proposals")} SET updated_at = $2 WHERE id = $1`, [p.id, NOW.toISOString()]);
      await sweepProposals(w.rt(undefined, LATER));
    }
    expect((await row(p.id)).status).toBe("failed");
    expect(await savedIds(p.id)).toEqual(made);
    await recorded(p);
    expect(calls).toHaveLength(sent);
    await syncIn(made[0]!);
    expect(await code(askResume(made[0]!))).toBe("set_not_cleared");
  });

  it.each([["the cap row", CAP], ["the brief's link", LINK]])("%s fails for longer: the hourly sweep writes it once it can, without Meta", async (_what, match) => {
    const p = await approvedSet();
    at(-1, {});
    const broken = breakWrites(match, 0, Infinity);
    expect((await run(p)).status).toBe("failed");
    await sweepProposals(w.rt(undefined, LATER));
    expect(broken.hits).toBe(3);
    broken.stop();
    await sweepProposals(w.rt(undefined, LATER));
    await recorded(p);
    expect(calls).toEqual(["createCampaign"]);
  });

  it("an approver who may no longer set a cap: no cap, the brief is linked, and the hourly try is not logged as a refusal each time", async () => {
    const p = await approvedSet();
    at(0, { after: async () => { w.harness.seed({ accessMembers: [{ id: `${COMPANY}:${OWNER}`, companyId: COMPANY, principalType: "user", principalId: OWNER, status: "active", membershipRole: "member", grants: [] } as never] }); } });
    const log = vi.spyOn(w.ctx.activity, "log");
    expect((await run(p)).status).toBe("failed");
    const refusals = () => log.mock.calls.filter(([entry]) => /^Refused/.test(entry.message)).length;
    expect(refusals()).toBe(1);
    await sweepProposals(w.rt(undefined, LATER));
    expect(refusals()).toBe(1);
    expect(await getCampaignCap(w.ctx, COMPANY, "meta", made[0]!)).toBeNull();
    expect(await getBrief(w.ctx, COMPANY, p.briefId)).toMatchObject({ status: "built", campaign_external_id: made[0] });
  });

  it("a set a person cleared gets its brief linked, but no cap any more", async () => {
    const p = await approvedSet();
    at(-1, {});
    const broken = breakWrites(/INSERT INTO \S*campaign_caps|ad_briefs\S* SET status = 'built'/, 0, Infinity);
    await run(p);
    await clearCampaignSet(w.rt(), { proposalId: p.id, userId: OWNER });
    broken.stop();
    await sweepProposals(w.rt(undefined, LATER));
    expect(await getCampaignCap(w.ctx, COMPANY, "meta", made[0]!)).toBeNull();
    expect(await getBrief(w.ctx, COMPANY, p.briefId)).toMatchObject({ status: "built", campaign_external_id: made[0] });
  });

  it.each(["executing", "failed"])("one %s set that always throws does not stop the sweep of the others", async (status) => {
    const ids: string[] = [];
    at(-1, {});
    const broken = breakWrites(LINK, 0, Infinity);
    for (const title of ["Spring kitchens", "Summer kitchens"]) {
      const p = await approvedSet(title);
      await run(p);
      ids.push(p.id);
    }
    await w.ctx.db.execute(`UPDATE ${table(w.ctx, "proposals")} SET status = $1, updated_at = $2`, [status, NOW.toISOString()]);
    // Whichever comes first keeps throwing; the other one can be written.
    broken.stop();
    vi.restoreAllMocks();
    const order = (await w.ctx.db.query<{ id: string }>(`SELECT id FROM ${table(w.ctx, "proposals")} ORDER BY created_at ${status === "executing" ? "DESC" : "ASC"}`)).map((r) => r.id);
    expect([...order].sort()).toEqual([...ids].sort());
    const stuck = breakWrites(LINK, 0, Infinity, (params) => !!params?.includes(order[0]));
    const swept = await sweepProposals(w.rt(undefined, LATER));
    expect(stuck.hits).toBeGreaterThan(0);
    expect(swept.interrupted).toBe(status === "executing" ? 1 : 0);
    expect((await row(order[1]!)).status).toBe("failed");
    expect((await row(order[0]!)).status).toBe(status);
    const briefs = await w.ctx.db.query<{ proposal_id: string; status: string }>(`SELECT proposal_id, status FROM ${table(w.ctx, "ad_briefs")}`);
    expect(Object.fromEntries(briefs.map((b) => [b.proposal_id, b.status]))).toEqual({ [order[0]!]: "proposed", [order[1]!]: "built" });
  });

  it("an error Meta calls passing leaves the step in doubt, a plain no does not", async () => {
    const p = await approvedSet();
    at(1, { before: async () => { throw new ProviderError("Unknown error", { status: 400, code: "1", retryable: true }); } });
    await run(p);
    expect((await state(p.id)).step).toBe("Create the ad set (paused)");
  });

  it("a resume approved before its set turned out wrong is refused when run", async () => {
    const p = await approvedSet();
    at(-1, {});
    await run(p);
    await syncIn(made[0]!);
    const { proposalId } = await askResume(made[0]!);
    const approvalId = await approve(proposalId);
    await w.ctx.db.execute(`UPDATE ${table(w.ctx, "proposals")} SET status = 'failed', execution = execution || '{"verified": false}'::jsonb WHERE id = $1`, [p.id]);
    const status = vi.spyOn(w.mock, "setCampaignStatus");
    expect(await code(run({ id: proposalId, approvalId }))).toBe("set_not_cleared");
    expect(status).not.toHaveBeenCalled();
    expect((await row(proposalId)).status).toBe("approved");
  });

  it("only the owner or an admin clears a set, and then it can be asked to resume", async () => {
    const p = await approvedSet();
    at(3, { before: async () => { throw new ProviderError("Meta said no", { status: 400 }); } });
    await run(p);
    await syncIn(made[0]!);
    for (const userId of [null, MEMBER]) await expect(clearCampaignSet(w.rt(), { proposalId: p.id, userId })).rejects.toThrow(AdsError);
    expect(await code(askResume(made[0]!))).toBe("set_not_cleared");
    await clearCampaignSet(w.rt(), { proposalId: p.id, userId: ADMIN, note: "Checked in Ads Manager" });
    expect(await state(p.id)).toMatchObject({ cleared: { by: `user:${ADMIN}` }, created: { campaignId: made[0] } });
    expect((await row(p.id)).status).toBe("failed");
    expect(await code(askResume(made[0]!))).toBe("ok");
  });

  it("the Briefs view shows a failed set with what was made, and offers the clear button to the owner or an admin only", async () => {
    const p = await approvedSet();
    at(3, { before: async () => { throw new ProviderError("Meta said no", { status: 400 }); } });
    await run(p);
    const seen = await briefPage(w.rt(), p.briefId, OWNER);
    expect(seen.canClear).toBe(true);
    expect(seen.failedSets).toMatchObject([{ proposalId: p.id, created: { campaignId: made[0] }, cleared: null }]);
    expect(seen.failedSets[0]!.errors.join(" ")).toContain("Meta said no");
    for (const userId of [MEMBER, null]) expect((await briefPage(w.rt(), p.briefId, userId)).canClear).toBe(false);
  });

  it("a set that is still running or went well cannot be cleared", async () => {
    const p = await approvedSet();
    at(-1, {});
    await expect(clearCampaignSet(w.rt(), { proposalId: p.id, userId: OWNER })).rejects.toThrow(AdsError);
    await run(p);
    await expect(clearCampaignSet(w.rt(), { proposalId: p.id, userId: OWNER })).rejects.toThrow(AdsError);
  });

  it("the brief is a draft again when the campaign was certainly not made", async () => {
    const p = await approvedSet();
    at(0, { before: async () => { throw new ProviderError("Meta said no", { status: 400 }); } });
    await run(p);
    expect(await getBrief(w.ctx, COMPANY, p.briefId)).toMatchObject({ status: "draft", proposal_id: null });
  });

  it.each<[string, (s: CampaignSetState) => void, RegExp]>([
    ["campaign budget", (s) => { s.campaign.dailyBudgetMinor = 20_000; }, /campaign's daily budget is [A-Z]{3} 200\.00, not [A-Z]{3} 100\.00/],
    ["ad set budget", (s) => { s.adSets[0]!.dailyBudgetMinor = 500; }, /has its own budget/],
    ["pixel", (s) => { s.adSets[0]!.pixelId = "9"; }, /pixel is 9, not 444555666/],
    ["event", (s) => { s.adSets[0]!.customEventType = "PURCHASE"; }, /event is PURCHASE, not LEAD/],
    ["end time", (s) => { s.adSets[0]!.endTime = "2026-10-30T23:59:59+0200"; }, /end time is 2026-10-30/],
    ["no end time", (s) => { s.adSets[0]!.endTime = null; }, /end time is not set/],
    ["campaign status", (s) => { s.campaign.status = "ACTIVE"; }, /the campaign is ACTIVE, not PAUSED/],
    ["ad set status", (s) => { s.adSets[0]!.status = "ACTIVE"; }, /ad set \S+ is ACTIVE, not PAUSED/],
    ["ad status", (s) => { s.ads[1]!.status = "ACTIVE"; }, /ad 2 is ACTIVE, not PAUSED/],
    ["body", (s) => { s.ads[0]!.body = "Other"; }, /ad 1's body is not the approved text/],
    ["headline", (s) => { s.ads[1]!.headline = null; }, /ad 2's headline is not the approved text/],
    ["missing ad", (s) => { s.ads.pop(); }, /ad 2 \(\S+\) is not in the campaign/],
    ["extra ad", (s) => { s.ads.push({ ...s.ads[0]!, externalId: "extra" }); }, /ad extra was not part of this change/],
  ])("a read-back with a wrong %s is named, fails the run and blocks a resume", async (_what, change, named) => {
    const p = await approvedSet();
    at(-1, {});
    const read = vi.mocked(w.mock.readCampaignSet);
    const real = read.getMockImplementation()!;
    read.mockImplementation(async (...args) => { const s = await real(...args); change(s); return s; });
    const out = await run(p);
    expect(out.status).toBe("failed");
    const after = await row(p.id);
    expect(after.status).toBe("failed");
    expect((await state(p.id)).mismatches).toEqual([expect.stringMatching(named)]);
    expect(after.error).toMatch(named);
    await syncIn(made[0]!);
    expect(await code(askResume(made[0]!))).toBe("set_not_cleared");
  });

  it("names every mismatch, not only the first", () => {
    const x = { dailyBudgetMinor: 1, pixelId: "p", event: "LEAD", endDate: "2026-10-29", ads: [{ body: "b", headline: "h" }] };
    const found: CampaignSetState = { campaign: { status: "ACTIVE", dailyBudgetMinor: 2, lifetimeBudgetMinor: null }, adSets: [], ads: [{ externalId: "a", status: "PAUSED", body: "b", headline: "z" }] };
    expect(compareSet(x as never, { campaignId: "c", adSetId: "s", ads: [{ name: "n", creativeId: "k", adId: "a" }] }, found, "ZAR")).toHaveLength(4);
  });
});

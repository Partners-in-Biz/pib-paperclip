import { describe, expect, it } from "vitest";
import { compactMeasure, MEASURE_REASONS_SHOWN } from "../src/measure.js";
import {
  agentMeasures,
  aggregateFromRow,
  AUTHOR_AGENT,
  BUDGET_MEANING,
  breakdowns,
  classifyModelTier,
  classifyReviewVerdict,
  COVERAGE_MIN_DONE,
  cycleHours,
  emptyAggregate,
  failRate,
  formatDuration,
  formatTokens,
  formatUsd,
  limitFailureChecks,
  percentile,
  reviewCoverage,
  reviewCoverageCheck,
  reviewPassRate,
  REVIEW_AGENT,
  SPEND_ANOMALY,
  spendChecks,
  splitAuthorsReviewers,
  summarizeFirstPassReviews,
  summarizeModelTiers,
  type DoneIssueReview,
} from "../src/measure-model.js";

describe("percentiles and formats", () => {
  it("interpolates and ignores junk", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([7], 0.9)).toBe(7);
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([10, 20, 30, 40, 50], 0.9)).toBe(46);
    expect(percentile([5, Number.NaN, 1], 0.5)).toBe(3);
    expect(percentile([1, 2, 3], 5)).toBe(3); // clamped
  });

  it("writes money, tokens and durations short", () => {
    expect(formatUsd(0.354)).toBe("$0.35");
    expect(formatUsd(12.4)).toBe("$12");
    expect(formatUsd(1204.3)).toBe("$1,204");
    expect(formatUsd(-3)).toBe("-$3.00");
    expect(formatTokens(812)).toBe("812");
    expect(formatTokens(340_000)).toBe("340k");
    expect(formatTokens(1_250_000)).toBe("1.3M");
    expect(formatDuration(null)).toBe("–");
    expect(formatDuration(45)).toBe("45 s");
    expect(formatDuration(600)).toBe("10 min");
    expect(formatDuration(15_120)).toBe("4.2 h");
  });
});

describe("aggregates", () => {
  it("reads a SQL row and treats missing numbers as 0", () => {
    const a = aggregateFromRow({ runs: "10", ok: "6", failed: "2", cancelled: "2", retries: "1", continuations: "3", limit_failures: "1", usd: "12.5", input_tokens: "100", output_tokens: "50", cached_tokens: "900", wall_sec: "600", p50_sec: "30.5", p90_sec: null, issues: "4" });
    expect(a).toMatchObject({ runs: 10, succeeded: 6, failed: 2, cancelled: 2, retries: 1, continuations: 3, limitFailures: 1, usd: 12.5, inputTokens: 100, outputTokens: 50, cachedInputTokens: 900, wallSec: 600, p50Sec: 30.5, p90Sec: null, issues: 4 });
    expect(aggregateFromRow({})).toEqual({ ...emptyAggregate(), p50Sec: null, p90Sec: null });
  });

  it("a failure rate counts verdicts only: cancelled runs are hand-overs, not failures", () => {
    expect(failRate({ succeeded: 6, failed: 2 })).toBe(0.25);
    expect(failRate({ succeeded: 0, failed: 0 })).toBeNull();
  });

  it("folds why runs did not succeed per agent, most common first", () => {
    const rows = [
      { agentId: "a", status: "cancelled", errorCode: "workspace_busy", count: 61 },
      { agentId: "a", status: "cancelled", errorCode: "issue_reassigned", count: 3 },
      { agentId: "a", status: "cancelled", errorCode: null, count: 2 },
      { agentId: "a", status: "failed", errorCode: "adapter_failed", count: 4 },
      { agentId: "a", status: "timed_out", errorCode: "timeout", count: 2 },
      { agentId: "b", status: "cancelled", errorCode: "workspace_busy", count: 9 },
    ];
    expect(breakdowns(rows, "a")).toEqual({
      cancellations: [{ reason: "workspace_busy", count: 61 }, { reason: "issue_reassigned", count: 3 }, { reason: "cancelled", count: 2 }],
      failures: [{ reason: "adapter_failed", count: 4 }, { reason: "timeout", count: 2 }],
    });
  });

  it("works out cost per done issue and runs per done issue, and leaves them null with nothing done", () => {
    const aggregates = new Map([
      ["dev", { ...emptyAggregate(), runs: 20, succeeded: 15, failed: 5, usd: 100 }],
      ["idle", { ...emptyAggregate(), runs: 3, usd: 2 }],
    ]);
    const list = agentMeasures({ aggregates, reasons: [], done: new Map([["dev", 4]]), names: new Map([["dev", "Developer"]]) });
    expect(list.map((m) => m.agentId)).toEqual(["dev", "idle"]); // costliest first
    expect(list[0]).toMatchObject({ name: "Developer", doneIssues: 4, usdPerDone: 25, runsPerDone: 5, failRate: 0.25 });
    expect(list[1]).toMatchObject({ name: null, doneIssues: 0, usdPerDone: null, runsPerDone: null, failRate: null });
  });
});

describe("review coverage (Q8-8)", () => {
  const row = (id: string, extra: Partial<DoneIssueReview> = {}): DoneIssueReview => ({ id, identifier: id.toUpperCase(), completedAt: "2026-10-01T10:00:00.000Z", policyApproved: false, reviewIssueId: null, reviewCreatedAt: null, reviewCompletedAt: null, ...extra });

  it("sorts agents into authors and reviewers by name or title, and always counts the Cockpit's own Reviewer", () => {
    expect(AUTHOR_AGENT.test("Senior Developer")).toBe(true);
    expect(AUTHOR_AGENT.test("Developer")).toBe(true);
    expect(AUTHOR_AGENT.test("Mac Builder")).toBe(false);
    expect(REVIEW_AGENT.test("Code Reviewer")).toBe(true);
    const split = splitAuthorsReviewers(
      [
        { id: "d1", name: "Developer" },
        { id: "d2", name: "Senior Developer" },
        { id: "r1", name: "Code Reviewer" },
        { id: "r2", name: "Quality", title: "Reviewer" },
        { id: "p", name: "Planner" },
        { id: "x", name: "Developer Reviewer" }, // both words: reviewing wins, it cannot mark its own work
      ],
      ["ops-reviewer"],
    );
    expect(split.authors).toEqual(["d1", "d2"]);
    expect(split.reviewers.sort()).toEqual(["ops-reviewer", "r1", "r2", "x"]);
  });

  it("counts reviewed by the issue's own review stage or a linked review, never twice", () => {
    const c = reviewCoverage([
      row("a", { policyApproved: true, reviewIssueId: "r1", reviewCreatedAt: "2026-10-01T10:00:00.000Z", reviewCompletedAt: "2026-10-01T12:00:00.000Z" }),
      row("b", { reviewIssueId: "r2", reviewCreatedAt: "2026-10-01T10:00:00.000Z", reviewCompletedAt: "2026-10-01T16:00:00.000Z" }),
      row("c"),
      row("d", { completedAt: "2026-10-02T10:00:00.000Z" }),
    ]);
    expect(c).toMatchObject({ done: 4, reviewed: 2, byPolicy: 1, byIssue: 1, coverage: 0.5 });
    expect(c.latencySamples).toBe(2);
    expect(c.latencyP50Hours).toBe(4);
    expect(c.latencyP90Hours).toBe(5.6);
    expect(c.unreviewed.map((u) => u.identifier)).toEqual(["D", "C"]); // newest first
    expect(c.rule).toContain("Coverage = reviewed / done");
  });

  it("has no coverage with nothing done, and an open review adds no latency", () => {
    expect(reviewCoverage([]).coverage).toBeNull();
    const c = reviewCoverage([row("a", { reviewIssueId: "r", reviewCreatedAt: "2026-10-01T10:00:00.000Z", reviewCompletedAt: null })]);
    expect(c.reviewed).toBe(1);
    expect(c.latencySamples).toBe(0);
    expect(c.latencyP50Hours).toBeNull();
  });

  it("reads review_pass_rate as the coverage in percent, null with nothing done (not 0)", () => {
    const c = reviewCoverage([row("a", { policyApproved: true }), row("b", { reviewIssueId: "r2" }), row("c"), row("d")]);
    expect(reviewPassRate(c)).toBe(c.coverage! * 100);
    expect(reviewPassRate(c)).toBe(50);
    expect(reviewPassRate(reviewCoverage([]))).toBeNull();
    expect(reviewPassRate(null)).toBeNull();
    expect(reviewPassRate(reviewCoverage([row("a")]))).toBe(0); // done but none reviewed is a real 0
  });

  it("warns below 70% over enough work, names the rule, and says nothing about a thin sample", () => {
    const many = (reviewed: number, total: number) => reviewCoverage(Array.from({ length: total }, (_, i) => row(`i${i}`, i < reviewed ? { policyApproved: true } : {})));
    const check = reviewCoverageCheck(many(3, 12))!;
    expect(check).toMatchObject({ key: "review:coverage", status: "warn" });
    expect(check.title).toBe("Only 25% of finished code work was reviewed");
    expect(check.detail).toContain("3 of 12");
    expect(check.fix).toContain("Coverage = reviewed / done");
    expect(reviewCoverageCheck(many(9, 12))).toBeNull();
    expect(reviewCoverageCheck(many(0, COVERAGE_MIN_DONE - 1))).toBeNull();
  });
});

describe("notional spend alerts (Q9-12)", () => {
  const quiet = { usd24h: 10, usd7d: 70, usdBaseline7d: 70, daysWithData: 8 };

  it("is quiet at the usual level and with no caps", () => {
    expect(spendChecks(quiet)).toEqual([]);
  });

  it("alerts at the daily and weekly caps from the settings, and turns red at one and a half times", () => {
    const daily = spendChecks({ ...quiet, usd24h: 120 }, { dailyUsd: 100 });
    expect(daily.map((c) => [c.key, c.status])).toContainEqual(["spend:daily-cap", "warn"]);
    expect(daily.find((c) => c.key === "spend:daily-cap")!.detail).toContain(BUDGET_MEANING);
    expect(spendChecks({ ...quiet, usd24h: 160 }, { dailyUsd: 100 }).find((c) => c.key === "spend:daily-cap")!.status).toBe("bad");
    expect(spendChecks({ ...quiet, usd7d: 600 }, { weeklyUsd: 500 }).map((c) => c.key)).toContain("spend:weekly-cap");
    expect(spendChecks({ ...quiet, usd24h: 99 }, { dailyUsd: 100 }).map((c) => c.key)).not.toContain("spend:daily-cap");
    expect(spendChecks({ ...quiet, usd24h: 5000 }, { dailyUsd: 0, weeklyUsd: null }).map((c) => c.key)).not.toContain("spend:daily-cap");
  });

  it("flags a day at more than twice the usual, but only with history and a real amount", () => {
    const burst = { usd24h: 200, usd7d: 270, usdBaseline7d: 70, daysWithData: 8 }; // usual 10 a day
    expect(spendChecks(burst).map((c) => c.key)).toEqual(["spend:anomaly"]);
    expect(spendChecks(burst)[0]!.title).toBe("Notional AI spend is 20 times the usual");
    expect(spendChecks({ ...burst, daysWithData: SPEND_ANOMALY.minDays - 1 })).toEqual([]); // not enough history to know what usual is
    expect(spendChecks({ ...burst, usd24h: 20 })).toEqual([]); // under the amount that matters
    expect(spendChecks({ ...burst, usd24h: 24 })).toEqual([]); // 2.4 times, but under the 25 dollar floor
    expect(spendChecks({ ...burst, usd24h: 25 }).map((c) => c.key)).toEqual(["spend:anomaly"]);
  });

  it("does not divide by an empty baseline", () => {
    expect(spendChecks({ usd24h: 400, usd7d: 400, usdBaseline7d: 0, daysWithData: 8 })).toEqual([]);
  });
});

describe("limit failures", () => {
  const names = new Map([["a", "SEO Specialist"]]);

  it("says nothing for a few, and goes red for a burst: the subscription limit takes every agent down", () => {
    expect(limitFailureChecks({ total: 4, byAgent: [{ agentId: "a", count: 4 }], since: null }, names, 24)).toEqual([]);
    const [check] = limitFailureChecks({ total: 69, byAgent: [{ agentId: "a", count: 60 }, { agentId: "z", count: 9 }], since: "2026-09-28T07:00:00.000Z" }, names, 24);
    expect(check).toMatchObject({ key: "limit-failures", status: "bad", since: "2026-09-28T07:00:00.000Z" });
    expect(check!.title).toBe("69 runs failed on the subscription limit in 24 hours");
    expect(check!.detail).toContain("SEO Specialist (60), an agent (9)");
    expect(check!.fix).toContain("Do not retry");
  });
});

describe("the compact measures the brief carries for every agent that ran", () => {
  const base = () => ({ ...emptyAggregate(), agentId: "a1", name: null, doneIssues: 0, usdPerDone: null, runsPerDone: null, failRate: null, cancellations: [], failures: [] });

  it("leaves out what is zero, empty or unknown, so 28 agents do not cost the Operator thousands of tokens of nothing", () => {
    const quiet = compactMeasure({ ...base(), runs: 3, succeeded: 3, usd: 1.234, inputTokens: 1000, outputTokens: 50, cachedInputTokens: 9000, wallSec: 720, p50Sec: 100, p90Sec: 200 }, 24);
    expect(quiet).toEqual({ windowHours: 24, notionalUsd: 1.23, tokens: { input: 1000, output: 50, cached: 9000 }, runSec: { typical: 100, slowest: 200 }, wallHours: 0.2, doneIssues: 0 });
    for (const field of ["retries", "continuations", "limitFailures", "cancellations", "failures", "usdPerDone", "runsPerDone", "failRate"]) expect(quiet).not.toHaveProperty(field);
  });

  it("keeps what is there, and lists three reasons at most", () => {
    const reasons = ["a", "b", "c", "d", "e"].map((reason, i) => ({ reason, count: 5 - i }));
    const busy = compactMeasure({ ...base(), runs: 10, failed: 5, retries: 2, continuations: 1, limitFailures: 1, usd: 9, doneIssues: 2, usdPerDone: 4.5, runsPerDone: 5, failRate: 0.5, cancellations: reasons, failures: reasons }, 168);
    expect(busy).toMatchObject({ windowHours: 168, retries: 2, continuations: 1, limitFailures: 1, usdPerDone: 4.5, runsPerDone: 5, failRate: 0.5, doneIssues: 2 });
    expect(busy.failures).toEqual(reasons.slice(0, MEASURE_REASONS_SHOWN));
    expect(busy.cancellations).toHaveLength(3);
  });
});

describe("cycle hours", () => {
  const at = (created: string, completed: string | null) => ({ createdAt: created, completedAt: completed });

  it("is the median of created to done, in hours", () => {
    // 2h, 4h, 30h, 6h -> sorted 2, 4, 6, 30 -> p50 5
    expect(
      cycleHours([
        at("2026-10-01T10:00:00.000Z", "2026-10-01T12:00:00.000Z"),
        at("2026-10-01T10:00:00.000Z", "2026-10-01T14:00:00.000Z"),
        at("2026-10-01T10:00:00.000Z", "2026-10-02T16:00:00.000Z"),
        at("2026-10-01T10:00:00.000Z", "2026-10-01T16:00:00.000Z"),
      ]),
    ).toBe(5);
    expect(cycleHours([at("2026-10-01T10:00:00.000Z", "2026-10-01T13:00:00.000Z"), at("2026-10-01T10:00:00.000Z", "2026-10-01T19:00:00.000Z"), at("2026-10-01T10:00:00.000Z", "2026-10-03T10:00:00.000Z")])).toBe(9);
  });

  it("returns null, not 0, for an empty set or rows that cannot be timed", () => {
    expect(cycleHours([])).toBeNull();
    expect(cycleHours([at("2026-10-01T10:00:00.000Z", null), { createdAt: null, completedAt: "2026-10-01T10:00:00.000Z" }, at("2026-10-02T10:00:00.000Z", "2026-10-01T10:00:00.000Z")])).toBeNull();
  });

  it("skips untimed rows and keeps a real zero", () => {
    expect(cycleHours([at("2026-10-01T10:00:00.000Z", null), at("2026-10-01T10:00:00.000Z", "2026-10-01T10:00:00.000Z")])).toBe(0);
  });
});

describe("model fallback, first-pass approval and model-tier telemetry (PAR-15472)", () => {
  it("classifies model tiers cleanly without false OpenAI substring matches", () => {
    expect(classifyModelTier("claude-opus-5-5")).toBe("opus");
    expect(classifyModelTier("claude-sonnet-5-5")).toBe("sonnet");
    expect(classifyModelTier("claude-haiku-5-5")).toBe("haiku");
    expect(classifyModelTier("claude-fable-5-2")).toBe("fable");
    expect(classifyModelTier("tencent/hy4-flash:free")).toBe("free");
    expect(classifyModelTier("gemini-3.5-flash-lite")).toBe("gemini");
    expect(classifyModelTier("openai/o3-mini")).toBe("openai");
    expect(classifyModelTier("o1")).toBe("openai");
    expect(classifyModelTier("custom-pro1-model")).toBe("custom-pro1-model");
    expect(classifyModelTier(null)).toBe("unspecified");
  });

  it("classifies real reviewer contract first-line markers and ignores hostile prose", () => {
    expect(classifyReviewVerdict("CHANGES NEEDED: missing test on edge case")).toBe("rework");
    expect(classifyReviewVerdict("Changes requested: exact findings")).toBe("rework");
    expect(classifyReviewVerdict("REQUEST_CHANGES: missing test")).toBe("rework");
    expect(classifyReviewVerdict("FAIL: visual gate failed")).toBe("rework");
    expect(classifyReviewVerdict("DOGFOOD: FAIL (404 on asset)")).toBe("rework");
    expect(classifyReviewVerdict("PASS: verified; no FAIL findings, CI not failing")).toBe("pass");
    expect(classifyReviewVerdict("DOGFOOD: PASS — all checks green")).toBe("pass");
    expect(classifyReviewVerdict("Approved: ready to merge")).toBe("pass");
    expect(classifyReviewVerdict("\n\n  PASS — clean diff\nNotes mentioning FAIL cases")).toBe("pass");
    // Neutral / hostile prose containing verdict words mid-sentence MUST return null
    expect(classifyReviewVerdict("Picking this up now; will check that the tests pass and report.")).toBeNull();
    expect(classifyReviewVerdict("Review started. If CI will fail I will say so.")).toBeNull();
    expect(classifyReviewVerdict("Looks interesting, checking the diff now.")).toBeNull();
  });

  it("computes first-pass approval rate from each issue's chronologically first verdict", () => {
    const summary = summarizeFirstPassReviews(
      [
        // Issue 1: neutral note mentioning 'pass' first, then real PASS: marker -> first-pass approved
        { issueId: "i1", authorAgentId: "dev1", reviewerAgentId: "rev1", createdAt: "2026-11-28T10:00:00Z", body: "Picking this up now; will check that the tests pass and report." },
        { issueId: "i1", authorAgentId: "dev1", reviewerAgentId: "rev1", createdAt: "2026-11-28T10:05:00Z", body: "PASS: verified; no FAIL findings" },
        // Issue 2: CHANGES NEEDED first, later PASS -> counts as rework (not first-pass)
        { issueId: "i2", authorAgentId: "dev1", reviewerAgentId: "rev1", createdAt: "2026-11-28T12:00:00Z", body: "PASS: after fix" },
        { issueId: "i2", authorAgentId: "dev1", reviewerAgentId: "rev1", createdAt: "2026-11-28T11:00:00Z", body: "CHANGES NEEDED: fix edge case" },
        // Issue 3: Approved on first try by rev2 for dev2
        { issueId: "i3", authorAgentId: "dev2", reviewerAgentId: "rev2", createdAt: "2026-11-28T13:00:00Z", body: "Approved: looks good" },
      ],
      new Map([["rev1", "Code Reviewer"], ["rev2", "Reviewer"]]),
    );
    expect(summary).toMatchObject({ reviewed: 3, firstPassApproved: 2, rework: 1, rate: 0.667 });
    expect(summary.byAuthor.dev1).toEqual({ reviewed: 2, firstPassApproved: 1, rework: 1, rate: 0.5 });
    expect(summary.byAuthor.dev2).toEqual({ reviewed: 1, firstPassApproved: 1, rework: 0, rate: 1 });
    expect(summary.byReviewer).toEqual([
      { reviewerAgentId: "rev1", name: "Code Reviewer", reviewed: 2, firstPassApproved: 1, rework: 1, rate: 0.5 },
      { reviewerAgentId: "rev2", name: "Reviewer", reviewed: 1, firstPassApproved: 1, rework: 0, rate: 1 },
    ]);
  });

  it("rolls up fallback turns, runs per done, and first-pass approval rate per model tier", () => {
    const models = new Map<string, string | null>([
      ["dev1", "claude-sonnet-5-5"],
      ["dev2", "claude-sonnet-5-5"],
      ["lead", "claude-opus-5-5"],
    ]);
    const list = agentMeasures({
      aggregates: new Map([
        ["dev1", { ...emptyAggregate(), runs: 10, succeeded: 8, failed: 2, modelFallbacks: 1, usd: 20 }],
        ["dev2", { ...emptyAggregate(), runs: 6, succeeded: 6, failed: 0, modelFallbacks: 0, usd: 10 }],
        ["lead", { ...emptyAggregate(), runs: 4, succeeded: 4, failed: 0, modelFallbacks: 3, usd: 40 }],
      ]),
      reasons: [],
      done: new Map([["dev1", 2], ["dev2", 2], ["lead", 1]]),
      names: new Map([["dev1", "Dev 1"], ["dev2", "Dev 2"], ["lead", "Lead"]]),
      models,
      firstPassByAuthor: new Map([
        ["dev1", { reviewed: 2, firstPassApproved: 1, rework: 1, rate: 0.5 }],
        ["dev2", { reviewed: 2, firstPassApproved: 2, rework: 0, rate: 1 }],
      ]),
    });
    const tiers = summarizeModelTiers(list, models);
    expect(tiers).toEqual([
      {
        tier: "opus",
        models: ["claude-opus-5-5"],
        seats: 1,
        runs: 4,
        failed: 0,
        modelFallbacks: 3,
        notionalUsd: 40,
        doneIssues: 1,
        runsPerDone: 4,
        usdPerDone: 40,
        failRate: 0,
        firstPassReview: { reviewed: 0, firstPassApproved: 0, rework: 0, rate: null },
      },
      {
        tier: "sonnet",
        models: ["claude-sonnet-5-5"],
        seats: 2,
        runs: 16,
        failed: 2,
        modelFallbacks: 1,
        notionalUsd: 30,
        doneIssues: 4,
        runsPerDone: 4,
        usdPerDone: 7.5,
        failRate: 0.125,
        firstPassReview: { reviewed: 4, firstPassApproved: 3, rework: 1, rate: 0.75 },
      },
    ]);
    const compact = compactMeasure(list.find((a) => a.agentId === "dev1")!, 168);
    expect(compact).toMatchObject({
      model: "claude-sonnet-5-5",
      modelTier: "sonnet",
      modelFallbacks: 1,
      firstPassReview: { reviewed: 2, firstPassApproved: 1, rework: 1, rate: 0.5 },
    });
  });
});

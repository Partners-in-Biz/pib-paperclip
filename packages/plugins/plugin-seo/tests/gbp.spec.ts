/**
 * PAR-16197 T5a: the pure Google Business Profile rules (engine/gbp.ts), the new week-1 plan keys and their queue order.
 */
import { describe, expect, it } from "vitest";
import { CITATION_TARGET, citationFinding, citationsApply } from "../src/engine/citations.js";
import { genericCategory, replySla, velocity, weakestProfile, websiteUrlCheck, type ProfileStat, type Velocity } from "../src/engine/gbp.js";
import { inPlanOrder, planOrder } from "../src/service/tasks.js";
import { LOCAL_SOURCES, PLANS, PROFESSIONAL_SOURCES, SA_DIRECTORY_SEEDS } from "../src/templates/plans.js";
import { PLAYBOOKS } from "../src/templates/playbooks.js";
import { SEO_TOOL_DECLARATIONS } from "../src/tools.js";

describe("genericCategory", () => {
  it("flags the deny-listed categories in any case and spacing, and suggests from the services", () => {
    for (const c of ["Law firm", "Lawyer", "Attorney", "Legal services", "Beauty salon", "Lodging", "Store", "  LAW   firm "]) {
      expect(genericCategory(c, []), c).not.toBeNull();
    }
    const r = genericCategory("Lawyer", ["Conveyancing", "Family law", "Conveyancing", "Wills", "Estates"])!;
    expect(r.suggestions).toEqual(["Conveyancing", "Family law", "Wills"]);
    expect(r.finding).toContain('"Lawyer" is generic');
    expect(r.finding).toContain('"Family law"');
    expect(genericCategory("Store")!.finding).toContain("most specific category");
  });

  it("passes a specific category, and says nothing when none was recorded", () => {
    expect(genericCategory("Divorce lawyer", ["Family law"])).toBeNull();
    expect(genericCategory("Guest house", [])).toBeNull();
    expect(genericCategory(null)).toBeNull();
    expect(genericCategory("  ")).toBeNull();
  });
});

describe("websiteUrlCheck", () => {
  const site = "https://www.acme.co.za";
  it("wants a location page, not the home page, when there are several locations or city pages", () => {
    expect(websiteUrlCheck({ websiteUrl: "https://acme.co.za/", siteUrl: site, multiLocation: true })).toMatch(/home page/);
    expect(websiteUrlCheck({ websiteUrl: "acme.co.za", siteUrl: site, multiLocation: true })).toMatch(/home page/);
    expect(websiteUrlCheck({ websiteUrl: "https://acme.co.za/sandton/", siteUrl: site, multiLocation: true })).toBeNull();
  });
  it("accepts the home page for a single location", () => {
    expect(websiteUrlCheck({ websiteUrl: "https://acme.co.za/", siteUrl: site, multiLocation: false })).toBeNull();
  });
  it("flags a missing, invalid or off-site link", () => {
    expect(websiteUrlCheck({ websiteUrl: null, siteUrl: site, multiLocation: false })).toMatch(/no website link/);
    expect(websiteUrlCheck({ websiteUrl: "http://", siteUrl: site, multiLocation: false })).toMatch(/not a valid URL/);
    expect(websiteUrlCheck({ websiteUrl: "https://facebook.com/acme", siteUrl: site, multiLocation: false })).toMatch(/facebook\.com, not to the sprint's site/);
  });
});

describe("velocity", () => {
  const s = (recordedOn: string, reviewsTotal: number | null) => ({ recordedOn, reviewsTotal });
  it("is the newest count minus the one nearest the given days before it", () => {
    const v = velocity([s("2026-09-01", 10), s("2026-10-02", 14), s("2026-10-20", 17), s("2026-11-01", 21)], 30);
    expect(v).toEqual({ enough: true, gained: 7, fromOn: "2026-10-02", toOn: "2026-11-01", spanDays: 30, days: 30 });
    // The input order does not matter; 90 days takes the oldest.
    expect(velocity([s("2026-11-01", 21), s("2026-08-03", 4), s("2026-10-02", 14)], 90)).toMatchObject({ enough: true, gained: 17, fromOn: "2026-08-03" });
  });

  it("a tie takes the older snapshot; counts without a number are skipped", () => {
    expect(velocity([s("2026-10-01", 10), s("2026-10-03", 12), s("2026-11-01", 20)], 30)).toMatchObject({ fromOn: "2026-10-01", gained: 10 });
    expect(velocity([s("2026-10-02", null), s("2026-09-20", 8), s("2026-11-01", 20)], 30)).toMatchObject({ fromOn: "2026-09-20", gained: 12 });
  });

  it("says not enough history under days - 5, and with one count or none", () => {
    expect(velocity([s("2026-10-08", 10), s("2026-11-01", 20)], 30)).toMatchObject({ enough: false });
    expect((velocity([s("2026-10-08", 10), s("2026-11-01", 20)], 30) as { reason: string }).reason).toMatch(/^Not enough history/);
    // Exactly days - 5 apart is enough.
    expect(velocity([s("2026-10-07", 10), s("2026-11-01", 20)], 30)).toMatchObject({ enough: true, spanDays: 25 });
    expect(velocity([s("2026-11-01", 20)], 30)).toMatchObject({ enough: false });
    expect(velocity([], 30)).toMatchObject({ enough: false, reason: "No review count recorded yet." });
    expect(velocity([s("2026-11-01", 20), s("2026-11-01", 18)], 30)).toMatchObject({ enough: false });
  });
});

describe("replySla", () => {
  it("is a finding only when reviews wait more than 48 hours", () => {
    expect(replySla({ unrepliedOver48h: 0 })).toBeNull();
    expect(replySla({ unrepliedOver48h: null })).toBeNull();
    expect(replySla({ unrepliedOver48h: 1 })).toMatch(/^1 review has waited more than 48 hours/);
    expect(replySla({ unrepliedOver48h: 3 })).toMatch(/^3 reviews have waited/);
  });
});

describe("week-1 Map Pack plan keys", () => {
  const keys = (type: keyof typeof PLANS) => PLANS[type].tasks.map((t) => t.templateKey);

  it("local and professional get w1-gbp-complete and w1-review-engine in week 1; ecommerce keeps w6-reviews", () => {
    for (const type of ["local", "professional"] as const) {
      const tasks = PLANS[type].tasks;
      expect(tasks.find((t) => t.templateKey === "w1-gbp-complete"), type).toMatchObject({ week: 1, taskType: "gbp-complete" });
      expect(tasks.find((t) => t.templateKey === "w1-review-engine"), type).toMatchObject({ week: 1, taskType: "review-requests", autopilotEligible: false });
      for (const old of ["w4-gbp-complete", "w6-reviews"]) expect(keys(type), `${type} ${old}`).not.toContain(old);
    }
    expect(keys("ecommerce")).toContain("w6-reviews");
    for (const n of ["w1-gbp-complete", "w1-review-engine"]) {
      expect(keys("ecommerce")).not.toContain(n);
      expect(keys("saas")).not.toContain(n);
    }
  });

  it("the old keys keep their playbooks; the new ones record and check the profile", () => {
    expect(PLAYBOOKS["w4-gbp-complete"]!.steps[1]).toMatch(/^There is no API/);
    expect(PLAYBOOKS["w6-reviews"]!.goal).toMatch(/^A steady flow of genuine Google reviews: happy customers/);
    const tools = new Set(SEO_TOOL_DECLARATIONS.map((t) => t.name));
    for (const key of ["w1-gbp-complete", "w1-review-engine"]) {
      const pb = PLAYBOOKS[key]!;
      expect(pb.tools, key).toEqual(expect.arrayContaining(["record-gbp-snapshot", "gbp-check"]));
      for (const tool of pb.tools.filter((x) => !x.includes(":"))) expect(tools.has(tool), `${key} ${tool}`).toBe(true);
    }
    expect(PLAYBOOKS["w1-review-engine"]!.steps.join(" ")).toMatch(/48 hours/);
  });

  it("open after the week-1 technical checks, GBP before reviews, as the plan lists them", () => {
    const at = (key: string) => planOrder({ templateKey: key });
    expect(at("w1-gbp-complete")).toBeGreaterThan(at("w1-noindex"));
    expect(at("w1-review-engine")).toBeGreaterThan(at("w1-gbp-complete"));
    expect(at("w1-review-engine")).toBeLessThan(at("w2-keyword-discover"));
    const task = (templateKey: string) => ({ templateKey, createdAt: "2026-12-01T00:00:00Z", title: templateKey });
    const week1 = PLANS.local.tasks.filter((t) => t.week === 1).map((t) => t.templateKey);
    expect(inPlanOrder([...week1].reverse().map(task)).map((t) => t.templateKey)).toEqual(week1);
  });
});

const has = (gained: number, days = 30): Velocity => ({ enough: true, gained, fromOn: "2026-11-07", toOn: "2026-12-07", spanDays: days, days });
const none = (days = 30): Velocity => ({ enough: false, reason: "Not enough history", days });
const stat = (location: string, reviewsTotal: number | null, rating: number | null, velocity30: Velocity, velocity90?: Velocity): ProfileStat => ({ location, reviewsTotal, rating, velocity30, ...(velocity90 ? { velocity90 } : {}) });

describe("weakestProfile (T5b)", () => {
  it("is null without a profile", () => {
    expect(weakestProfile([])).toBeNull();
  });

  it("with 30 days of history on every profile: the fewest new reviews wins, whatever the totals", () => {
    const w = weakestProfile([stat("main", 400, 4.8, has(9)), stat("sandton", 20, 3.9, has(3)), stat("pretoria", 5, 3.0, has(7))])!;
    expect(w).toMatchObject({ location: "sandton", basis: "velocity" });
    expect(w.why).toContain("gained 3 new reviews in the last 30 days");
    expect(w.why).toContain("the fewest of 3 locations");
  });

  it("a velocity tie falls to the lowest total, then the lowest rating, then the name", () => {
    expect(weakestProfile([stat("a", 50, 4.5, has(2)), stat("b", 30, 4.9, has(2))])!.location).toBe("b");
    expect(weakestProfile([stat("a", 30, 4.5, has(2)), stat("b", 30, 4.1, has(2))])!.location).toBe("b");
    expect(weakestProfile([stat("b", 30, 4.1, has(2)), stat("a", 30, 4.1, has(2))])!.location).toBe("a");
  });

  it("under 25 days of history on any profile: lowest reviews_total, then lowest rating (the absolute fallback)", () => {
    // sandton has the best velocity number but main has no history: velocity is not comparable, so totals decide.
    const w = weakestProfile([stat("main", 12, 4.0, none()), stat("sandton", 8, 4.7, has(1)), stat("pretoria", 8, 4.2, none())])!;
    expect(w).toMatchObject({ location: "pretoria", basis: "absolute" });
    expect(w.why).toContain("not yet 25 days of review history");
    expect(w.why).toContain("It has 8 reviews, rating 4.2");
  });

  it("an unrecorded count or rating ranks last, never as the weakest", () => {
    expect(weakestProfile([stat("a", null, null, none()), stat("b", 40, 4.9, none())])!.location).toBe("b");
    expect(weakestProfile([stat("a", 10, null, none()), stat("b", 10, 4.9, none())])!.location).toBe("b");
    expect(weakestProfile([stat("a", null, null, none())])!.location).toBe("a");
  });

  it("shows the 90-day velocity once it exists, and not before", () => {
    const withNinety = weakestProfile([stat("main", 30, 4.5, has(2), has(9, 90))])!;
    expect(withNinety.why).toContain("Over 90 days: 9 new reviews.");
    expect(weakestProfile([stat("main", 30, 4.5, has(2), none(90))])!.why).not.toContain("90 days");
    expect(weakestProfile([stat("main", 30, 4.5, none(), has(1, 90))])!.why).toContain("Over 90 days: 1 new review.");
  });
});

describe("the citation target (T5b)", () => {
  it("applies from week 9 on v5 sprints only", () => {
    expect(citationsApply({ templateVersion: 5 }, 8)).toBe(false);
    expect(citationsApply({ templateVersion: 5 }, 9)).toBe(true);
    expect(citationsApply({ templateVersion: 6 }, 13)).toBe(true);
    expect(citationsApply({ templateVersion: 4 }, 13)).toBe(false);
  });

  it("a finding below 80, none at 80", () => {
    expect(CITATION_TARGET).toBe(80);
    expect(citationFinding(79)).toBe("79 of 80 citation and directory listings are live (the target from week 9). Submit the not-started directories on the Backlinks tab, then mark each live once it shows.");
    expect(citationFinding(0)).toContain("0 of 80");
    expect(citationFinding(80)).toBeNull();
    expect(citationFinding(120)).toBeNull();
  });
});

describe("the SA directory seeds (T5b)", () => {
  it("has at least 25 free SA directories, each domain once, none a duplicate of a plan's own seed", () => {
    expect(SA_DIRECTORY_SEEDS.length).toBeGreaterThanOrEqual(25);
    const domains = SA_DIRECTORY_SEEDS.map((s) => s.domain);
    expect(new Set(domains).size).toBe(domains.length);
    for (const plan of [LOCAL_SOURCES, PROFESSIONAL_SOURCES]) {
      const all = plan.map((s) => s.domain);
      expect(new Set(all).size, "no domain twice in a plan").toBe(all.length);
      for (const seed of SA_DIRECTORY_SEEDS) expect(all).toContain(seed.domain);
    }
    for (const seed of SA_DIRECTORY_SEEDS) expect(seed.domain).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
  });
});

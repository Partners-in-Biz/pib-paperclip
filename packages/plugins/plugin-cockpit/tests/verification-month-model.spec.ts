import { describe, expect, it } from "vitest";
import {
  classifySeat,
  isRevertTitle,
  mergedQuery,
  monthBounds,
  parseGithubRepo,
  pickProjectRepo,
  previousMonth,
  renderReport,
  revertQuery,
  revertRate,
  searchUrl,
  spendBuckets,
  type RepoRow,
} from "../src/verification-month-model.js";

const NOW = new Date("2026-12-06T10:00:00Z");

describe("month bounds", () => {
  it("gives the UTC bounds of a closed month", () => {
    expect(monthBounds("2026-11", NOW)).toEqual({
      month: "2026-11",
      start: "2026-11-01T00:00:00.000Z",
      end: "2026-12-01T00:00:00.000Z",
      rangeFrom: "2026-11-01T00:00:00Z",
      rangeTo: "2026-11-30T23:59:59Z",
    });
  });

  it("rolls December to the next January", () => {
    const b = monthBounds("2026-12", new Date("2027-01-03T00:00:00Z"));
    expect(b.end).toBe("2027-01-01T00:00:00.000Z");
    expect(b.rangeTo).toBe("2026-12-31T23:59:59Z");
    expect(previousMonth(new Date("2027-01-01T05:00:00Z"))).toBe("2026-12");
    expect(previousMonth(new Date("2026-12-01T05:00:00Z"))).toBe("2026-11");
  });

  it("handles a leap February", () => {
    expect(monthBounds("2028-02", new Date("2028-03-02T00:00:00Z")).rangeTo).toBe("2028-02-29T23:59:59Z");
  });

  it("refuses the current month, a future month and a bad value", () => {
    expect(() => monthBounds("2026-12", NOW)).toThrow("not over yet");
    expect(() => monthBounds("2027-01", NOW)).toThrow("not over yet");
    for (const bad of ["2026-13", "2026-1", "26-11", "", "2026-11-01"]) expect(() => monthBounds(bad, NOW)).toThrow("Month must look like");
  });
});

describe("repo", () => {
  it("normalises GitHub URLs", () => {
    for (const url of ["https://github.com/Partners-in-Biz/pib-paperclip", "https://github.com/Partners-in-Biz/pib-paperclip.git", "https://github.com/Partners-in-Biz/pib-paperclip/", "https://www.github.com/Partners-in-Biz/pib-paperclip.git/", "git@github.com:Partners-in-Biz/pib-paperclip.git", "ssh://git@github.com/Partners-in-Biz/pib-paperclip.git", "https://user:ghp_secret@github.com/Partners-in-Biz/pib-paperclip.git", "HTTPS://GITHUB.COM/partners-in-biz/PIB-PAPERCLIP"]) {
      const r = parseGithubRepo(url);
      expect(r?.key).toBe("partners-in-biz/pib-paperclip");
    }
    expect(parseGithubRepo("https://github.com/Partners-in-Biz/pib-paperclip.git")?.slug).toBe("Partners-in-Biz/pib-paperclip");
  });

  it("never carries userinfo or the raw URL into the result", () => {
    expect(JSON.stringify(parseGithubRepo("https://user:ghp_secret@github.com/o/r.git"))).not.toMatch(/ghp_secret|user/);
  });

  it("is null for other hosts, paths and junk", () => {
    for (const url of ["https://gitlab.com/o/r", "git@gitlab.com:o/r.git", "/srv/repos/x", "", null, undefined, "https://github.com/o", "https://github.com/o/r/tree/main", "https://github.com/o/../x"]) expect(parseGithubRepo(url as string)).toBeNull();
  });

  it("picks the primary workspace, else the oldest with a repo; a primary without a repo falls through", () => {
    const old = { repoUrl: "https://github.com/o/old", isPrimary: false, createdAt: "2026-01-01T00:00:00Z" };
    const newer = { repoUrl: "https://github.com/o/newer", isPrimary: false, createdAt: "2026-06-01T00:00:00Z" };
    const primary = { repoUrl: "https://github.com/o/primary", isPrimary: true, createdAt: "2026-09-01T00:00:00Z" };
    expect(pickProjectRepo([old, primary, newer])?.slug).toBe("o/primary");
    expect(pickProjectRepo([newer, old])?.slug).toBe("o/old");
    expect(pickProjectRepo([{ repoUrl: null, isPrimary: true, createdAt: "2026-01-01T00:00:00Z" }, newer, old])?.slug).toBe("o/old");
    expect(pickProjectRepo([{ repoUrl: "https://gitlab.com/o/x", isPrimary: true, createdAt: null }, newer])?.slug).toBe("o/newer");
    expect(pickProjectRepo([])).toBeNull();
  });
});

describe("seat classes", () => {
  const table: Array<[string, { role?: string; title?: string }, string]> = [
    ["Vera", { role: "qa", title: "Code Reviewer" }, "verify"],
    ["Toby", { role: "qa", title: "Dogfood Tester" }, "verify"],
    ["Quinn", { role: "qa", title: "Plan Reviewer" }, "verify"],
    ["Grace", { role: "qa", title: "Quality Lead" }, "verify"],
    ["reviewer without qa role", { role: "general", title: "Reviewer" }, "verify"],
    ["Ada", { role: "engineer", title: "Software Architect" }, "plan"],
    ["Noor", { role: "general", title: "Planner" }, "plan"],
    ["Sam", { role: "engineer", title: "Software Engineer" }, "build"],
    ["Leo", { role: "engineer", title: "Senior Software Engineer" }, "build"],
    ["Ren", { role: "devops", title: "DevOps Engineer" }, "build"],
    ["Marcus", { role: "engineer", title: "Head of Engineering" }, "other"],
    ["PiB", { role: "ceo", title: "Chief of Staff" }, "other"],
    ["CTO with engineer role", { role: "engineer", title: "CTO" }, "other"],
    ["content seat", { role: "general", title: "Content Writer" }, "other"],
    ["no role", {}, "other"],
  ];
  it.each(table)("%s -> %s", (_name, agent, expected) => {
    expect(classifySeat(agent)).toBe(expected);
  });

  it("puts an agent the company no longer lists in other", () => {
    expect(classifySeat(undefined)).toBe("other");
    expect(classifySeat(null)).toBe("other");
  });
});

describe("GitHub queries", () => {
  const b = monthBounds("2026-11", NOW);
  it("builds the pinned strings for 2026-11 and pib-paperclip", () => {
    expect(mergedQuery("Partners-in-Biz/pib-paperclip", b)).toBe("repo:Partners-in-Biz/pib-paperclip is:pr is:merged merged:2026-11-01T00:00:00Z..2026-11-30T23:59:59Z -head:development");
    expect(revertQuery("Partners-in-Biz/pib-paperclip", b)).toBe("repo:Partners-in-Biz/pib-paperclip is:pr is:merged merged:2026-11-01T00:00:00Z..2026-11-30T23:59:59Z revert in:title");
  });

  it("encodes the query with URLSearchParams", () => {
    expect(searchUrl(mergedQuery("Partners-in-Biz/pib-paperclip", b))).toBe(
      "https://api.github.com/search/issues?q=repo%3APartners-in-Biz%2Fpib-paperclip+is%3Apr+is%3Amerged+merged%3A2026-11-01T00%3A00%3A00Z..2026-11-30T23%3A59%3A59Z+-head%3Adevelopment&per_page=100",
    );
    expect(searchUrl("x", 3)).toBe("https://api.github.com/search/issues?q=x&per_page=100&page=3");
  });

  it("counts a title as a revert only when it starts with Revert", () => {
    expect(isRevertTitle('Revert "feat: x"')).toBe(true);
    expect(isRevertTitle("  revert platform filter")).toBe(true);
    expect(isRevertTitle("fix: revert flag")).toBe(false);
    expect(isRevertTitle("Reverting the thing")).toBe(false);
    expect(isRevertTitle("feat(cockpit): 0.15.1 revert issue when a template change")).toBe(false);
    expect(isRevertTitle(null)).toBe(false);
  });

  it("gives no rate for an unknown side or no merged PRs", () => {
    expect(revertRate(200, 3)).toBe(0.015);
    expect(revertRate(0, 0)).toBeNull();
    expect(revertRate(null, 0)).toBeNull();
    expect(revertRate(10, null)).toBeNull();
  });
});

describe("report", () => {
  const row = (over: Partial<RepoRow>): RepoRow => ({
    repo: "o/r",
    projects: ["P"],
    github: "read",
    merged: 100,
    reverted: 2,
    revertRate: 0.02,
    githubReason: null,
    firstPass: [{ agentId: "a", name: "Vera", headline: true, reviewed: 4, firstPassApproved: 3, rate: 0.75, sampleIssues: ["PAR-1", "PAR-2"] }],
    runs: 5,
    spend: spendBuckets({ build: 2_500_000, verify: 1_000_000, plan: 0, other: 500_000 }),
    ...over,
  });

  it("adds the buckets up to the total exactly", () => {
    const s = spendBuckets({ build: 1, verify: 2, plan: 4, other: 8 });
    expect(Math.round(s.total * 1e6)).toBe(15);
    expect(spendBuckets({ build: 0, verify: 0, plan: 0, other: 0 }).verifyShare).toBeNull();
    expect(spendBuckets({ build: 3_000_000, verify: 1_000_000, plan: 0, other: 0 }).verifyShare).toBe(0.25);
  });

  it("renders unknown for a null figure, never 0, and says not read for GitHub that was not asked", () => {
    const md = renderReport({
      month: "2026-11",
      generatedAt: "2026-12-01T05:00:00.000Z",
      rows: [row({ merged: null, reverted: null, revertRate: null, githubReason: "merged: timeout; reverts: timeout" }), row({ repo: "o/q", github: "not_read", merged: null, reverted: null, revertRate: null, firstPass: [] })],
    });
    expect(md).toContain("| o/r (P) | unknown | unknown | unknown | $2.50 |");
    expect(md).toContain("| o/q (P) | not read | not read | not read |");
    expect(md).toContain("- o/r: merged: timeout; reverts: timeout");
    expect(md).toContain("| o/r | Vera (headline) | 4 | 3 | 75% | PAR-1, PAR-2 |");
    expect(md).toContain("| 25% |");
    expect(md).not.toMatch(/\| 0 \| 0 \| 0%/);
  });

  it("renders a real zero as 0", () => {
    const md = renderReport({ month: "2026-11", generatedAt: "x", rows: [row({ reverted: 0, revertRate: 0 })] });
    expect(md).toContain("| 100 | 0 | 0% |");
  });
});

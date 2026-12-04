import { describe, expect, it } from "vitest";
import { parseRedditUrl, summarizeTarget, targetFromParams } from "../src/post-target.js";
import { unsupportedTargetProblem, validateDestination } from "../src/publish.js";
import { scoreRedditMatch, saveRedditWatchRecord } from "../src/reddit-watch.js";
import { parseContentPublished, repurposeDescription } from "../src/handoff.js";

describe("Reddit thread replies & opportunity watch (0.21.0)", () => {
  it("parses canonical Reddit thread and comment URLs", () => {
    expect(parseRedditUrl("https://www.reddit.com/r/SaaS/comments/1abc2d/best_tool_for_agencies/")).toEqual({
      thingId: "t3_1abc2d",
      subreddit: "SaaS",
      postId: "1abc2d",
      commentId: null,
      url: "https://www.reddit.com/r/SaaS/comments/1abc2d/",
    });
    expect(parseRedditUrl("https://old.reddit.com/r/entrepreneur/comments/9xyz12/help/efg456/")).toEqual({
      thingId: "t1_efg456",
      subreddit: "entrepreneur",
      postId: "9xyz12",
      commentId: "efg456",
      url: "https://www.reddit.com/r/entrepreneur/comments/9xyz12/comment/efg456/",
    });
    expect(parseRedditUrl("https://example.com/r/SaaS/comments/1abc2d/")).toBeNull();
  });

  it("accepts Reddit replyToUrl in targetFromParams, refuses Reddit quoteUrl, and summarizes target", () => {
    const parsed = targetFromParams({ replyToUrl: "https://www.reddit.com/r/SaaS/comments/1abc2d/need_crm/" });
    expect(parsed.replyToUrl).toBe("https://www.reddit.com/r/SaaS/comments/1abc2d/");
    expect(summarizeTarget({ reply_to_url: parsed.replyToUrl })).toEqual({
      kind: "reply",
      label: "Replying in r/SaaS",
      url: "https://www.reddit.com/r/SaaS/comments/1abc2d/",
    });
    expect(() => targetFromParams({ quoteUrl: "https://www.reddit.com/r/SaaS/comments/1abc2d/" })).toThrow(/Only X quotes/);
  });

  it("validates Reddit replies without requiring title or subreddit and rejects cross-platform targets", () => {
    const redditUrl = "https://www.reddit.com/r/SaaS/comments/1abc2d/";
    const xUrl = "https://x.com/tibo_maker/status/2128113097244090678";

    expect(unsupportedTargetProblem("reddit", { replyToUrl: redditUrl })).toBeNull();
    expect(unsupportedTargetProblem("reddit", { replyToUrl: xUrl })).toMatch(/reddit\.com/);
    expect(unsupportedTargetProblem("x", { replyToUrl: redditUrl })).toMatch(/x\.com/);

    const ok = validateDestination("reddit", { text: "Helpful answer mentioning our workflow.", replyToUrl: redditUrl, media: [] });
    expect(ok).toEqual([]);

    const tooLong = validateDestination("reddit", { text: "a".repeat(10_005), replyToUrl: redditUrl, media: [] });
    expect(tooLong.some((p) => p.includes("10000"))).toBe(true);
  });

  it("scores Reddit thread matches with buyer-intent boost", () => {
    expect(scoreRedditMatch("What is the best AI video generator for TikTok?", "", "best AI video generator")).toBeGreaterThanOrEqual(90);
    expect(scoreRedditMatch("Random photo of my cat", "no keywords here", "crm software")).toBe(0);
  });

  it("refuses agent attempts to toggle Reddit Watch settings", async () => {
    const agentViewer = { companyId: "co-1", userId: null, agentId: "ag-1", runId: null, isAgent: true };
    await expect(saveRedditWatchRecord({} as never, agentViewer, { enabled: true })).rejects.toThrow(/signed-in person/i);
  });
});

describe("SEO → Social Article-to-Video handoff (0.21.0)", () => {
  it("adds Studio video repurpose instructions only when videoRepurposeEnabled is true on qualifying content", () => {
    const base = {
      key: "seo:content:c1",
      url: "https://acme.co.za/acme-vs-rival",
      title: "Acme vs Rival (2026)",
      summary: "Side-by-side comparison",
      keyword: "rival alternative",
      clientKind: "company",
      clientRef: "crm-1",
      publishedAt: "2026-12-04T00:00:00.000Z",
    };
    const plain = parseContentPublished(base)!;
    const plainDesc = repurposeDescription(plain, { client_kind: "company", client_ref: "crm-1", client_name: "Acme" });
    expect(plainDesc).not.toContain("Article → Video");

    const withVideo = parseContentPublished({ ...base, contentType: "comparison", videoRepurposeEnabled: true })!;
    const videoDesc = repurposeDescription(withVideo, { client_kind: "company", client_ref: "crm-1", client_name: "Acme" });
    expect(videoDesc).toContain("4. Video version (Article → Video");
    expect(videoDesc).toContain("partnersinbiz.studio");
  });
});

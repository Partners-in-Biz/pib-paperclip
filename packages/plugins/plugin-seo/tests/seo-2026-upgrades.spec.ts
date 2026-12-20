import { describe, expect, it, vi } from "vitest";
import {
  AI_BOTS,
  GEO_WEIGHTS,
  PROBED_BOTS,
  aiBotAccess,
  aiRobotsFindings,
  analyseAnswerBlocks,
  analyseExtractability,
  extractabilityFindings,
  extractabilitySection,
  geoScore,
  llmsSection,
  parseLlmsTxt,
  runGeoAudit,
} from "../src/checks/geo.js";
import { extractLinks, parseRobots, robotsCrawlDelay, robotsFindings } from "../src/checks/parse.js";
import { runInternalLinkAudit, type SiteFetcher } from "../src/checks/site.js";
import { buildMetricSet, classifyOutcome } from "../src/engine/measure.js";
import { runVisibilityProbe } from "../src/integrations/ai-probe.js";
import { bingAiPerformanceUrl, parseBingPageStats, parseBingQueryStats } from "../src/integrations/bing.js";
import {
  aiVisibilityDrop,
  contentDecay,
  cwvRegression,
  keywordCannibalization,
  runDetectors,
  type DetectorInput,
} from "../src/loop/detectors.js";
import { proposeHypotheses } from "../src/loop/hypotheses.js";
import { parseTopicalMap } from "../src/service/topical-map.js";
import { PLAYBOOKS } from "../src/templates/playbooks.js";

function baseInput(over: Partial<DetectorInput> = {}): DetectorInput {
  return {
    today: "2026-12-07",
    day: 40,
    week: 6,
    phase: 2,
    gscConnected: true,
    keywords: [],
    history: {},
    content: [],
    backlinks: [],
    pageHealth: [],
    snapshots: [],
    ...over,
  };
}

describe("Phase 1: core bug fixes & technical SEO upgrades", () => {
  it("grades CTR / click lift wins and losses in classifyOutcome", () => {
    const baseline = buildMetricSet({
      keywords: [{ id: "k1", position: 6, impressions: 500, clicks: 10 }],
      capturedOn: "2026-11-01",
    });
    const betterCtr = buildMetricSet({
      keywords: [{ id: "k1", position: 6, impressions: 500, clicks: 20 }],
      capturedOn: "2026-11-29",
    });
    const worseCtr = buildMetricSet({
      keywords: [{ id: "k1", position: 6, impressions: 500, clicks: 5 }],
      capturedOn: "2026-11-29",
    });
    const win = classifyOutcome(baseline, betterCtr);
    expect(win.result).toBe("win");
    expect(win.ctrChange).toBeCloseTo(1, 2);
    expect(win.reasons.join(" ")).toMatch(/CTR improved/);

    const loss = classifyOutcome(baseline, worseCtr);
    expect(loss.result).toBe("loss");
    expect(loss.reasons.join(" ")).toMatch(/CTR dropped/);
  });

  it("flags INP regressions (> 200ms medium, > 500ms high) in cwvRegression", () => {
    const medium = cwvRegression(baseInput({ pageHealth: [{ url: "https://acme.co.za/", lcpMs: 1800, cls: 0.02, inpMs: 280 }] }));
    expect(medium).toHaveLength(1);
    expect(medium[0]!.severity).toBe("medium");

    const high = cwvRegression(baseInput({ pageHealth: [{ url: "https://acme.co.za/", lcpMs: 1800, cls: 0.02, inpMs: 560 }] }));
    expect(high).toHaveLength(1);
    expect(high[0]!.severity).toBe("high");

    const proposals = proposeHypotheses(high);
    expect(proposals[0]!.proposedAction).toContain("INP 560 ms");
  });

  it("parses Crawl-delay in robots.txt and warns when > 10s throttles Bingbot / Claude-SearchBot", () => {
    const robots = parseRobots("User-agent: *\nCrawl-delay: 20\nAllow: /\nSitemap: https://acme.co.za/sitemap.xml\n");
    expect(robotsCrawlDelay(robots, "Claude-SearchBot")).toBe(20);
    const findings = robotsFindings({ url: "https://acme.co.za/robots.txt", status: 200, robots });
    expect(findings.some((f) => /Crawl-delay: 20s/.test(f.finding))).toBe(true);

    const geoFindings = aiRobotsFindings(aiBotAccess(robots), "https://acme.co.za/robots.txt", robots);
    expect(geoFindings.some((f) => /Crawl-delay: 20s for Claude-SearchBot/.test(f.finding))).toBe(true);
  });

  it("extracts anchor text and computes BFS click depth, deep pages (>3), broken links, and generic anchors", async () => {
    const links = extractLinks(`<a href="/services">Plumbing Durban</a> <a href="/contact">click here</a>`, "https://acme.co.za/");
    expect(links).toEqual([
      { url: "https://acme.co.za/services", nofollow: false, anchorText: "Plumbing Durban" },
      { url: "https://acme.co.za/contact", nofollow: false, anchorText: "click here" },
    ]);

    const pages: Record<string, { status: number; text: string; redirects?: string[] }> = {
      "https://acme.co.za/robots.txt": { status: 200, text: "Sitemap: https://acme.co.za/sitemap.xml" },
      "https://acme.co.za/sitemap.xml": {
        status: 200,
        text: `<urlset><url><loc>https://acme.co.za/</loc></url><url><loc>https://acme.co.za/d1</loc></url><url><loc>https://acme.co.za/d2</loc></url><url><loc>https://acme.co.za/d3</loc></url><url><loc>https://acme.co.za/d4</loc></url><url><loc>https://acme.co.za/broken</loc></url></urlset>`,
      },
      "https://acme.co.za/": { status: 200, text: `<a href="/d1">read more</a> <a href="/broken">Old offer</a>` },
      "https://acme.co.za/d1": { status: 200, text: `<a href="/d2">Step 2</a>` },
      "https://acme.co.za/d2": { status: 200, text: `<a href="/d3">Step 3</a>` },
      "https://acme.co.za/d3": { status: 200, text: `<a href="/d4">Step 4</a>` },
      "https://acme.co.za/d4": { status: 200, text: `<a href="/">Home</a>` },
      "https://acme.co.za/broken": { status: 404, text: "Not found" },
    };
    const fetcher: SiteFetcher = async (url) => {
      const hit = pages[url] ?? { status: 404, text: "" };
      return { url, status: hit.status, text: hit.text, headers: {}, redirects: hit.redirects ?? [], ms: 1 };
    };
    const audit = await runInternalLinkAudit(fetcher, { siteUrl: "https://acme.co.za" });
    expect(audit.clickDepth?.["https://acme.co.za/d4"]).toBe(4);
    expect(audit.deepPages).toEqual([{ url: "https://acme.co.za/d4", depth: 4 }]);
    expect(audit.brokenInternalLinks).toEqual([{ url: "https://acme.co.za/broken", status: 404, linkedFrom: ["https://acme.co.za/"] }]);
    expect(audit.genericAnchors?.some((g) => g.anchor === "read more")).toBe(true);
  });

  it("wires check-soft404, check-thin-content, and check-byline into playbooks", () => {
    expect(PLAYBOOKS["w1-robots-check"]!.tools).toContain("check-soft404");
    expect(PLAYBOOKS["w1-gsc-index-check"]!.tools).toContain("check-thin-content");
    expect(PLAYBOOKS["w5-post-1"]!.tools).toContain("check-byline");
    expect(PLAYBOOKS["w7-pillar"]!.tools).toContain("check-byline");
    expect(PLAYBOOKS["opt:index-diagnose"]!.tools).toContain("check-soft404");
    expect(PLAYBOOKS["opt:index-diagnose"]!.tools).toContain("check-thin-content");
  });
});

describe("Phase 2: GEO v2 realignment, Bing query/page stats, and ChatGPT Business Hub", () => {
  it("gives llms.txt 0% weight, scores HTML-first SSR extractability & freshness, and checks snippets on all sampled pages", async () => {
    expect(GEO_WEIGHTS.llms).toBe(0);
    expect(GEO_WEIGHTS.extractability).toBe(5);
    expect(PROBED_BOTS).toContain("ChatGPT-User");
    expect(AI_BOTS.map((b) => b.token)).toEqual(expect.arrayContaining(["Amazonbot", "meta-externalfetcher", "MistralAI-User"]));

    const llms = parseLlmsTxt("", 404, "https://acme.co.za/llms.txt", "https://acme.co.za");
    expect(llmsSection(llms)).toEqual({ earned: 0, possible: 0, evaluated: true });

    const thinArticle = `<html><head><title>Best Plumbers 2023</title><meta property="og:type" content="article"></head><body><h1>Best Plumbers 2023</h1><p>Loading...</p></body></html>`;
    const ext = analyseExtractability(thinArticle, "https://acme.co.za/blog/plumbers", 2026);
    expect(ext).toMatchObject({ ssrExtractable: false, isArticle: true, hasDate: false, hasAuthor: false, staleYear: 2023, ready: false });
    const extFindings = extractabilityFindings([ext]);
    expect(extFindings.some((f) => /server-rendered HTML/.test(f.finding))).toBe(true);
    expect(extFindings.some((f) => /2023/.test(f.finding))).toBe(true);
    expect(extractabilitySection([ext]).earned).toBe(0);

    // Structured lists/tables under clear H2/H3 headings qualify as answerReady without artificial Q-heading spam
    const structuredHtml = `<html><body><h1>Plumbing Pricing</h1><h2>Emergency Call-Out Rates</h2><p>${"Clear transparent pricing for Durban households with upfront quotes and guaranteed workmanship on every repair. ".repeat(4)}</p><table><tr><th>Service</th><th>Price</th></tr><tr><td>Leak</td><td>R650</td></tr></table><h2>Included Checks</h2><p>${"Every visit includes pressure testing, valve inspection, geyser safety checks, and a full written report for insurance compliance across Durban suburbs. ".repeat(10)}</p><ul><li>Pressure test</li><li>Valve check</li></ul></body></html>`;
    const ans = analyseAnswerBlocks(structuredHtml, "https://acme.co.za/pricing");
    expect(ans.answerReady).toBe(true);
    expect(ans.structuredBlocks).toBeGreaterThanOrEqual(2);

    // Multi-page snippet check: /services has nosnippet even when homepage does not
    const longBody = "<p>" + "Quality service in Durban for homes and offices. ".repeat(40) + "</p>";
    const fetcher: SiteFetcher = async (url) => {
      if (url.endsWith("/robots.txt")) return { url, status: 200, text: "User-agent: *\nAllow: /\n", headers: {}, redirects: [], ms: 1 };
      if (url.endsWith("/llms.txt")) return { url, status: 404, text: "", headers: {}, redirects: [], ms: 1 };
      if (url.endsWith("/services")) return { url, status: 200, text: `<html><head><meta name="robots" content="nosnippet"></head><body>${longBody}</body></html>`, headers: {}, redirects: [], ms: 1 };
      return { url, status: 200, text: `<html><head><title>Acme</title></head><body>${longBody}</body></html>`, headers: {}, redirects: [], ms: 1 };
    };
    const audit = await runGeoAudit(fetcher, { siteUrl: "https://acme.co.za", needsAddress: false, brandNames: ["Acme"], pages: ["https://acme.co.za/services"], probe: false });
    expect(audit.snippets).toBe("nosnippet");
    expect(audit.findings.some((f) => f.url === "https://acme.co.za/services" && /nosnippet/.test(f.finding))).toBe(true);
  });

  it("parses Bing GetQueryStats, GetPageStats, and builds the AI Performance deep link", () => {
    const queries = parseBingQueryStats({
      d: [
        { Query: "plumber durban", Impressions: 40, Clicks: 4, AvgImpressionPosition: 4, AvgClickPosition: 3 },
        { Query: "plumber durban", Impressions: 60, Clicks: 6, AvgImpressionPosition: 2, AvgClickPosition: 2 },
      ],
    });
    expect(queries[0]).toEqual({ query: "plumber durban", impressions: 100, clicks: 10, avgImpressionPosition: 2.8, avgClickPosition: 2.4 });

    const pages = parseBingPageStats({
      d: [{ Query: "https://acme.co.za/services", Impressions: 120, Clicks: 15, AvgImpressionPosition: 3.5, AvgClickPosition: 2.5 }],
    });
    expect(pages[0]!.url).toBe("https://acme.co.za/services");
    expect(bingAiPerformanceUrl("https://acme.co.za/")).toContain("bing.com/webmasters/aiperformance");
    expect(PLAYBOOKS["w1-geo-chatgpt-hub"]!.goal).toContain("ChatGPT Business Hub");
  });
});

describe("Phase 3: Semantic SEO Topical Map, new weekly detectors, and live AI probes", () => {
  it("parses Topical Map nodes and normalizes URLs", () => {
    const map = parseTopicalMap(
      {
        centralEntity: "Emergency Plumbing Durban",
        sourceContext: "Local licensed plumbing service serving eThekwini",
        centralSearchIntent: "Book a vetted plumber fast",
        corePages: [{ url: "/emergency-plumber/", title: "Emergency Plumber Durban", targetKeyword: "emergency plumber durban", attributes: ["24/7", "PIRB"], fanOutQuestions: ["How fast?", "Call-out fee?", "Areas covered?"] }],
        outerPages: [{ url: "/blog/burst-pipe-guide", title: "What to do for a burst pipe", targetKeyword: "burst pipe durban", parentCoreUrl: "/emergency-plumber", role: "guide" }],
      },
      "https://acme.co.za",
    );
    expect(map.centralEntity).toBe("Emergency Plumbing Durban");
    expect(map.corePages[0]!.url).toBe("https://acme.co.za/emergency-plumber");
    expect(map.outerPages[0]!.parentCoreUrl).toBe("https://acme.co.za/emergency-plumber");
  });

  it("fires keyword_cannibalization, content_decay, and ai_visibility_drop detectors and maps hypotheses", () => {
    const input = baseInput({
      cannibalizationPairs: [{ query: "vat returns durban", totalImpressions: 300, leadPage: "https://acme.co.za/vat", leadImpressions: 180, leadPosition: 6, rivalPage: "https://acme.co.za/blog/vat", rivalImpressions: 120, rivalPosition: 9 }],
      contentDecay: [{ url: "https://acme.co.za/pricing", recentImpressions: 40, priorImpressions: 150, recentClicks: 3, priorClicks: 20, dropPct: 0.733 }],
      aiVisibilityDrops: [{ query: "best accountant durban", engine: "chatgpt", previouslyVisibleOn: "2026-11-01", lostOn: "2026-12-01", competitors: ["Rival Co"], uncitedUrls: ["https://listicle.co.za/top-accountants"] }],
    });
    expect(keywordCannibalization(input)).toHaveLength(1);
    expect(contentDecay(input)).toHaveLength(1);
    expect(aiVisibilityDrop(input)).toHaveLength(1);

    const signals = runDetectors(input);
    const proposals = proposeHypotheses(signals);
    expect(proposals.map((p) => p.hypothesisType)).toEqual(
      expect.arrayContaining(["cannibalization:merge", "content_decay:refresh", "ai_visibility:recover"]),
    );
  });

  it("honestly reports unconfigured providers and extracts mentions, citations, and uncitedSources when configured", async () => {
    const unconf = await runVisibilityProbe(async () => new Response("{}"), {
      provider: "perplexity",
      query: "best plumber durban",
      siteHost: "acme.co.za",
      brandNames: ["Acme Plumbing"],
      knownCompetitors: ["Rival Plumbing"],
      keys: {},
      spend: { ctx: { state: {} as never }, companyId: "c" },
    });
    expect(unconf.status).toBe("unconfigured");
    expect(unconf.mentioned).toBe(false);

    const live = await runVisibilityProbe(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "Top options include Rival Plumbing and other local firms." } }],
            citations: ["https://bestlist.co.za/durban-plumbers"],
          }),
          { status: 200 },
        ),
      {
        provider: "perplexity",
        query: "best plumber durban",
        siteHost: "acme.co.za",
        brandNames: ["Acme Plumbing"],
        knownCompetitors: ["Rival Plumbing"],
        keys: { perplexityApiKey: "test-key" },
        spend: { ctx: { state: {} as never }, companyId: "c" },
      },
    );
    expect(live.status).toBe("ok");
    expect(live.mentioned).toBe(false);
    expect(live.cited).toBe(false);
    expect(live.competitors).toEqual(["Rival Plumbing"]);
    expect(live.uncitedSources).toEqual(["https://bestlist.co.za/durban-plumbers"]);
  });

  it("keeps geoScore backward-compatible when sections are passed partially", () => {
    const s = (earned: number, possible: number) => ({ earned, possible, evaluated: true });
    const scored = geoScore({ crawlers: s(30, 30), entity: s(25, 25), answers: s(20, 20), brand: s(15, 15), extractability: s(5, 5), snippets: s(5, 5), llms: s(0, 0) });
    expect(scored.score).toBe(100);
    expect(scored.complete).toBe(true);
  });
});

describe("AI probe finance events (PAR-21592)", () => {
  const mk = () => {
    const seen = new Map<string, unknown>();
    const recordEvent = vi.fn(async (e: { idempotencyKey: string }) => {
      const created = !seen.has(e.idempotencyKey);
      seen.set(e.idempotencyKey, e);
      return { created };
    });
    const state = new Map<string, unknown>();
    const ctx = {
      finance: { recordEvent },
      logger: { warn: vi.fn() },
      state: { get: async (k: { stateKey: string }) => state.get(k.stateKey) ?? null, set: async (k: { stateKey: string }, v: unknown) => void state.set(k.stateKey, v) },
    };
    return { ctx, recordEvent };
  };
  const base = { query: "q", siteHost: "a.co.za", brandNames: ["Acme"], knownCompetitors: [], keys: { openaiApiKey: "k" } };
  const okOpenAi = (usage?: unknown) => async () =>
    new Response(JSON.stringify({ output_text: "Acme is good", ...(usage ? { usage } : {}) }), { status: 200 });

  it("writes one event with the client project and a fixed occurredAt; a re-send is created:false", async () => {
    const { ctx, recordEvent } = mk();
    const finance = { ctx: ctx as never, companyId: "c", probeRunId: "run1", projectId: "proj-1", occurredAt: "2026-12-20T08:00:00.000Z" };
    const run = () => runVisibilityProbe(okOpenAi({ input_tokens: 1000, output_tokens: 500 }), { ...base, provider: "openai", spend: { ctx: ctx as never, companyId: "c" }, finance });
    await run();
    await run();
    expect(recordEvent).toHaveBeenCalledTimes(2);
    const first = recordEvent.mock.calls[0]![0] as Record<string, unknown>;
    expect(first).toMatchObject({ idempotencyKey: "seo-probe:run1:openai", biller: "openai", projectId: "proj-1", occurredAt: "2026-12-20T08:00:00.000Z", amountCents: "0.0450" });
    expect(await recordEvent.mock.results[1]!.value).toEqual({ created: false });
  });

  it("projectId is null without a client link; no usage and errors write nothing", async () => {
    const { ctx, recordEvent } = mk();
    const finance = { ctx: ctx as never, companyId: "c", probeRunId: "run2", projectId: null, occurredAt: "2026-12-20T08:00:00.000Z" };
    const spend = { ctx: ctx as never, companyId: "c" };
    await runVisibilityProbe(okOpenAi({ input_tokens: 10, output_tokens: 10 }), { ...base, provider: "openai", spend, finance });
    expect((recordEvent.mock.calls[0]![0] as unknown as { projectId: unknown }).projectId).toBeNull();
    recordEvent.mockClear();
    await runVisibilityProbe(okOpenAi(), { ...base, provider: "openai", spend, finance });
    const failed = await runVisibilityProbe(async () => new Response("no", { status: 500 }), { ...base, provider: "openai", spend, finance });
    expect(failed.status).toBe("error");
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it("writes a Gemini event from usageMetadata plus the grounding fee", async () => {
    const { ctx, recordEvent } = mk();
    const body = { candidates: [{ content: { parts: [{ text: "Acme" }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100, thoughtsTokenCount: 0 } };
    await runVisibilityProbe(async () => new Response(JSON.stringify(body), { status: 200 }), {
      ...base,
      provider: "gemini",
      keys: { geminiApiKey: "k" },
      spend: { ctx: ctx as never, companyId: "c" },
      finance: { ctx: ctx as never, companyId: "c", probeRunId: "run3", projectId: "p", occurredAt: "2026-12-20T08:00:00.000Z" },
    });
    expect(recordEvent).toHaveBeenCalledTimes(1);
    expect(recordEvent.mock.calls[0]![0]).toMatchObject({ idempotencyKey: "seo-probe:run3:gemini", biller: "google", amountCents: "3.5550" });
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  estimateDailyUnitsFromBsr,
  fetchAmazonAutocomplete,
  fetchLiveAsinMetrics,
  packKdpBackendKeywords,
} from "../src/kdp-research.js";
import { buildKdpBrowserRunbook } from "../src/kdp-browser.js";
import { evaluateKdpAdProposals, parseAmazonAdsCsv } from "../src/amazon-ads.js";
import { computeSeriesFunnel } from "../src/growth-books.js";
import { runKdpPreflight } from "../src/kdp-math.js";
import { NAMESPACE } from "../src/namespace.js";
import type { BookRecord, SeriesRecord } from "../src/domain.js";

function mockBook(over: Partial<BookRecord> = {}): BookRecord {
  return {
    id: "b1",
    companyId: "co1",
    imprintId: null,
    seriesId: "s1",
    seriesOrder: 1,
    title: "The Golden Age of Athens",
    subtitle: "Ancient Greece History Comic",
    penNameId: null,
    authorName: "Chronicle Press",
    format: "comic",
    status: "live",
    language: "en",
    descriptionHtml: "A vivid 36-page educational graphic novel about Pericles, Athena, and democracy in 480 BCE Ancient Greece for middle school classrooms.",
    categories: ["Juvenile Nonfiction / History / Ancient", "Comics & Graphic Novels / Educational"],
    keywords: ["parthenon middle school visual", "greek mythology graphic story"],
    trimSize: "6.625x10.25",
    paperStock: "premium_color",
    bleed: true,
    targetPages: 36,
    listPriceCents: 1299,
    ebookPriceCents: 499,
    currency: "USD",
    aiDisclosure: { text: "ai_assisted", images: "ai_generated" },
    coverAssetId: "cov1",
    wrapCoverAssetId: "wrap1",
    aplusAssetIds: [],
    bundleBookIds: [],
    asin: "B0ATHENS01",
    isbn: null,
    kdpUrl: null,
    bsr: 8500,
    rating: 4.8,
    reviewCount: 28,
    kdpSelectEnrolled: true,
    canvasBoardId: null,
    projectId: null,
    pipelineIssueIds: [],
    clientKind: null,
    clientRef: null,
    clientName: null,
    createdAt: "2026-12-09T00:00:00Z",
    updatedAt: "2026-12-09T00:00:00Z",
    ...over,
  };
}

describe("Phase 2: Amazon Keyword Mining, BSR Curve & Keepa/Rainforest", () => {
  it("packs backend keywords into <=7 slots of <=50 chars without title duplicates or banned words", () => {
    const packed = packKdpBackendKeywords(
      [
        "best seller ancient greece comic free kindle",
        "parthenon pericles sparta thermopylae classroom",
        "middle school social studies graphic novel curriculum",
        "athena mythology visual workbook homeschool 7th grade",
      ],
      "The Golden Age of Athens: Ancient Greece History Comic",
    );
    expect(packed.slots.length).toBeGreaterThan(0);
    expect(packed.slots.length).toBeLessThanOrEqual(7);
    for (const s of packed.slots) expect(s.length).toBeLessThanOrEqual(50);
    expect(packed.droppedTerms).toContain("free");
    expect(packed.droppedTerms).toContain("kindle");
    expect(packed.slots.join(" ")).not.toContain("ancient");
    expect(packed.slots.join(" ")).toContain("parthenon");
  });

  it("parses mocked Amazon autocomplete and Keepa/Rainforest responses", async () => {
    const auto = await fetchAmazonAutocomplete({
      seed: "athens comic",
      marketplace: "US",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ suggestions: [{ value: "athens comic middle school" }, { value: "athens graphic novel kids" }] }), { status: 200 })) as typeof fetch,
    });
    expect(auto.source).toBe("amazon_autocomplete");
    expect(auto.suggestions).toContain("athens comic middle school");

    const keepa = await fetchLiveAsinMetrics({
      provider: "keepa",
      apiKey: "test-key",
      asin: "B0ATHENS01",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            products: [{ title: "Athens", stats: { current: [0, 1299, 0, 4200, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 48, 35] }, categoryTree: [{ name: "Books" }, { name: "Comics" }] }],
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    expect(keepa).toMatchObject({ asin: "B0ATHENS01", bsr: 4200, priceCents: 1299, rating: 4.8, reviewCount: 35, source: "keepa" });
    expect(estimateDailyUnitsFromBsr(500)).toBeGreaterThan(estimateDailyUnitsFromBsr(50000));
  });
});

describe("Phase 2: pib-browser KDP Draft Assist & Safety Cap", () => {
  it("builds a stop-before-publish runbook and blocks staging past the 3/day cap", () => {
    const book = mockBook();
    const preflight = runKdpPreflight(book, { chapters: 0, pages: 36, renderedPages: 36 });
    const runbook = buildKdpBrowserRunbook({ book, edition: "paperback", preflight, dailyCapUsed: 1, dailyCapLimit: 3 });
    expect(runbook.stopBeforePublish).toBe(true);
    expect(runbook.steps).toHaveLength(5);
    expect(runbook.steps[4]!.action).toContain("NEVER click Publish");

    expect(() =>
      buildKdpBrowserRunbook({ book, edition: "paperback", preflight, dailyCapUsed: 3, dailyCapLimit: 3 }),
    ).toThrow(/daily safety cap/i);
  });
});

describe("Phase 2: Amazon Ads CSV, Governed Proposals & Series Read-Through Funnel", () => {
  it("parses Amazon Ads CSV and generates governed pause/scale/launch proposals", () => {
    const csv = [
      "Campaign ID,Campaign Name,ASIN,State,Budget,Impressions,Clicks,Spend,Sales,Orders,KENP",
      "c1,Athens Auto Bleeder,B0ATHENS01,enabled,10.00,4500,62,22.50,0.00,0,0",
      "c2,Athens Exact Winner,B0ATHENS01,enabled,10.00,8200,110,18.00,95.00,8,1200",
    ].join("\n");
    const parsed = parseAmazonAdsCsv(csv);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ externalCampaignId: "c1", spendCents: 2250, orders: 0 });

    const b1 = mockBook({ id: "b1", asin: "B0ATHENS01" });
    const b2 = mockBook({ id: "b2", seriesOrder: 2, title: "Sparta & Thermopylae", asin: "B0SPARTA02" });
    const proposals = evaluateKdpAdProposals({
      books: [b1, b2],
      campaigns: parsed.map((p, idx) => ({
        ...p,
        id: `camp-${idx}`,
        companyId: "co1",
        bookId: "b1",
        profileId: "p1",
        source: "csv_import",
        lastSyncedAt: "",
        createdAt: "",
      })),
      royalties: [],
    });
    expect(proposals.some((p) => p.kind === "pause_bleeder")).toBe(true);
    expect(proposals.some((p) => p.kind === "scale_winner")).toBe(true);
    expect(proposals.some((p) => p.kind === "launch_sp_campaign" && p.bookId === "b2")).toBe(true);
  });

  it("computes series read-through funnel and validates Phase 2 migration schema", () => {
    const ser: SeriesRecord = {
      id: "s1",
      companyId: "co1",
      imprintId: null,
      title: "Ancient World Comics",
      subtitle: "",
      format: "comic",
      description: "",
      styleGuide: "",
      referenceAssetIds: [],
      targetBooks: 3,
      amazonSeriesUrl: null,
      canvasBoardId: null,
      projectId: null,
      clientKind: null,
      clientRef: null,
      clientName: null,
      createdAt: "",
      updatedAt: "",
    };
    const b1 = mockBook({ id: "b1", seriesOrder: 1 });
    const b2 = mockBook({ id: "b2", seriesOrder: 2, title: "Sparta" });
    const b3 = mockBook({ id: "b3", seriesOrder: 3, title: "Rome" });
    const funnel = computeSeriesFunnel(ser, [b1, b2, b3], [
      { id: "r1", companyId: "co1", bookId: "b1", asin: "B1", title: "b1", marketplace: "US", edition: "ebook", periodDate: "2026-12-08", unitsSold: 100, kenpRead: 0, royaltyCents: 35000, kenpPayoutCents: 0, adSpendCents: 0, currency: "USD", source: "csv", createdAt: "" },
      { id: "r2", companyId: "co1", bookId: "b2", asin: "B2", title: "b2", marketplace: "US", edition: "ebook", periodDate: "2026-12-08", unitsSold: 50, kenpRead: 0, royaltyCents: 17500, kenpPayoutCents: 0, adSpendCents: 0, currency: "USD", source: "csv", createdAt: "" },
      { id: "r3", companyId: "co1", bookId: "b3", asin: "B3", title: "b3", marketplace: "US", edition: "ebook", periodDate: "2026-12-08", unitsSold: 10, kenpRead: 0, royaltyCents: 3500, kenpPayoutCents: 0, adSpendCents: 0, currency: "USD", source: "csv", createdAt: "" },
    ]);
    expect(funnel.steps[1]!.readThroughFromPrevPct).toBe(50);
    expect(funnel.steps[2]!.readThroughFromPrevPct).toBe(20);
    expect(funnel.estReaderLtvCents).toBe(560);
    expect(funnel.recommendations.some((r) => r.includes("Box Set"))).toBe(true);
    expect(funnel.recommendations.some((r) => r.includes("Read-through dropped"))).toBe(true);

    const sql = readFileSync(new URL("../migrations/0002_books_phase2.sql", import.meta.url), "utf8");
    expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${NAMESPACE}.book_rank_snapshots`);
    expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${NAMESPACE}.amazon_ad_proposals`);
  });
});

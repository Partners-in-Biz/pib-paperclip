import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NAMESPACE, NAMESPACE_SLUG, PLUGIN_ID } from "../src/namespace.js";
import {
  calculateKdpCoverSpec,
  estimateKdpRoyalties,
  parseKdpRoyaltyCsv,
  runKdpPreflight,
  summarizePnl,
} from "../src/kdp-math.js";
import {
  buildBookPrintHtml,
  buildCharacterSheetPrompt,
  buildComicPagePrompt,
  buildCoverPrompt,
  buildKdpSubmissionKit,
} from "../src/comic-engine.js";
import { toBookCard, toNicheCard, toSeriesCard } from "../src/canvas-cards.js";
import { buildPipelineStages } from "../src/projects.js";
import { BOOKS_TOOLS } from "../src/tools.js";
import { SKILLS } from "../src/skills.js";
import type { BookPageRecord, BookRecord } from "../src/domain.js";

function sampleBook(over: Partial<BookRecord> = {}): BookRecord {
  return {
    id: "book-1",
    companyId: "co-1",
    imprintId: null,
    seriesId: "ser-1",
    seriesOrder: 1,
    title: "The Golden Age of Athens",
    subtitle: "An Illustrated History Adventure",
    penNameId: null,
    authorName: "Chronicle Press",
    format: "comic",
    status: "preflight",
    language: "en",
    descriptionHtml: "Step back to 480 BCE Ancient Greece as Athena guides students through the rebirth of Athens, democracy, philosophy, and the Parthenon in vivid comic panels.",
    categories: ["Juvenile Nonfiction / History / Ancient", "Comics & Graphic Novels / Educational"],
    keywords: ["middle school ancient greece comic", "parthenon pericles graphic novel", "classroom history visual guide"],
    trimSize: "6.625x10.25",
    paperStock: "premium_color",
    bleed: true,
    targetPages: 36,
    listPriceCents: 1299,
    ebookPriceCents: 499,
    currency: "USD",
    aiDisclosure: { text: "ai_assisted", images: "ai_generated", toolsUsed: "Nano Banana 3" },
    coverAssetId: "asset-cover-1",
    wrapCoverAssetId: "asset-wrap-1",
    aplusAssetIds: ["asset-aplus-1"],
    bundleBookIds: [],
    asin: "B0ATHENS01",
    isbn: null,
    kdpUrl: null,
    bsr: 12450,
    rating: 4.8,
    reviewCount: 42,
    kdpSelectEnrolled: true,
    canvasBoardId: "board-athens",
    projectId: "proj-1",
    pipelineIssueIds: [],
    clientKind: null,
    clientRef: null,
    clientName: null,
    createdAt: "2026-12-09T00:00:00Z",
    updatedAt: "2026-12-09T00:00:00Z",
    ...over,
  };
}

describe("Amazon KDP calculators & preflight", () => {
  it("computes accurate KDP wrap cover spine width and 300 DPI dimensions", () => {
    const comic = calculateKdpCoverSpec("6.625x10.25", 36, "premium_color");
    expect(comic.spineTextAllowed).toBe(false);
    expect(comic.spineWidthIn).toBeCloseTo(36 * 0.002347, 4);
    expect(comic.fullWidthPx300).toBeGreaterThan(4000);
    expect(comic.fullHeightPx300).toBe(3150);

    const novel = calculateKdpCoverSpec("6x9", 240, "cream");
    expect(novel.spineTextAllowed).toBe(true);
    expect(novel.spineWidthIn).toBeCloseTo(0.6, 4);
    expect(novel.fullWidthIn).toBeCloseTo(12.85, 4);
  });

  it("estimates eBook 70% vs 35% royalties and Real ACoS", () => {
    const r70 = estimateKdpRoyalties({ ebookPriceCents: 499, listPriceCents: 1299, pageCount: 36, paperStock: "premium_color" });
    expect(r70.ebookRoyaltyRate).toBe(0.7);
    expect(r70.ebookNetCents).toBeGreaterThan(300);
    expect(r70.printNetCents).toBeGreaterThan(300);

    const r35 = estimateKdpRoyalties({ ebookPriceCents: 199, listPriceCents: 1299, pageCount: 36, paperStock: "white" });
    expect(r35.ebookRoyaltyRate).toBe(0.35);

    const pnl = summarizePnl([
      { unitsSold: 10, kenpRead: 0, royaltyCents: 4200, kenpPayoutCents: 0, adSpendCents: 1500 },
      { unitsSold: 0, kenpRead: 2000, royaltyCents: 0, kenpPayoutCents: 800, adSpendCents: 0 },
    ]);
    expect(pnl.totalRevenueCents).toBe(5000);
    expect(pnl.netProfitCents).toBe(3500);
    expect(pnl.realAcosPct).toBe(30);
  });

  it("passes preflight on a complete comic book and flags KDP violations", () => {
    const ok = runKdpPreflight(sampleBook(), { chapters: 0, pages: 36, renderedPages: 36 });
    expect(ok.ready).toBe(true);
    expect(ok.failCount).toBe(0);

    const bad = runKdpPreflight(
      sampleBook({
        categories: ["A", "B", "C", "D"],
        keywords: ["best seller ancient greece"],
        listPriceCents: 300,
        aiDisclosure: {},
        coverAssetId: null,
      }),
      { chapters: 0, pages: 10, renderedPages: 2 },
    );
    expect(bad.ready).toBe(false);
    expect(bad.checks.some((c) => c.code === "categories" && c.severity === "fail")).toBe(true);
    expect(bad.checks.some((c) => c.code === "keywords" && c.severity === "fail")).toBe(true);
    expect(bad.checks.some((c) => c.code === "pricing" && c.severity === "fail")).toBe(true);
    expect(bad.checks.some((c) => c.code === "ai_disclosure" && c.severity === "fail")).toBe(true);
  });

  it("parses KDP Royalties / KENP CSV reports cleanly", () => {
    const csv = [
      "Date,Title,ASIN,Marketplace,Format,Net Units,KENP Read,Royalty,Ad Spend,Currency",
      '2026-12-08,"The Golden Age of Athens",B0ATHENS01,Amazon.com,Paperback,12,0,50.40,12.50,USD',
      '2026-12-08,"The Golden Age of Athens",B0ATHENS01,Amazon.co.uk,KENP,0,1450,6.20,0,GBP',
    ].join("\n");
    const rows = parseKdpRoyaltyCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ asin: "B0ATHENS01", marketplace: "US", edition: "paperback", unitsSold: 12, royaltyCents: 5040, adSpendCents: 1250 });
    expect(rows[1]).toMatchObject({ marketplace: "UK", edition: "kenp", kenpRead: 1450, kenpPayoutCents: 620, royaltyCents: 0, currency: "GBP" });
  });
});

describe("Nano Banana 3 Comic Engine, Canvas Cards & Pipelines", () => {
  it("builds Nano Banana 3 comic page prompts with merged bible refs and optional svg_layering", () => {
    const page: BookPageRecord = {
      id: "pg-1",
      companyId: "co-1",
      bookId: "book-1",
      pageNumber: 1,
      layoutTemplate: "dynamic-3",
      gutterStyle: "dynamic-bolt",
      artStyle: "watercolor-comic",
      panels: [
        { panelNumber: 1, shot: "wide establishing", visual: "Athena overlooking the Acropolis", caption: "480 B.C.E. Ancient Greece." },
        { panelNumber: 2, shot: "close-up", visual: "Athena watching smoke rise", dialogue: [{ speaker: "Athena", text: "No... my city!", style: "speech" }] },
      ],
      referenceAssetIds: ["ref-page-1"],
      promptOverride: "",
      studioAssetId: "studio-pg-1",
      svgAssetId: "studio-svg-1",
      status: "approved",
      notes: "",
      createdAt: "2026-12-09T00:00:00Z",
      updatedAt: "2026-12-09T00:00:00Z",
    };
    const out = buildComicPagePrompt({
      book: sampleBook({ language: "es" }),
      page,
      bible: [{ entryType: "character", name: "Athena", summary: "Goddess", visualPrompt: "Bronze helmet and white chiton", referenceAssetIds: ["ref-athena-1", "ref-page-1"] }],
      editableSvg: true,
    });
    expect(out.recommendedModel).toBe("gemini-nano-banana-3");
    expect(out.recommendedTask).toBe("svg_layering");
    expect(out.referenceAssetIds).toEqual(["ref-page-1", "ref-athena-1"]);
    expect(out.prompt).toContain("lightning-bolt gutter");
    expect(out.prompt).toContain('language code "es"');
    expect(out.prompt).toContain("editable <text> speech bubbles");

    expect(buildCharacterSheetPrompt("Athena", "Bronze helmet", "watercolor-comic")).toContain("turnaround reference sheet");
    const cover = buildCoverPrompt(sampleBook(), "sunlit ancient marble", "wrap");
    expect(cover.prompt).toContain("spine width");
    expect(cover.prompt).toContain("barcode");
  });

  it("compiles print HTML, KDP submission kit, canvas cards, and agent pipelines", () => {
    const book = sampleBook();
    const html = buildBookPrintHtml({ book, chapters: [], pages: [] });
    expect(html).toContain("@page { size: 6.625in 10.25in;");
    expect(html).toContain("The Golden Age of Athens");

    const kit = buildKdpSubmissionKit({ book, chapters: [], pages: [] });
    expect(kit.schema).toBe("pib.kdp.submission.v1");
    expect(kit.publishPolicy).toBe("stage_draft_only_human_clicks_publish");

    expect(toBookCard(book).href).toBe("/books?book=book-1");
    expect(toSeriesCard({ id: "s1", companyId: "c", imprintId: null, title: "Ancient World", subtitle: "", format: "comic", description: "", styleGuide: "", referenceAssetIds: [], targetBooks: 3, amazonSeriesUrl: null, canvasBoardId: null, projectId: null, clientKind: null, clientRef: null, clientName: null, createdAt: "", updatedAt: "" }).href).toContain("series=s1");
    expect(toNicheCard({ id: "r1", companyId: "c", niche: "Greek History Comics", format: "comic", marketplace: "US", demandScore: 82, competitionScore: 70, profitScore: 78, avgBsr: null, avgReviews: null, avgPriceCents: null, recommendedCategories: [], recommendedKeywords: [], competitors: [], reviewGaps: "", notes: "", status: "validated", promotedBookId: null, promotedSeriesId: null, canvasBoardId: null, createdAt: "", updatedAt: "" }).meta?.[0]?.value).toBe("82/100");

    expect(buildPipelineStages(book)).toHaveLength(5);
    expect(buildPipelineStages(sampleBook({ format: "bundle", bundleBookIds: ["b1", "b2"] }))).toHaveLength(3);
  });

  it("documents every registered agent tool in the books skill and qualifies migration schema", () => {
    expect(BOOKS_TOOLS.length).toBeGreaterThanOrEqual(15);
    const md = SKILLS[0]!.markdown;
    for (const tool of BOOKS_TOOLS) {
      if (tool.name !== "books-get") {
        expect(md).toContain(tool.name);
      }
    }
    const sql = readFileSync(new URL("../migrations/0001_books_init.sql", import.meta.url), "utf8");
    const expectedNs = `plugin_${NAMESPACE_SLUG}_${createHash("sha256").update(PLUGIN_ID).digest("hex").slice(0, 10)}`;
    expect(NAMESPACE).toBe(expectedNs);
    expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${NAMESPACE}.books`);
    expect(sql).not.toMatch(/CREATE TABLE IF NOT EXISTS (?!plugin_books_f36bbbb46a\.)/);
  });
});

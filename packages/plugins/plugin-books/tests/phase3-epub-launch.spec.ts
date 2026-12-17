import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildAPlusContentKit, compileBookEpub } from "../src/epub-compiler.js";
import { applySvgTranslations, extractSvgTextSlots } from "../src/svg-localize.js";
import { buildBookLaunchPlaybook } from "../src/launch-playbooks.js";
import { NAMESPACE } from "../src/namespace.js";
import type { BookPageRecord, BookRecord, ChapterRecord } from "../src/domain.js";

function makeBook(over: Partial<BookRecord> = {}): BookRecord {
  return {
    id: "book-1",
    companyId: "co-1",
    imprintId: null,
    seriesId: "ser-1",
    seriesOrder: 1,
    title: "The Golden Age of Athens",
    subtitle: "An Illustrated History Graphic Novel",
    penNameId: null,
    authorName: "Chronicle Press",
    format: "comic",
    status: "live",
    language: "en",
    descriptionHtml: "Step into 480 BCE Ancient Greece with Athena in full-color graphic novel panels.",
    categories: ["Juvenile Nonfiction / History / Ancient"],
    keywords: ["ancient greece comic", "parthenon kids graphic novel"],
    trimSize: "6.625x10.25",
    paperStock: "premium_color",
    bleed: true,
    targetPages: 36,
    listPriceCents: 1299,
    ebookPriceCents: 499,
    currency: "USD",
    aiDisclosure: { text: "ai_assisted", images: "ai_generated" },
    coverAssetId: "cov-1",
    wrapCoverAssetId: "wrap-1",
    aplusAssetIds: [],
    bundleBookIds: [],
    asin: "B0ATHENS01",
    isbn: "979-8000000001",
    kdpUrl: "https://amazon.com/dp/B0ATHENS01",
    bsr: 9500,
    rating: 4.9,
    reviewCount: 44,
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

describe("Phase 3: Real EPUB 3 & Box-Set Omnibus Compiler", () => {
  it("compiles a valid binary EPUB 3 archive starting with uncompressed mimetype", () => {
    const book = makeBook({ format: "nonfiction" });
    const chapters: ChapterRecord[] = [
      { id: "c1", companyId: "co-1", bookId: "book-1", position: 1, title: "Acropolis Rising", outline: "", contentMd: "Athens rebuilt after 480 BCE.\n\n## Democracy\nPericles led the assembly.", wordCount: 12, status: "approved", createdAt: "", updatedAt: "" },
    ];
    const epub = compileBookEpub({
      book,
      chapters,
      pages: [],
      seriesBooks: [book, makeBook({ id: "book-2", seriesOrder: 2, title: "Sparta & Thermopylae", kdpUrl: "https://amazon.com/dp/B0SPARTA02" })],
      readerMagnetUrl: "https://chroniclepress.example/free-bonus",
    });

    expect(epub.mime).toBe("application/epub+zip");
    expect(epub.filename).toBe("the-golden-age-of-athens.epub");
    expect(epub.sectionCount).toBe(3); // title + ch1 + back-matter
    const raw = Buffer.from(epub.base64, "base64");
    // PK\x03\x04 local file header + uncompressed "mimetype" + "application/epub+zip"
    expect(raw.subarray(0, 4).toString("hex")).toBe("504b0304");
    expect(raw.includes(Buffer.from("mimetypeapplication/epub+zip"))).toBe(true);
    expect(raw.includes(Buffer.from("OEBPS/content.opf"))).toBe(true);
    expect(raw.includes(Buffer.from("OEBPS/back-matter.xhtml"))).toBe(true);
  });

  it("compiles a multi-book Box-Set Omnibus EPUB stitching child books", () => {
    const b1 = makeBook({ id: "b1", title: "Book One: Athens", format: "comic" });
    const b2 = makeBook({ id: "b2", title: "Book Two: Sparta", format: "comic", seriesOrder: 2 });
    const bundle = makeBook({ id: "bun-1", title: "Ancient Greece Box Set", format: "bundle", bundleBookIds: ["b1", "b2"] });
    const page1: BookPageRecord = { id: "p1", companyId: "co-1", bookId: "b1", pageNumber: 1, layoutTemplate: "dynamic-3", gutterStyle: "clean", artStyle: "watercolor-comic", panels: [{ panelNumber: 1, shot: "wide", visual: "Acropolis", caption: "480 BCE" }], referenceAssetIds: [], promptOverride: "", studioAssetId: "a1", svgAssetId: null, status: "approved", notes: "", createdAt: "", updatedAt: "" };
    const epub = compileBookEpub({
      book: bundle,
      chapters: [],
      pages: [],
      childContents: [
        { book: b1, chapters: [], pages: [page1] },
        { book: b2, chapters: [], pages: [{ ...page1, id: "p2", bookId: "b2" }] },
      ],
    });
    expect(epub.isBundle).toBe(true);
    expect(epub.childBooksIncluded).toBe(2);
    expect(epub.filename).toBe("ancient-greece-box-set-box-set.epub");
    expect(epub.sectionCount).toBe(5); // title + 2 dividers + 2 pages
  });
});

describe("Phase 3: Comic SVG Speech-Bubble Auto-Localizer & Launch Playbooks", () => {
  it("extracts and rewrites editable <text> / <tspan> speech bubbles while preserving artwork", () => {
    const svg = `<svg viewBox="0 0 1000 1500">
  <g id="panel-art"><rect width="1000" height="1500" fill="#f5efe6"/></g>
  <text id="caption-1" x="60" y="80"><tspan x="60" dy="0">480 B.C.E. Ancient Greece.</tspan><tspan x="60" dy="24">Every city honored a god.</tspan></text>
  <text id="bubble-1" x="300" y="600">No... my city!</text>
</svg>`;
    const slots = extractSvgTextSlots(svg);
    expect(slots).toHaveLength(2);
    expect(slots[0]).toMatchObject({ index: 0, id: "caption-1" });
    expect(slots[0]!.originalText).toContain("480 B.C.E.");
    expect(slots[1]!.originalText).toBe("No... my city!");

    const localized = applySvgTranslations(svg, {
      "0": "480 a.C. Antigua Grecia.\nCada ciudad honraba a un dios.",
      "bubble-1": "¡No... mi ciudad!",
    });
    expect(localized.replacedCount).toBe(2);
    expect(localized.svg).toContain('<g id="panel-art"><rect width="1000" height="1500" fill="#f5efe6"/></g>');
    expect(localized.svg).toContain("480 a.C. Antigua Grecia.");
    expect(localized.svg).toContain("¡No... mi ciudad!");
  });

  it("builds 5 Amazon A+ modules, 14-day Launch Playbook, and clean Phase 3 migration", () => {
    const book = makeBook();
    const aplus = buildAPlusContentKit({ book, characterNames: ["Athena", "Pericles"] });
    expect(aplus).toHaveLength(5);
    expect(aplus[0]!.dimensions).toContain("970");

    const playbook = buildBookLaunchPlaybook({ book, characterNames: ["Athena", "Pericles"] });
    expect(playbook.socialPosts.length).toBeGreaterThanOrEqual(5);
    expect(playbook.emailSequence.length).toBeGreaterThanOrEqual(4);
    expect(playbook.voiceTrailerScript).toContain("45-SECOND BOOK TRAILER");
    expect(playbook.aplusModules).toHaveLength(5);

    const sql = readFileSync(new URL("../migrations/0003_books_phase3.sql", import.meta.url), "utf8");
    expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${NAMESPACE}.book_launch_kits`);
  });
});

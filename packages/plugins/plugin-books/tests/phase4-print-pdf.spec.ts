import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { compileKdpPrintPdf, sniffImageMeta, type BookMediaAsset } from "../src/pdf-compiler.js";
import { compileBookEpub } from "../src/epub-compiler.js";
import { NAMESPACE } from "../src/namespace.js";
import type { BookPageRecord, BookRecord, ChapterRecord } from "../src/domain.js";

/** Builds a valid minimal 2x2 8-bit RGBA PNG buffer in memory for testing. */
function makeTinyPng(width = 2, height = 2): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i += 1) c = crcTable[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const scanlines = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 4);
    scanlines[row] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      scanlines[row + 1 + x * 4] = 220;
      scanlines[row + 1 + x * 4 + 1] = 180;
      scanlines[row + 1 + x * 4 + 2] = 90;
      scanlines[row + 1 + x * 4 + 3] = 255;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(scanlines)), chunk("IEND", Buffer.alloc(0))]);
}

function makeBook(over: Partial<BookRecord> = {}): BookRecord {
  return {
    id: "book-athens",
    companyId: "co-1",
    imprintId: null,
    seriesId: "ser-1",
    seriesOrder: 1,
    title: "The Golden Age of Athens",
    subtitle: "Graphic History Edition",
    penNameId: null,
    authorName: "Chronicle Press",
    format: "comic",
    status: "preflight",
    language: "en",
    descriptionHtml: "Full-color educational graphic novel.",
    categories: ["Comics & Graphic Novels / Educational"],
    keywords: ["ancient greece comic"],
    trimSize: "6.625x10.25",
    paperStock: "premium_color",
    bleed: true,
    targetPages: 36,
    listPriceCents: 1299,
    ebookPriceCents: 499,
    currency: "USD",
    aiDisclosure: { text: "ai_assisted", images: "ai_generated" },
    coverAssetId: "cov-1",
    wrapCoverAssetId: null,
    aplusAssetIds: [],
    bundleBookIds: [],
    asin: null,
    isbn: "979-8000000001",
    kdpUrl: null,
    bsr: null,
    rating: null,
    reviewCount: 0,
    kdpSelectEnrolled: false,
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

describe("Phase 4: Image-Embedded Fixed-Layout Comic EPUB & 300 DPI Print-Ready KDP PDF", () => {
  it("sniffs PNG headers and embeds real comic pages into a Print-Ready KDP PDF 1.4 with bleed", () => {
    const png = makeTinyPng(4, 6);
    const meta = sniffImageMeta(png);
    expect(meta).toEqual({ mime: "image/png", width: 4, height: 6 });

    const media: BookMediaAsset[] = [
      { id: "m-cov", role: "cover", pageNumber: null, mime: "image/png", width: 4, height: 6, base64Data: png.toString("base64") },
      { id: "m-p1", role: "page", pageNumber: 1, mime: "image/png", width: 4, height: 6, base64Data: png.toString("base64") },
    ];
    const page1: BookPageRecord = {
      id: "p1", companyId: "co-1", bookId: "book-athens", pageNumber: 1, layoutTemplate: "dynamic-3", gutterStyle: "dynamic-bolt",
      artStyle: "watercolor-comic", panels: [{ panelNumber: 1, shot: "wide", visual: "Athena above Athens" }],
      referenceAssetIds: [], promptOverride: "", studioAssetId: null, svgAssetId: null, status: "approved", notes: "", createdAt: "", updatedAt: "",
    };

    const pdf = compileKdpPrintPdf({ book: makeBook(), chapters: [], pages: [page1], media });
    expect(pdf.mime).toBe("application/pdf");
    expect(pdf.pageCount).toBe(2); // title + full-bleed comic page 1
    expect(pdf.embeddedImageCount).toBe(1);
    expect(pdf.pdfWidthIn).toBeCloseTo(6.75, 3); // 6.625 + 0.125 bleed
    expect(pdf.pdfHeightIn).toBeCloseTo(10.5, 3); // 10.25 + 0.25 bleed
    const raw = Buffer.from(pdf.base64, "base64").toString("latin1");
    expect(raw.startsWith("%PDF-1.4")).toBe(true);
    expect(raw).toContain("/Subtype /Image");
    expect(raw).toContain("/MediaBox [0 0 486 756]");
    expect(raw).toContain("%%EOF");

    // Also verify Fixed-Layout Comic EPUB 3 embeds cover + page image
    const epub = compileBookEpub({ book: makeBook(), chapters: [], pages: [page1], media });
    expect(epub.fixedLayout).toBe(true);
    expect(epub.embeddedImageCount).toBe(2); // cover + page 1
    const epubBuf = Buffer.from(epub.base64, "base64");
    expect(epubBuf.includes(Buffer.from("OEBPS/images/cover.png"))).toBe(true);
    expect(epubBuf.includes(Buffer.from("OEBPS/images/main-page-001.png"))).toBe(true);
  });

  it("compiles paginated prose KDP Print PDF and verifies 0004_books_media.sql schema", () => {
    const ch: ChapterRecord = {
      id: "ch1", companyId: "co-1", bookId: "book-athens", position: 1, title: "Building Your KDP Empire",
      outline: "", contentMd: "Paragraph one of a great non-fiction guide.\n\nParagraph two with clear KDP formatting.", wordCount: 15, status: "approved", createdAt: "", updatedAt: "",
    };
    const pdf = compileKdpPrintPdf({ book: makeBook({ format: "nonfiction", trimSize: "6x9", bleed: false }), chapters: [ch], pages: [], media: [] });
    expect(pdf.pageCount).toBe(2); // title + ch1
    expect(pdf.pdfWidthIn).toBe(6);
    expect(pdf.pdfHeightIn).toBe(9);

    const sql = readFileSync(new URL("../migrations/0004_books_media.sql", import.meta.url), "utf8");
    expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${NAMESPACE}.book_media`);
  });
});

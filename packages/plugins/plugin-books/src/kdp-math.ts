/**
 * Pure Amazon KDP calculators, compliance preflight validator, and royalty CSV/TSV parser.
 * Zero DOM or DB dependencies so worker, UI, and tests share identical numbers.
 */
import { KDP_TRIM_SIZES, type BookRecord, type KdpPaperStock, type RoyaltyRowRecord } from "./domain.js";

/** Official Amazon KDP paperback page thickness multipliers (inches per page). */
const PAGE_THICKNESS_IN: Record<KdpPaperStock, number> = {
  white: 0.002252,
  cream: 0.0025,
  standard_color: 0.002252,
  premium_color: 0.002347,
};

export interface KdpCoverSpec {
  trimId: string;
  trimWidthIn: number;
  trimHeightIn: number;
  pageCount: number;
  paperStock: KdpPaperStock;
  bleedIn: number;
  spineWidthIn: number;
  spineTextAllowed: boolean;
  fullWidthIn: number;
  fullHeightIn: number;
  fullWidthPx300: number;
  fullHeightPx300: number;
  ebookWidthPx: number;
  ebookHeightPx: number;
  barcodeSafeZone: { widthIn: number; heightIn: number; marginFromRightIn: number; marginFromBottomIn: number };
  recommendedAspectRatio: string;
}

export function calculateKdpCoverSpec(trimId: string, pageCount: number, paperStock: KdpPaperStock): KdpCoverSpec {
  const trim = KDP_TRIM_SIZES.find((t) => t.id === trimId) ?? KDP_TRIM_SIZES[0]!;
  const pages = Math.max(24, Math.min(828, Math.round(pageCount || 24)));
  const bleedIn = 0.125;
  const spineWidthIn = Math.round(pages * PAGE_THICKNESS_IN[paperStock] * 10000) / 10000;
  const fullWidthIn = Math.round((trim.widthIn * 2 + spineWidthIn + bleedIn * 2) * 10000) / 10000;
  const fullHeightIn = Math.round((trim.heightIn + bleedIn * 2) * 10000) / 10000;
  const ratio = trim.widthIn / trim.heightIn;
  const recommendedAspectRatio = ratio > 0.9 ? "1:1" : ratio > 0.72 ? "3:4" : "2:3";
  return {
    trimId: trim.id,
    trimWidthIn: trim.widthIn,
    trimHeightIn: trim.heightIn,
    pageCount: pages,
    paperStock,
    bleedIn,
    spineWidthIn,
    spineTextAllowed: pages >= 79,
    fullWidthIn,
    fullHeightIn,
    fullWidthPx300: Math.ceil(fullWidthIn * 300),
    fullHeightPx300: Math.ceil(fullHeightIn * 300),
    ebookWidthPx: 1600,
    ebookHeightPx: 2560,
    barcodeSafeZone: { widthIn: 2.0, heightIn: 1.2, marginFromRightIn: 0.25, marginFromBottomIn: 0.25 },
    recommendedAspectRatio,
  };
}

export interface KdpRoyaltyEstimate {
  ebookRoyaltyRate: 0.35 | 0.7;
  ebookNetCents: number;
  printCostCents: number;
  printNetCents: number;
  minPrintListCents: number;
}

/** Estimates Amazon US eBook & Paperback royalties (integer cents). */
export function estimateKdpRoyalties(input: {
  ebookPriceCents: number;
  listPriceCents: number;
  pageCount: number;
  paperStock: KdpPaperStock;
}): KdpRoyaltyEstimate {
  const ebook = Math.max(99, Math.round(input.ebookPriceCents));
  const ebookRoyaltyRate: 0.35 | 0.7 = ebook >= 299 && ebook <= 999 ? 0.7 : 0.35;
  const deliveryFeeCents = ebookRoyaltyRate === 0.7 ? 15 : 0;
  const ebookNetCents = Math.max(0, Math.round(ebook * ebookRoyaltyRate) - deliveryFeeCents);

  const pages = Math.max(24, Math.round(input.pageCount));
  let printCostCents: number;
  if (input.paperStock === "premium_color") {
    printCostCents = pages <= 40 ? 365 : Math.round(85 + pages * 6.5);
  } else if (input.paperStock === "standard_color") {
    printCostCents = pages <= 40 ? 255 : Math.round(85 + pages * 2.55);
  } else {
    printCostCents = pages <= 108 ? 230 : Math.round(100 + pages * 1.2);
  }
  const minPrintListCents = Math.ceil(printCostCents / 0.6);
  const printNetCents = Math.max(0, Math.round(input.listPriceCents * 0.6) - printCostCents);
  return { ebookRoyaltyRate, ebookNetCents, printCostCents, printNetCents, minPrintListCents };
}

export interface PnlSummary {
  totalRoyaltyCents: number;
  totalKenpPayoutCents: number;
  totalRevenueCents: number;
  totalAdSpendCents: number;
  netProfitCents: number;
  totalUnits: number;
  totalKenpRead: number;
  /** Real ACoS = adSpend / (royalties + kenpPayout), as percentage (e.g. 24.5). Null if revenue is 0. */
  realAcosPct: number | null;
}

export function summarizePnl(rows: readonly Pick<RoyaltyRowRecord, "unitsSold" | "kenpRead" | "royaltyCents" | "kenpPayoutCents" | "adSpendCents">[]): PnlSummary {
  let totalRoyaltyCents = 0;
  let totalKenpPayoutCents = 0;
  let totalAdSpendCents = 0;
  let totalUnits = 0;
  let totalKenpRead = 0;
  for (const r of rows) {
    totalRoyaltyCents += r.royaltyCents;
    totalKenpPayoutCents += r.kenpPayoutCents;
    totalAdSpendCents += r.adSpendCents;
    totalUnits += r.unitsSold;
    totalKenpRead += r.kenpRead;
  }
  const totalRevenueCents = totalRoyaltyCents + totalKenpPayoutCents;
  const netProfitCents = totalRevenueCents - totalAdSpendCents;
  const realAcosPct = totalRevenueCents > 0 ? Math.round((totalAdSpendCents / totalRevenueCents) * 1000) / 10 : null;
  return {
    totalRoyaltyCents,
    totalKenpPayoutCents,
    totalRevenueCents,
    totalAdSpendCents,
    netProfitCents,
    totalUnits,
    totalKenpRead,
    realAcosPct,
  };
}

export interface PreflightCheck {
  code: string;
  severity: "pass" | "warn" | "fail";
  message: string;
}

export interface KdpPreflightReport {
  ready: boolean;
  passCount: number;
  warnCount: number;
  failCount: number;
  checks: PreflightCheck[];
}

const BANNED_KDP_TERMS = ["bestseller", "best seller", "#1", "free", "kindle unlimited", "amazon", "discount", "sale", "new release"];

/** Runs Amazon KDP metadata, keyword, category, cover, and compliance checks before Bookshelf upload. */
export function runKdpPreflight(book: BookRecord, counts: { chapters: number; pages: number; renderedPages: number }): KdpPreflightReport {
  const checks: PreflightCheck[] = [];
  const push = (code: string, severity: PreflightCheck["severity"], message: string) => checks.push({ code, severity, message });

  if (book.title.trim().length >= 2 && book.title.trim().length <= 200) {
    push("title", "pass", `Title length OK (${book.title.trim().length}/200 chars).`);
  } else {
    push("title", "fail", "Title must be between 2 and 200 characters.");
  }

  if (book.authorName.trim().length >= 2) {
    push("author", "pass", `Author / pen name set (${book.authorName.trim()}).`);
  } else {
    push("author", "fail", "Author or pen name is required for KDP.");
  }

  const blurbLen = book.descriptionHtml.trim().length;
  if (blurbLen >= 80 && blurbLen <= 4000) {
    push("description", "pass", `Book description OK (${blurbLen}/4000 chars).`);
  } else if (blurbLen > 4000) {
    push("description", "fail", `Book description exceeds KDP 4,000-character limit (${blurbLen}).`);
  } else {
    push("description", "warn", "Add a compelling KDP book description (at least 80 characters).");
  }

  if (book.categories.length >= 1 && book.categories.length <= 3) {
    push("categories", "pass", `${book.categories.length}/3 KDP browse categories selected.`);
  } else if (book.categories.length > 3) {
    push("categories", "fail", `Amazon KDP allows at most 3 categories (currently ${book.categories.length}).`);
  } else {
    push("categories", "fail", "Select 1 to 3 KDP browse categories.");
  }

  const titleWords = new Set(
    `${book.title} ${book.subtitle}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4),
  );
  if (book.keywords.length === 0) {
    push("keywords", "fail", "Add up to 7 KDP backend keyword slots (50 chars max each).");
  } else if (book.keywords.length > 7) {
    push("keywords", "fail", `Amazon KDP allows at most 7 keyword slots (currently ${book.keywords.length}).`);
  } else {
    const over50 = book.keywords.filter((k) => k.trim().length > 50);
    const bannedHit = book.keywords.find((k) => BANNED_KDP_TERMS.some((term) => k.toLowerCase().includes(term)));
    const dupWord = book.keywords.find((k) =>
      k
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .some((w) => titleWords.has(w)),
    );
    if (over50.length) push("keywords", "fail", `${over50.length} keyword slot(s) exceed KDP's 50-character limit.`);
    else if (bannedHit) push("keywords", "fail", `Keyword "${bannedHit}" contains a KDP-prohibited promotional or trademarked term.`);
    else if (dupWord) push("keywords", "warn", `Keyword "${dupWord}" repeats a word already in your title/subtitle (Amazon indexes title words automatically).`);
    else push("keywords", "pass", `${book.keywords.length}/7 KDP backend keywords validated.`);
  }

  const spec = calculateKdpCoverSpec(book.trimSize, book.targetPages, book.paperStock);
  const royalty = estimateKdpRoyalties({
    ebookPriceCents: book.ebookPriceCents,
    listPriceCents: book.listPriceCents,
    pageCount: book.targetPages,
    paperStock: book.paperStock,
  });
  if (book.listPriceCents < royalty.minPrintListCents) {
    push("pricing", "fail", `Print list price ($${(book.listPriceCents / 100).toFixed(2)}) is below KDP minimum ($${(royalty.minPrintListCents / 100).toFixed(2)}) for ${book.targetPages} pages of ${book.paperStock}.`);
  } else {
    push("pricing", "pass", `Pricing OK: eBook ${Math.round(royalty.ebookRoyaltyRate * 100)}% net $${(royalty.ebookNetCents / 100).toFixed(2)} · Print net $${(royalty.printNetCents / 100).toFixed(2)}.`);
  }

  if (book.coverAssetId) {
    push("cover", "pass", `Cover asset attached (${spec.fullWidthPx300}×${spec.fullHeightPx300} px @ 300 DPI wrap spec).`);
  } else {
    push("cover", "fail", "No cover asset attached yet. Generate a cover in Studio.");
  }

  if (book.format === "comic" || book.format === "illustrated") {
    if (counts.pages >= 24 && counts.renderedPages >= counts.pages) {
      push("interior", "pass", `All ${counts.renderedPages} illustrated/comic pages rendered (meets 24-page KDP print minimum).`);
    } else if (counts.pages > 0) {
      push("interior", "warn", `${counts.renderedPages}/${counts.pages} pages rendered (KDP print requires at least 24 pages).`);
    } else {
      push("interior", "fail", "No comic/illustrated pages scripted yet.");
    }
  } else if (book.format === "bundle") {
    if (book.bundleBookIds.length >= 2) {
      push("interior", "pass", `Box set bundle links ${book.bundleBookIds.length} child books.`);
    } else {
      push("interior", "fail", "Select at least 2 books to compile into this bundle.");
    }
  } else if (counts.chapters >= 1) {
    push("interior", "pass", `${counts.chapters} chapter(s) drafted.`);
  } else {
    push("interior", "fail", "No manuscript chapters drafted yet.");
  }

  const ai = book.aiDisclosure;
  if (ai.text && ai.images) {
    push("ai_disclosure", "pass", `KDP AI disclosure recorded (text: ${ai.text}, images: ${ai.images}).`);
  } else {
    push("ai_disclosure", "fail", "Record KDP mandatory AI-generated content disclosure (text & images) before upload.");
  }

  const passCount = checks.filter((c) => c.severity === "pass").length;
  const warnCount = checks.filter((c) => c.severity === "warn").length;
  const failCount = checks.filter((c) => c.severity === "fail").length;
  return { ready: failCount === 0, passCount, warnCount, failCount, checks };
}

export interface ParsedKdpRow {
  asin: string;
  title: string;
  marketplace: string;
  edition: "ebook" | "paperback" | "hardcover" | "kenp";
  periodDate: string;
  unitsSold: number;
  kenpRead: number;
  royaltyCents: number;
  kenpPayoutCents: number;
  adSpendCents: number;
  currency: string;
}

function parseCsvLine(line: string, delim: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

const centsOf = (raw: string | undefined): number => {
  if (!raw) return 0;
  const cleaned = raw.replace(/[^0-9.-]/g, "");
  const n = Number.parseFloat(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};

const intOf = (raw: string | undefined): number => {
  if (!raw) return 0;
  const n = Number.parseInt(raw.replace(/[^0-9-]/g, ""), 10);
  return Number.isFinite(n) ? n : 0;
};

/** Parses KDP Royalties / Orders / KENP CSV or TSV exports into normalized rows. */
export function parseKdpRoyaltyCsv(rawText: string): ParsedKdpRow[] {
  const lines = rawText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return [];
  const delim = lines[0]!.includes("\t") ? "\t" : ",";
  const headers = parseCsvLine(lines[0]!, delim).map((h) => h.toLowerCase());
  const col = (...candidates: string[]) => headers.findIndex((h) => candidates.some((c) => h.includes(c)));

  const idxDate = col("date", "period", "day", "month");
  const idxTitle = col("title", "book");
  const idxAsin = col("asin", "isbn");
  const idxMkt = col("marketplace", "store", "country");
  const idxEdition = col("transaction", "format", "edition", "type");
  const idxUnits = col("net units", "units", "orders", "quantity");
  const idxKenp = col("kenp", "pages read");
  const idxRoyalty = col("royalty", "earnings", "payout");
  const idxKenpPay = col("kenp payout", "ku payout");
  const idxAdSpend = col("ad spend", "spend", "ads");
  const idxCur = col("currency");

  const today = new Date().toISOString().slice(0, 10);
  const rows: ParsedKdpRow[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = parseCsvLine(lines[i]!, delim);
    if (cells.length < 2) continue;
    const rawEd = (idxEdition >= 0 ? cells[idxEdition] : "")?.toLowerCase() ?? "";
    const kenpRead = idxKenp >= 0 ? intOf(cells[idxKenp]) : 0;
    const edition: ParsedKdpRow["edition"] = rawEd.includes("hardcover")
      ? "hardcover"
      : rawEd.includes("paperback") || rawEd.includes("print")
        ? "paperback"
        : rawEd.includes("kenp") || (kenpRead > 0 && intOf(cells[idxUnits]) === 0)
          ? "kenp"
          : "ebook";
    const mktRaw = (idxMkt >= 0 ? cells[idxMkt] : "US")?.toUpperCase() ?? "US";
    const marketplace = mktRaw.includes("CO.UK") || mktRaw === "UK"
      ? "UK"
      : mktRaw.includes(".DE") || mktRaw === "DE"
        ? "DE"
        : mktRaw.includes(".FR") || mktRaw === "FR"
          ? "FR"
          : mktRaw.includes(".ES") || mktRaw === "ES"
            ? "ES"
            : mktRaw.includes(".CA") || mktRaw === "CA"
              ? "CA"
              : mktRaw.includes(".AU") || mktRaw === "AU"
                ? "AU"
                : "US";
    const royaltyCents = idxRoyalty >= 0 ? centsOf(cells[idxRoyalty]) : 0;
    const kenpPayoutCents = idxKenpPay >= 0 ? centsOf(cells[idxKenpPay]) : edition === "kenp" ? royaltyCents : 0;
    rows.push({
      asin: (idxAsin >= 0 ? cells[idxAsin] : "") ?? "",
      title: (idxTitle >= 0 ? cells[idxTitle] : "") ?? "",
      marketplace,
      edition,
      periodDate: (idxDate >= 0 && cells[idxDate] ? cells[idxDate]! : today).slice(0, 10),
      unitsSold: idxUnits >= 0 ? intOf(cells[idxUnits]) : 0,
      kenpRead,
      royaltyCents: edition === "kenp" && idxKenpPay < 0 ? 0 : royaltyCents,
      kenpPayoutCents,
      adSpendCents: idxAdSpend >= 0 ? centsOf(cells[idxAdSpend]) : 0,
      currency: ((idxCur >= 0 && cells[idxCur]) ? cells[idxCur]! : "USD").toUpperCase().slice(0, 3),
    });
  }
  return rows;
}

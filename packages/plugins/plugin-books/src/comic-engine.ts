/**
 * Nano Banana 3 Comic / Illustrated Book Prompt Builder & KDP Submission Package Compiler.
 * Mirrors and extends the Gemini Notebook Comics workflow for print-ready KDP publishing:
 * consistent character reference bibles (up to 14 Studio refs), multi-panel dynamic gutters,
 * editable SVG speech bubbles (`svg_layering`), wrap covers, A+ modules, and box-set bundles.
 */
import {
  COMIC_ART_STYLES,
  COMIC_LAYOUTS,
  type BibleEntryRecord,
  type BookPageRecord,
  type BookRecord,
  type ChapterRecord,
  type ComicPanel,
} from "./domain.js";
import { calculateKdpCoverSpec, runKdpPreflight } from "./kdp-math.js";

const GUTTER_DIRECTIVES: Record<BookPageRecord["gutterStyle"], string> = {
  clean: "crisp uniform white panel borders and balanced comic page margins",
  "dynamic-bolt": "dramatic angled comic panel dividers with stylized lightning-bolt gutter split between contrasting scenes",
  borderless: "edge-to-edge full-bleed cinematic panels with soft atmospheric transitions",
  "watercolor-bleed": "soft organic watercolor vignette bleed between panels with crisp narrative text boxes",
};

export interface ComicPagePromptResult {
  prompt: string;
  recommendedModel: "gemini-nano-banana-3";
  recommendedRatio: string;
  recommendedResolution: "2K" | "4K";
  recommendedTask?: "svg_layering";
  referenceAssetIds: string[];
}

/** Builds a Nano Banana 3 prompt for a full multi-panel comic or illustrated book page. */
export function buildComicPagePrompt(input: {
  book: Pick<BookRecord, "title" | "language" | "trimSize" | "format">;
  page: Pick<BookPageRecord, "pageNumber" | "layoutTemplate" | "gutterStyle" | "artStyle" | "panels" | "referenceAssetIds" | "promptOverride">;
  bible: readonly Pick<BibleEntryRecord, "entryType" | "name" | "summary" | "visualPrompt" | "referenceAssetIds">[];
  editableSvg?: boolean;
}): ComicPagePromptResult {
  if (input.page.promptOverride.trim()) {
    return {
      prompt: input.page.promptOverride.trim(),
      recommendedModel: "gemini-nano-banana-3",
      recommendedRatio: input.book.trimSize === "8.5x8.5" ? "1:1" : "2:3",
      recommendedResolution: "4K",
      ...(input.editableSvg ? { recommendedTask: "svg_layering" as const } : {}),
      referenceAssetIds: mergeRefs(input.page.referenceAssetIds, input.bible),
    };
  }

  const style = COMIC_ART_STYLES.find((s) => s.id === input.page.artStyle) ?? COMIC_ART_STYLES[0]!;
  const layout = COMIC_LAYOUTS.find((l) => l.id === input.page.layoutTemplate) ?? COMIC_LAYOUTS[1]!;
  const gutter = GUTTER_DIRECTIVES[input.page.gutterStyle] ?? GUTTER_DIRECTIVES.clean;

  const chars = input.bible
    .filter((b) => b.entryType === "character" || b.entryType === "style")
    .slice(0, 6)
    .map((b) => `${b.name}: ${b.visualPrompt || b.summary}`)
    .join(" | ");

  const panelLines = input.page.panels.map((p: ComicPanel, idx: number) => {
    const bits: string[] = [`Panel ${p.panelNumber || idx + 1} (${p.shot || "medium shot"}): ${p.visual}`];
    if (p.caption?.trim()) bits.push(`Narrative box: "${p.caption.trim()}"`);
    if (p.dialogue?.length) {
      const lines = p.dialogue
        .map((d) => `${d.speaker} (${d.style ?? "speech"} bubble): "${d.text}"`)
        .join("; ");
      bits.push(lines);
    }
    if (p.sfx?.trim()) bits.push(`Hand-lettered SFX: "${p.sfx.trim()}"`);
    return bits.join(". ");
  });

  const langNote = input.book.language && input.book.language !== "en"
    ? ` Render all dialogue and captions cleanly in language code "${input.book.language}".`
    : "";
  const svgNote = input.editableSvg
    ? " Output clean layered SVG with separate editable <text> speech bubbles, narration boxes, and panel artwork groups so copy can be edited or translated without regenerating the illustration."
    : " Render ultra-crisp, perfectly spelled hand-lettered comic typography inside clean speech bubbles and narrative caption boxes with generous print-safe margins (0.375 inch clear of all edges).";

  const prompt = [
    `Print-ready ${input.book.format === "illustrated" ? "illustrated book" : "graphic novel comic"} page ${input.page.pageNumber} for "${input.book.title}".`,
    `Layout: ${layout.label}, ${gutter}.`,
    `Art direction: ${style.prompt}.`,
    chars ? `Character & style bible (maintain exact visual continuity with attached reference images): ${chars}.` : "",
    panelLines.length ? `Sequential panels: ${panelLines.join(" || ")}` : "Single establishing illustrated scene.",
    `No watermarks, no page numbers unless requested, zero clipped text.${langNote}${svgNote}`,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    prompt,
    recommendedModel: "gemini-nano-banana-3",
    recommendedRatio: input.book.trimSize === "8.5x8.5" ? "1:1" : input.book.trimSize === "8.5x11" ? "3:4" : "2:3",
    recommendedResolution: "4K",
    ...(input.editableSvg ? { recommendedTask: "svg_layering" as const } : {}),
    referenceAssetIds: mergeRefs(input.page.referenceAssetIds, input.bible),
  };
}

function mergeRefs(pageRefs: readonly string[], bible: readonly Pick<BibleEntryRecord, "referenceAssetIds">[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of [...pageRefs, ...bible.flatMap((b) => b.referenceAssetIds)]) {
    if (id && !seen.has(id) && out.length < 14) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Prompt to generate a consistent multi-angle Character Turnaround Sheet in Nano Banana 3 (for the Book Bible). */
export function buildCharacterSheetPrompt(name: string, description: string, artStyleId: string): string {
  const style = COMIC_ART_STYLES.find((s) => s.id === artStyleId) ?? COMIC_ART_STYLES[0]!;
  return `Character design turnaround reference sheet for "${name}": ${description}. Show front view, 3/4 view, side profile, and 3 facial expressions (determined, surprised, smiling) arranged neatly on a clean neutral off-white background with color swatch dots in the corner. Style: ${style.prompt}. Keep outfit, proportions, and colors 100% identical across every pose. No watermarks.`;
}

/** Prompt for a front eBook cover or full KDP print wrap cover in Nano Banana 3. */
export function buildCoverPrompt(book: Pick<BookRecord, "title" | "subtitle" | "authorName" | "format" | "trimSize" | "targetPages" | "paperStock">, artDirection: string, kind: "ebook" | "wrap"): { prompt: string; spec: ReturnType<typeof calculateKdpCoverSpec> } {
  const spec = calculateKdpCoverSpec(book.trimSize, book.targetPages, book.paperStock);
  const titleBlock = `Title: "${book.title}"${book.subtitle ? `, Subtitle: "${book.subtitle}"` : ""}, Author: "${book.authorName || "Author"}".`;
  if (kind === "wrap") {
    return {
      spec,
      prompt: `Full KDP print wrap-around book cover layout (${spec.fullWidthIn}in × ${spec.fullHeightIn}in at 300 DPI, spine width ${spec.spineWidthIn}in). Right half = bold front cover with ${titleBlock} Center = clean spine${spec.spineTextAllowed ? ` carrying vertical title "${book.title}"` : " (leave spine text-free, under 79 pages)"}. Left half = atmospheric back cover with quiet upper space for blurb text and a clear 2.0in × 1.2in blank lower-right safe box for the KDP ISBN barcode. Art direction: ${artDirection}. 0.125in bleed all around, crisp editorial typography, bestseller bookstore quality.`,
    };
  }
  return {
    spec,
    prompt: `Bestselling Amazon Kindle eBook front cover (1600×2560 portrait composition, high thumbnail readability at small size). ${titleBlock} Format: ${book.format}. Art direction: ${artDirection}. Crisp bold hierarchy, balanced negative space, zero watermarks or mockup borders.`,
  };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Compiles a print-ready HTML/CSS (@page KDP trim size) preview & manuscript bundle for prose or comic books. */
export function buildBookPrintHtml(input: {
  book: BookRecord;
  chapters: readonly ChapterRecord[];
  pages: readonly BookPageRecord[];
  seriesBooks?: readonly Pick<BookRecord, "title" | "seriesOrder" | "kdpUrl">[];
}): string {
  const spec = calculateKdpCoverSpec(input.book.trimSize, input.book.targetPages, input.book.paperStock);
  const isVisual = input.book.format === "comic" || input.book.format === "illustrated";

  const bodySections = isVisual
    ? input.pages
        .slice()
        .sort((a, b) => a.pageNumber - b.pageNumber)
        .map(
          (p) => `<section class="page comic-page" data-page="${p.pageNumber}">
  <header class="page-meta">Page ${p.pageNumber} · ${escapeHtml(p.layoutTemplate)} · ${escapeHtml(p.status)}</header>
  ${p.studioAssetId ? `<p class="asset-ref">Studio Asset ID: <code>${escapeHtml(p.studioAssetId)}</code>${p.svgAssetId ? ` · Editable SVG: <code>${escapeHtml(p.svgAssetId)}</code>` : ""}</p>` : ""}
  <div class="panels">${p.panels
    .map(
      (pan) => `<article class="panel"><strong>Panel ${pan.panelNumber} (${escapeHtml(pan.shot)})</strong><p>${escapeHtml(pan.visual)}</p>${pan.caption ? `<blockquote>${escapeHtml(pan.caption)}</blockquote>` : ""}${
        pan.dialogue?.length
          ? `<ul>${pan.dialogue.map((d) => `<li><b>${escapeHtml(d.speaker)}:</b> ${escapeHtml(d.text)}</li>`).join("")}</ul>`
          : ""
      }</article>`,
    )
    .join("")}</div>
</section>`,
        )
        .join("\n")
    : input.chapters
        .slice()
        .sort((a, b) => a.position - b.position)
        .map(
          (ch) => `<section class="page chapter">
  <h2>Chapter ${ch.position}: ${escapeHtml(ch.title)}</h2>
  <div class="prose">${escapeHtml(ch.contentMd || ch.outline).replace(/\n\n+/g, "</p><p>").replace(/^/, "<p>").replace(/$/, "</p>")}</div>
</section>`,
        )
        .join("\n");

  const nextBooks = (input.seriesBooks ?? [])
    .filter((b) => (b.seriesOrder ?? 0) > (input.book.seriesOrder ?? 0))
    .map((b) => `<li>Book ${b.seriesOrder}: <strong>${escapeHtml(b.title)}</strong>${b.kdpUrl ? ` — ${escapeHtml(b.kdpUrl)}` : ""}</li>`)
    .join("");

  return `<!doctype html>
<html lang="${escapeHtml(input.book.language || "en")}">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(input.book.title)}</title>
<style>
@page { size: ${spec.trimWidthIn}in ${spec.trimHeightIn}in; margin: ${input.book.bleed ? "0.25in" : "0.625in"}; }
body { font-family: Georgia, serif; color: #111; line-height: 1.55; margin: 0 auto; max-width: 720px; padding: 24px; }
.title-page { page-break-after: always; text-align: center; padding: 80px 20px; }
.page { page-break-after: always; margin-bottom: 32px; }
.panel { border: 1px solid #d4d4d8; border-radius: 6px; padding: 10px 12px; margin: 8px 0; }
.page-meta { font-family: system-ui, sans-serif; font-size: 11px; color: #666; text-transform: uppercase; letter-spacing: 0.05em; }
</style>
</head>
<body>
<section class="title-page">
  <h1>${escapeHtml(input.book.title)}</h1>
  ${input.book.subtitle ? `<h3>${escapeHtml(input.book.subtitle)}</h3>` : ""}
  <p>by ${escapeHtml(input.book.authorName || "Author")}</p>
</section>
${bodySections}
${nextBooks ? `<section class="page back-matter"><h2>Continue the Series</h2><ul>${nextBooks}</ul></section>` : ""}
</body>
</html>`;
}

/** Structured KDP Submission Kit (ready for manual KDP upload OR pib-browser Bookshelf draft autofill). */
export function buildKdpSubmissionKit(input: {
  book: BookRecord;
  chapters: readonly ChapterRecord[];
  pages: readonly BookPageRecord[];
  childBooks?: readonly BookRecord[];
}) {
  const renderedPages = input.pages.filter((p) => Boolean(p.studioAssetId)).length;
  const preflight = runKdpPreflight(input.book, {
    chapters: input.chapters.length,
    pages: input.pages.length,
    renderedPages,
  });
  const coverSpec = calculateKdpCoverSpec(input.book.trimSize, input.book.targetPages, input.book.paperStock);
  return {
    schema: "pib.kdp.submission.v1",
    generatedAt: new Date().toISOString(),
    bookId: input.book.id,
    title: input.book.title,
    subtitle: input.book.subtitle,
    authorName: input.book.authorName,
    format: input.book.format,
    language: input.book.language,
    seriesId: input.book.seriesId,
    seriesOrder: input.book.seriesOrder,
    descriptionHtml: input.book.descriptionHtml,
    categories: input.book.categories.slice(0, 3),
    keywords: input.book.keywords.slice(0, 7),
    pricing: {
      currency: input.book.currency,
      ebookPrice: Number((input.book.ebookPriceCents / 100).toFixed(2)),
      printListPrice: Number((input.book.listPriceCents / 100).toFixed(2)),
      kdpSelectEnrolled: input.book.kdpSelectEnrolled,
    },
    aiDisclosure: input.book.aiDisclosure,
    printSpec: coverSpec,
    assets: {
      coverAssetId: input.book.coverAssetId,
      wrapCoverAssetId: input.book.wrapCoverAssetId,
      aplusAssetIds: input.book.aplusAssetIds,
      pageAssetIds: input.pages.map((p) => ({ page: p.pageNumber, png: p.studioAssetId, svg: p.svgAssetId })),
    },
    ...(input.childBooks?.length
      ? {
          bundleBooks: input.childBooks.map((b, idx) => ({
            order: idx + 1,
            id: b.id,
            title: b.title,
            asin: b.asin,
          })),
        }
      : {}),
    preflight,
    publishPolicy: "stage_draft_only_human_clicks_publish",
  };
}

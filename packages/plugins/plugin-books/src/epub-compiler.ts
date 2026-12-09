/**
 * Zero-dependency EPUB 3 & Box-Set Omnibus binary compiler + Amazon KDP A+ Content Kit builder.
 * Produces real, valid .epub archives (uncompressed `mimetype` first per OCF spec + deflated XHTML/OPF/NAV)
 * directly in Node using built-in `node:zlib` — ready for Kindle Previewer, Apple Books, and KDP upload.
 */
import { deflateRawSync } from "node:zlib";
import type { BookPageRecord, BookRecord, ChapterRecord } from "./domain.js";
import type { BookMediaAsset } from "./pdf-compiler.js";

// --- Minimal Spec-Compliant ZIP Writer (STORE for `mimetype`, DEFLATE for everything else) ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  data: Buffer;
  store?: boolean;
}

function buildZip(entries: readonly ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const method = e.store ? 0 : 8;
    const comp = e.store ? e.data : deflateRawSync(e.data);
    const crc = crc32(e.data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function escXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function mdToXhtmlParagraphs(md: string): string {
  const blocks = md.trim().split(/\n\n+/);
  return blocks
    .map((b) => {
      const t = b.trim();
      if (!t) return "";
      if (t.startsWith("### ")) return `<h3>${escXml(t.slice(4))}</h3>`;
      if (t.startsWith("## ")) return `<h2>${escXml(t.slice(3))}</h2>`;
      if (t.startsWith("# ")) return `<h1>${escXml(t.slice(2))}</h1>`;
      return `<p>${escXml(t).replace(/\n/g, "<br/>")}</p>`;
    })
    .filter(Boolean)
    .join("\n");
}

function xhtmlDoc(title: string, lang: string, body: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escXml(lang)}" lang="${escXml(lang)}">
<head>
  <meta charset="utf-8"/>
  <title>${escXml(title)}</title>
  <link rel="stylesheet" type="text/css" href="styles.css"/>
</head>
<body>
${body}
</body>
</html>`;
}

export interface CompiledEpubResult {
  filename: string;
  mime: "application/epub+zip";
  bytes: number;
  base64: string;
  sectionCount: number;
  isBundle: boolean;
  childBooksIncluded: number;
  fixedLayout: boolean;
  embeddedImageCount: number;
}

export interface EpubBookContent {
  book: BookRecord;
  chapters: readonly ChapterRecord[];
  pages: readonly BookPageRecord[];
  media?: readonly BookMediaAsset[];
}

/**
 * Compiles either a standalone book (Reflowable Prose OR Fixed-Layout Image-Embedded Comic EPUB 3)
 * or a multi-book Box-Set Omnibus into a valid EPUB 3 binary archive with automatic series back-matter.
 */
export function compileBookEpub(input: {
  book: BookRecord;
  chapters: readonly ChapterRecord[];
  pages: readonly BookPageRecord[];
  media?: readonly BookMediaAsset[];
  seriesBooks?: readonly Pick<BookRecord, "id" | "title" | "seriesOrder" | "kdpUrl">[];
  childContents?: readonly EpubBookContent[];
  readerMagnetUrl?: string;
}): CompiledEpubResult {
  const lang = (input.book.language || "en").toLowerCase();
  const slug = input.book.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "book";
  const isBundle = input.book.format === "bundle" && (input.childContents?.length ?? 0) > 0;

  const spineItems: Array<{ id: string; href: string; title: string; xhtml: string }> = [];
  const imageItems: Array<{ id: string; href: string; mime: string; data: Buffer; isCover?: boolean }> = [];

  const coverAsset = (input.media ?? []).find((m) => m.role === "cover");
  if (coverAsset) {
    const ext = coverAsset.mime === "image/png" ? "png" : "jpg";
    imageItems.push({
      id: "cover-image",
      href: `images/cover.${ext}`,
      mime: coverAsset.mime,
      data: Buffer.from(coverAsset.base64Data, "base64"),
      isCover: true,
    });
  }

  const allMedia = isBundle
    ? (input.childContents ?? []).flatMap((c) => c.media ?? [])
    : (input.media ?? []);
  const fixedLayout = (input.book.format === "comic" || input.book.format === "illustrated") && allMedia.some((m) => m.role === "page");

  // 1. Title & Copyright page
  spineItems.push({
    id: "title-page",
    href: "title.xhtml",
    title: input.book.title,
    xhtml: xhtmlDoc(
      input.book.title,
      lang,
      `<section class="title-page">
  ${coverAsset ? `<p><img src="images/cover.${coverAsset.mime === "image/png" ? "png" : "jpg"}" alt="${escXml(input.book.title)}" style="max-width:75%;max-height:60vh;"/></p>` : ""}
  <h1>${escXml(input.book.title)}</h1>
  ${input.book.subtitle ? `<p class="subtitle">${escXml(input.book.subtitle)}</p>` : ""}
  <p class="author">By ${escXml(input.book.authorName || "Author")}</p>
  <hr/>
  <p class="copyright">Copyright © ${new Date().getUTCFullYear()} ${escXml(input.book.authorName || "Publisher")}. All rights reserved.${input.book.isbn ? ` ISBN: ${escXml(input.book.isbn)}.` : ""}</p>
</section>`,
    ),
  });

  const appendBookSections = (content: EpubBookContent, prefix: string, includeDivider: boolean) => {
    const isVisual = content.book.format === "comic" || content.book.format === "illustrated";
    const pageImgByNum = new Map<number, BookMediaAsset>();
    for (const m of content.media ?? []) {
      if (m.role === "page" && m.pageNumber !== null) pageImgByNum.set(m.pageNumber, m);
    }

    if (includeDivider) {
      spineItems.push({
        id: `${prefix}-divider`,
        href: `${prefix}-divider.xhtml`,
        title: content.book.title,
        xhtml: xhtmlDoc(
          content.book.title,
          lang,
          `<section class="book-divider">
  <p class="eyebrow">Included in this Box Set</p>
  <h1>${escXml(content.book.title)}</h1>
  ${content.book.subtitle ? `<p class="subtitle">${escXml(content.book.subtitle)}</p>` : ""}
</section>`,
        ),
      });
    }
    if (isVisual) {
      const sorted = content.pages.slice().sort((a, b) => a.pageNumber - b.pageNumber);
      const pageNums = sorted.length ? sorted.map((p) => p.pageNumber) : [...pageImgByNum.keys()].sort((a, b) => a - b);
      for (const pageNum of pageNums) {
        const p = sorted.find((x) => x.pageNumber === pageNum);
        const imgAsset = pageImgByNum.get(pageNum);
        if (imgAsset) {
          const ext = imgAsset.mime === "image/png" ? "png" : "jpg";
          const imgId = `${prefix}-img-${pageNum}`;
          const imgHref = `images/${prefix}-page-${String(pageNum).padStart(3, "0")}.${ext}`;
          imageItems.push({ id: imgId, href: imgHref, mime: imgAsset.mime, data: Buffer.from(imgAsset.base64Data, "base64") });
          const vw = imgAsset.width || 1600;
          const vh = imgAsset.height || 2400;
          spineItems.push({
            id: `${prefix}-page-${pageNum}`,
            href: `${prefix}-page-${pageNum}.xhtml`,
            title: `${includeDivider ? `${content.book.title} — ` : ""}Page ${pageNum}`,
            xhtml: `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${escXml(lang)}" lang="${escXml(lang)}">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=${vw}, height=${vh}"/>
  <title>Page ${pageNum}</title>
  <style>html,body{margin:0;padding:0;width:${vw}px;height:${vh}px;overflow:hidden;}img{display:block;width:100%;height:100%;object-fit:contain;}</style>
</head>
<body><img src="${escXml(imgHref)}" alt="${escXml(`${content.book.title} Page ${pageNum}`)}"/></body>
</html>`,
          });
          continue;
        }

        const panelsHtml = (p?.panels ?? [])
          .map(
            (pan) => `<div class="panel">
  <p class="shot"><strong>Panel ${pan.panelNumber}</strong> (${escXml(pan.shot)})</p>
  <p>${escXml(pan.visual)}</p>
  ${pan.caption ? `<blockquote class="caption">${escXml(pan.caption)}</blockquote>` : ""}
  ${pan.dialogue?.length ? `<ul class="dialogue">${pan.dialogue.map((d) => `<li><strong>${escXml(d.speaker)}:</strong> ${escXml(d.text)}</li>`).join("")}</ul>` : ""}
</div>`,
          )
          .join("\n");
        spineItems.push({
          id: `${prefix}-page-${pageNum}`,
          href: `${prefix}-page-${pageNum}.xhtml`,
          title: `${includeDivider ? `${content.book.title} — ` : ""}Page ${pageNum}`,
          xhtml: xhtmlDoc(
            `Page ${pageNum}`,
            lang,
            `<section class="comic-page">
  <h2>Page ${pageNum}</h2>
  ${p?.studioAssetId ? `<p class="asset-note">Studio Artwork Ref: ${escXml(p.studioAssetId)}</p>` : ""}
  ${panelsHtml || "<p>(Illustrated spread)</p>"}
</section>`,
          ),
        });
      }
    } else {
      const sorted = content.chapters.slice().sort((a, b) => a.position - b.position);
      for (const ch of sorted) {
        spineItems.push({
          id: `${prefix}-ch-${ch.position}`,
          href: `${prefix}-ch-${ch.position}.xhtml`,
          title: `${includeDivider ? `${content.book.title}: ` : ""}Chapter ${ch.position}: ${ch.title}`,
          xhtml: xhtmlDoc(
            ch.title,
            lang,
            `<section class="chapter">
  <h1>Chapter ${ch.position}: ${escXml(ch.title)}</h1>
  ${mdToXhtmlParagraphs(ch.contentMd || ch.outline || "Chapter content pending.")}
</section>`,
          ),
        });
      }
    }
  };

  if (isBundle && input.childContents) {
    input.childContents.forEach((child, idx) => appendBookSections(child, `book${idx + 1}`, true));
  } else {
    appendBookSections({ book: input.book, chapters: input.chapters, pages: input.pages, media: input.media }, "main", false);
  }

  // Automatic Series Back-Matter & Reader Magnet Page
  const nextSeriesBooks = (input.seriesBooks ?? []).filter(
    (b) => b.id !== input.book.id && (b.seriesOrder ?? 999) > (input.book.seriesOrder ?? 0),
  );
  if (nextSeriesBooks.length > 0 || input.readerMagnetUrl) {
    spineItems.push({
      id: "back-matter",
      href: "back-matter.xhtml",
      title: "Continue the Series & Free Bonus",
      xhtml: xhtmlDoc(
        "Continue the Series",
        lang,
        `<section class="back-matter">
  <h2>Thank You for Reading!</h2>
  <p>If you enjoyed <em>${escXml(input.book.title)}</em>, a quick honest review on Amazon helps independent creators reach more readers.</p>
  ${
    nextSeriesBooks.length
      ? `<h3>Continue the Series</h3><ul>${nextSeriesBooks
          .map((b) => `<li><strong>Book ${b.seriesOrder ?? ""}: ${escXml(b.title)}</strong>${b.kdpUrl ? ` — <a href="${escXml(b.kdpUrl)}">Read on Amazon</a>` : ""}</li>`)
          .join("")}</ul>`
      : ""
  }
  ${
    input.readerMagnetUrl
      ? `<h3>Get Your Free Bonus Chapter</h3><p>Download the exclusive bonus episode &amp; character art pack: <a href="${escXml(input.readerMagnetUrl)}">${escXml(input.readerMagnetUrl)}</a></p>`
      : ""
  }
</section>`,
      ),
    });
  }

  const navXhtml = xhtmlDoc(
    "Table of Contents",
    lang,
    `<nav epub:type="toc" id="toc">
  <h1>Contents</h1>
  <ol>
    ${spineItems.map((s) => `<li><a href="${escXml(s.href)}">${escXml(s.title)}</a></li>`).join("\n    ")}
  </ol>
</nav>`,
  );

  const modified = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const contentOpf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id"${fixedLayout ? ' prefix="rendition: http://www.idpf.org/vocab/rendition/#"' : ""}>
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">urn:uuid:${escXml(input.book.id)}</dc:identifier>
    <dc:title>${escXml(input.book.title)}</dc:title>
    <dc:creator>${escXml(input.book.authorName || "Author")}</dc:creator>
    <dc:language>${escXml(lang)}</dc:language>
    <meta property="dcterms:modified">${modified}</meta>${fixedLayout ? '\n    <meta property="rendition:layout">pre-paginated</meta>\n    <meta property="rendition:spread">auto</meta>' : ""}
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles.css" media-type="text/css"/>
    ${imageItems.map((im) => `<item id="${escXml(im.id)}" href="${escXml(im.href)}" media-type="${escXml(im.mime)}"${im.isCover ? ' properties="cover-image"' : ""}/>`).join("\n    ")}
    ${spineItems.map((s) => `<item id="${escXml(s.id)}" href="${escXml(s.href)}" media-type="application/xhtml+xml"/>`).join("\n    ")}
  </manifest>
  <spine>
    ${spineItems.map((s) => `<itemref idref="${escXml(s.id)}"/>`).join("\n    ")}
  </spine>
</package>`;

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const stylesCss = `body { font-family: Georgia, serif; line-height: 1.55; margin: 1.2em; color: #18181b; }
.title-page, .book-divider { text-align: center; margin-top: 22%; page-break-after: always; }
.subtitle { font-style: italic; color: #52525b; }
.copyright { font-size: 0.85em; color: #71717a; margin-top: 2em; }
.panel { border: 1px solid #d4d4d8; border-radius: 6px; padding: 0.6em 0.8em; margin: 0.6em 0; }
.caption { background: #f4f4f5; padding: 0.4em 0.6em; border-left: 3px solid #27272a; margin: 0.4em 0; }`;

  const entries: ZipEntry[] = [
    { name: "mimetype", data: Buffer.from("application/epub+zip", "ascii"), store: true },
    { name: "META-INF/container.xml", data: Buffer.from(containerXml, "utf8") },
    { name: "OEBPS/content.opf", data: Buffer.from(contentOpf, "utf8") },
    { name: "OEBPS/nav.xhtml", data: Buffer.from(navXhtml, "utf8") },
    { name: "OEBPS/styles.css", data: Buffer.from(stylesCss, "utf8") },
    ...imageItems.map((im) => ({ name: `OEBPS/${im.href}`, data: im.data, store: im.mime === "image/jpeg" })),
    ...spineItems.map((s) => ({ name: `OEBPS/${s.href}`, data: Buffer.from(s.xhtml, "utf8") })),
  ];

  const zipBuf = buildZip(entries);
  return {
    filename: `${slug}${isBundle ? "-box-set" : ""}.epub`,
    mime: "application/epub+zip",
    bytes: zipBuf.length,
    base64: zipBuf.toString("base64"),
    sectionCount: spineItems.length,
    isBundle,
    childBooksIncluded: isBundle ? (input.childContents?.length ?? 0) : 0,
    fixedLayout,
    embeddedImageCount: imageItems.length,
  };
}

export interface APlusModuleSpec {
  slot: number;
  kdpModuleType: string;
  dimensions: string;
  headline: string;
  bodyCopy: string;
  studioNanoBanana3Prompt: string;
}

/** Generates a complete 5-module Amazon KDP A+ Content plan + Nano Banana 3 prompts for Studio. */
export function buildAPlusContentKit(input: {
  book: BookRecord;
  seriesBooks?: readonly Pick<BookRecord, "title" | "seriesOrder" | "format">[];
  characterNames?: readonly string[];
}): APlusModuleSpec[] {
  const b = input.book;
  const chars = input.characterNames?.length ? input.characterNames.slice(0, 3) : ["Protagonist", "Setting", "Key Lesson"];
  const isVisual = b.format === "comic" || b.format === "illustrated";
  return [
    {
      slot: 1,
      kdpModuleType: "Standard Image & Light Text Overlay (Hero Banner)",
      dimensions: "970 × 600 px",
      headline: b.title,
      bodyCopy: b.subtitle || `A standout ${b.format} crafted for curious readers.`,
      studioNanoBanana3Prompt: `Wide 970x600 Amazon A+ Content hero banner showcasing "${b.title}" (${b.format}). Dramatic atmospheric scene on the right two-thirds, clean soft readable gradient on the left third for headline overlay. Match attached book cover & character reference sheets. Zero watermarks, bookstore quality.`,
    },
    {
      slot: 2,
      kdpModuleType: "Standard Three Images & Text (Inside the Book)",
      dimensions: "3 × (300 × 300 px)",
      headline: isVisual ? "Meet the Characters & World" : "What Readers Master Inside",
      bodyCopy: chars.join(" · "),
      studioNanoBanana3Prompt: `Three cohesive square 300x300 Amazon A+ feature tiles highlighting ${chars.join(", ")} from "${b.title}". Crisp framing, consistent color palette with the cover, instant visual clarity at mobile size.`,
    },
    {
      slot: 3,
      kdpModuleType: "Standard Single Image & Sidebar (3D Book Mockup + Bullets)",
      dimensions: "300 × 400 px",
      headline: `Why Readers Love ${b.title}`,
      bodyCopy: `• ${b.targetPages} crisp pages (${b.trimSize} trim)\n• ${isVisual ? "Vivid full-color artwork & readable dialogue" : "Actionable frameworks, examples & checklists"}\n• Ideal for ${b.categories[0] ?? "readers & classrooms"}`,
      studioNanoBanana3Prompt: `Studio product photograph of "${b.title}" printed book standing at a slight 3/4 angle on a clean warm wooden desk with soft morning window shadows, realistic paper thickness for ${b.targetPages} pages, transparent-clean editorial styling.`,
    },
    {
      slot: 4,
      kdpModuleType: "Standard Comparison Chart (Series Cross-Sell)",
      dimensions: "150 × 300 px per column",
      headline: "Explore the Complete Series",
      bodyCopy: (input.seriesBooks?.length ? input.seriesBooks : [{ title: b.title, seriesOrder: 1, format: b.format }])
        .map((s) => `Book ${s.seriesOrder ?? 1}: ${s.title} (${s.format})`)
        .join(" | "),
      studioNanoBanana3Prompt: `Clean upright front-cover thumbnails for the "${b.title}" series comparison chart on Amazon A+ Content, unified typography spine and matching series badge.`,
    },
    {
      slot: 5,
      kdpModuleType: "Standard Image Header with Text (From the Imprint)",
      dimensions: "970 × 600 px",
      headline: `Published by ${b.authorName || "Our Imprint"}`,
      bodyCopy: "Collect the whole series and grab our free companion bonus pack via the link inside the back cover.",
      studioNanoBanana3Prompt: `Warm editorial wide 970x600 banner showing an open spread of "${b.title}" surrounded by subtle studio sketch tools and soft sunlight, inviting and trustworthy publishing brand feel.`,
    },
  ];
}

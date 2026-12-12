/**
 * Nano Banana 3 Layered Comic SVG Speech-Bubble Extractor & Auto-Localizer.
 * Rewrites editable `<text>` / `<tspan>` layers inside `svg_layering` comic pages
 * to translate a page into DE/ES/FR/IT/JP (or fix typos) in milliseconds without re-rendering artwork.
 */

export interface SvgTextSlot {
  index: number;
  id: string | null;
  originalText: string;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function encodeXmlText(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const TEXT_ELEM_RE = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
const TSPAN_RE = /<tspan\b([^>]*)>([\s\S]*?)<\/tspan>/gi;

/** Extracts all editable `<text>` slots from a Nano Banana 3 layered SVG. */
export function extractSvgTextSlots(svgMarkup: string): SvgTextSlot[] {
  const slots: SvgTextSlot[] = [];
  let idx = 0;
  for (const match of svgMarkup.matchAll(TEXT_ELEM_RE)) {
    const attrs = match[1] ?? "";
    const inner = match[2] ?? "";
    const idMatch = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
    const id = idMatch?.[1] ?? idMatch?.[2] ?? null;

    const tspans = [...inner.matchAll(TSPAN_RE)];
    const raw = tspans.length
      ? tspans.map((m) => decodeXmlEntities((m[2] ?? "").replace(/<[^>]+>/g, ""))).join("\n")
      : decodeXmlEntities(inner.replace(/<[^>]+>/g, ""));

    slots.push({ index: idx, id, originalText: raw.trim() });
    idx += 1;
  }
  return slots;
}

/**
 * Applies a map of translations (keyed by slot index as string `"0"`, `"1"`, ... or element `id`)
 * directly into a layered SVG while preserving all artwork, filters, shadows, and `<tspan>` positioning.
 */
export function applySvgTranslations(
  svgMarkup: string,
  translations: Record<string, string>,
): { svg: string; replacedCount: number; totalSlots: number } {
  let idx = 0;
  let replacedCount = 0;
  const svg = svgMarkup.replace(TEXT_ELEM_RE, (full, attrs: string, inner: string) => {
    const curIdx = idx;
    idx += 1;
    const idMatch = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
    const id = idMatch?.[1] ?? idMatch?.[2] ?? null;
    const nextText = translations[String(curIdx)] ?? (id ? translations[id] : undefined);
    if (typeof nextText !== "string") return full;

    replacedCount += 1;
    const tspanMatches = [...inner.matchAll(TSPAN_RE)];
    if (!tspanMatches.length) {
      return `<text${attrs}>${encodeXmlText(nextText)}</text>`;
    }
    const lines = nextText.split("\n");
    let lineCursor = 0;
    const totalTspans = tspanMatches.length;
    const nextInner = inner.replace(TSPAN_RE, (_tf, tAttrs: string) => {
      const i = lineCursor;
      lineCursor += 1;
      const chunk = i < totalTspans - 1 ? (lines[i] ?? "") : lines.slice(i).join(" ");
      return `<tspan${tAttrs}>${encodeXmlText(chunk)}</tspan>`;
    });
    return `<text${attrs}>${nextInner}</text>`;
  });

  return { svg, replacedCount, totalSlots: idx };
}

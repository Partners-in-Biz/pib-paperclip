/**
 * Text similarity for the city-page check (PAR-16197 T3). Pure: the caller passes the text of each page's `bodyHtml` fragment
 * (never the rendered page, so nav and footer do not inflate a score) and the place names to mask. Two pages that differ only
 * by the place name reduce to the same text and score 1.
 */

/** Share of 5-word shingles two pages have in common at or above which a city page is refused. */
export const REFUSE_SIMILARITY = 0.6;
/** From here up to the refuse line the page passes, with a warning in the reviewer brief. */
export const WARN_SIMILARITY = 0.45;
export const SHINGLE_WORDS = 5;

const MASK = "zzcityzz";

const normalise = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Lower-cased words of `text` with every name in `names` replaced by one fixed token (longest name first, whole words only). */
export function maskedWords(text: string, names: readonly string[]): string[] {
  let out = ` ${normalise(text)} `;
  const masks = [...new Set(names.map(normalise).filter(Boolean))].sort((a, b) => b.length - a.length);
  for (const name of masks) out = out.replace(new RegExp(`(?<=\\s)${escapeRe(name)}(?=\\s)`, "g"), ` ${MASK} `).replace(/\s+/g, " ");
  return out.split(" ").filter(Boolean);
}

export function shingles(words: readonly string[], size = SHINGLE_WORDS): Set<string> {
  const out = new Set<string>();
  if (words.length < size) {
    if (words.length > 0) out.add(words.join(" "));
    return out;
  }
  for (let i = 0; i + size <= words.length; i++) out.add(words.slice(i, i + size).join(" "));
  return out;
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  for (const s of a) if (b.has(s)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** Jaccard of the 5-word shingles of two texts after masking `names` in both. 0..1, rounded to 3 places. */
export function similarity(a: string, b: string, names: readonly string[]): number {
  return Math.round(jaccard(shingles(maskedWords(a, names)), shingles(maskedWords(b, names))) * 1000) / 1000;
}

export interface SiblingText {
  pageUrl: string;
  text: string;
}

export interface ClosestSibling {
  pageUrl: string;
  score: number;
}

/** The sibling this text is most like, or null when there are none. */
export function closestSibling(text: string, siblings: readonly SiblingText[], names: readonly string[]): ClosestSibling | null {
  let best: ClosestSibling | null = null;
  for (const s of siblings) {
    const score = similarity(text, s.text, names);
    if (!best || score > best.score) best = { pageUrl: s.pageUrl, score };
  }
  return best;
}

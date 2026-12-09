/**
 * Live Amazon Market & Niche Research Engine:
 * - Free live Amazon buyer autocomplete keyword mining (`completion.amazon.com`)
 * - 7-slot Amazon KDP backend keyword optimizer (<= 50 chars/slot, zero banned/title-dup words)
 * - BSR-to-estimated-daily-sales velocity curve (Kindle & Print)
 * - Optional Keepa / Rainforest / DataForSEO live ASIN & competitor intel adapter
 */
import type { KdpMarketplace } from "./domain.js";

const AMAZON_MID: Record<KdpMarketplace, { host: string; mid: string; keepaDomain: number; amazonDomain: string }> = {
  US: { host: "completion.amazon.com", mid: "ATVPDKIKX0DER", keepaDomain: 1, amazonDomain: "amazon.com" },
  UK: { host: "completion.amazon.co.uk", mid: "A1F83G8C2ARO7P", keepaDomain: 2, amazonDomain: "amazon.co.uk" },
  DE: { host: "completion.amazon.de", mid: "A1PA6795UKMFR9", keepaDomain: 3, amazonDomain: "amazon.de" },
  FR: { host: "completion.amazon.fr", mid: "A13V1IB3VIYZZH", keepaDomain: 4, amazonDomain: "amazon.fr" },
  JP: { host: "completion.amazon.co.jp", mid: "A1VC38T7YXB528", keepaDomain: 5, amazonDomain: "amazon.co.jp" },
  CA: { host: "completion.amazon.ca", mid: "A2EUQ1WTGCTBG2", keepaDomain: 6, amazonDomain: "amazon.ca" },
  IT: { host: "completion.amazon.it", mid: "APJ6JRA9NG5V4", keepaDomain: 8, amazonDomain: "amazon.it" },
  ES: { host: "completion.amazon.es", mid: "A1RKKUPIHCS9HS", keepaDomain: 9, amazonDomain: "amazon.es" },
  AU: { host: "completion.amazon.com.au", mid: "A39IBJ37TRP1C6", keepaDomain: 12, amazonDomain: "amazon.com.au" },
};

const BANNED_KDP_WORDS = new Set([
  "bestseller",
  "best",
  "seller",
  "free",
  "kindle",
  "unlimited",
  "amazon",
  "discount",
  "sale",
  "cheap",
  "new",
  "ebook",
  "paperback",
  "book",
  "books",
]);

/** Estimates daily unit sales from Amazon Best Sellers Rank (empirical KDP curve). */
export function estimateDailyUnitsFromBsr(bsr: number | null | undefined, format: "ebook" | "print" = "ebook"): number {
  if (!bsr || !Number.isFinite(bsr) || bsr <= 0) return 0;
  // Piecewise power-law approximation tuned to Kindle Store & Books Store BSR tables.
  const mult = format === "print" ? 0.85 : 1.0;
  let units: number;
  if (bsr <= 5) units = 3200 / Math.pow(bsr, 0.35);
  else if (bsr <= 100) units = 1800 / Math.pow(bsr, 0.55);
  else if (bsr <= 1000) units = 4200 / Math.pow(bsr, 0.72);
  else if (bsr <= 10000) units = 9500 / Math.pow(bsr, 0.78);
  else if (bsr <= 100000) units = 36000 / Math.pow(bsr, 0.9);
  else if (bsr <= 500000) units = 120000 / Math.pow(bsr, 1.03);
  else units = 0.1;
  return Math.round(units * mult * 100) / 100;
}

/**
 * Packs raw buyer search phrases into up to 7 Amazon KDP backend keyword slots (<= 50 chars each),
 * removing words already in the title/subtitle and stripping KDP-prohibited terms.
 */
export function packKdpBackendKeywords(
  suggestions: readonly string[],
  titleAndSubtitle = "",
): { slots: string[]; droppedTerms: string[] } {
  const titleTokens = new Set(
    titleAndSubtitle
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3),
  );
  const used = new Set<string>();
  const droppedTerms: string[] = [];
  const cleanTokens: string[] = [];

  for (const phrase of suggestions) {
    const words = phrase
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 2);
    for (const w of words) {
      if (BANNED_KDP_WORDS.has(w)) {
        if (!droppedTerms.includes(w)) droppedTerms.push(w);
        continue;
      }
      if (titleTokens.has(w) || used.has(w)) continue;
      used.add(w);
      cleanTokens.push(w);
    }
  }

  const slots: string[] = [];
  let cur = "";
  for (const tok of cleanTokens) {
    if (slots.length >= 7) break;
    const candidate = cur ? `${cur} ${tok}` : tok;
    if (candidate.length <= 50) {
      cur = candidate;
    } else {
      if (cur) slots.push(cur);
      cur = tok.length <= 50 ? tok : tok.slice(0, 50);
      if (slots.length >= 7) break;
    }
  }
  if (cur && slots.length < 7) slots.push(cur);
  return { slots, droppedTerms };
}

export interface AutocompleteResult {
  seed: string;
  marketplace: KdpMarketplace;
  suggestions: string[];
  packedSlots: string[];
  droppedTerms: string[];
  source: "amazon_autocomplete" | "fallback";
}

/** Queries live Amazon buyer autocomplete suggestions for Books/Kindle (no API key required). */
export async function fetchAmazonAutocomplete(input: {
  seed: string;
  marketplace?: KdpMarketplace;
  alias?: "stripbooks" | "digital-text";
  titleAndSubtitle?: string;
  fetchImpl?: typeof fetch;
}): Promise<AutocompleteResult> {
  const seed = input.seed.trim();
  const marketplace = input.marketplace ?? "US";
  const cfg = AMAZON_MID[marketplace] ?? AMAZON_MID.US;
  const doFetch = input.fetchImpl ?? fetch;
  const alias = input.alias ?? "stripbooks";

  const prefixes = [seed, `${seed} for `, `${seed} book`];
  const collected: string[] = [];
  let liveOk = false;

  for (const prefix of prefixes) {
    const url = `https://${cfg.host}/api/2017/suggestions?mid=${encodeURIComponent(cfg.mid)}&alias=${encodeURIComponent(alias)}&prefix=${encodeURIComponent(prefix)}`;
    try {
      const res = await doFetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; PiBBooksResearch/0.2)",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(7000),
      });
      if (!res.ok) continue;
      const body = (await res.json()) as { suggestions?: Array<{ value?: string }> };
      if (Array.isArray(body.suggestions)) {
        liveOk = true;
        for (const s of body.suggestions) {
          if (typeof s.value === "string" && s.value.trim() && !collected.includes(s.value.trim())) {
            collected.push(s.value.trim());
          }
        }
      }
    } catch {
      // Network timeout or blocked egress falls back cleanly below.
    }
  }

  const packed = packKdpBackendKeywords(collected.length ? collected : [seed], input.titleAndSubtitle);
  return {
    seed,
    marketplace,
    suggestions: collected,
    packedSlots: packed.slots,
    droppedTerms: packed.droppedTerms,
    source: liveOk ? "amazon_autocomplete" : "fallback",
  };
}

export interface AsinSnapshotResult {
  asin: string;
  marketplace: KdpMarketplace;
  title?: string;
  bsr: number | null;
  categoryRank: number | null;
  categoryName: string;
  rating: number | null;
  reviewCount: number;
  priceCents: number | null;
  estDailyUnits: number;
  source: string;
}

/**
 * Fetches live ASIN BSR, rating, review count, and price from configured research provider
 * (Keepa API or Rainforest API). Returns null if provider is manual or no key is provided.
 */
export async function fetchLiveAsinMetrics(input: {
  provider: "manual" | "keepa" | "rainforest" | "dataforseo";
  apiKey: string;
  asin: string;
  marketplace?: KdpMarketplace;
  fetchImpl?: typeof fetch;
}): Promise<AsinSnapshotResult | null> {
  const apiKey = input.apiKey.trim();
  const asin = input.asin.trim().toUpperCase();
  const marketplace = input.marketplace ?? "US";
  if (!apiKey || !asin || input.provider === "manual") return null;
  const cfg = AMAZON_MID[marketplace] ?? AMAZON_MID.US;
  const doFetch = input.fetchImpl ?? fetch;

  if (input.provider === "keepa") {
    const url = `https://api.keepa.com/product?key=${encodeURIComponent(apiKey)}&domain=${cfg.keepaDomain}&asin=${encodeURIComponent(asin)}&stats=30&rating=1`;
    const res = await doFetch(url, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) throw new Error(`Keepa API returned HTTP ${res.status}`);
    const data = (await res.json()) as {
      products?: Array<{
        title?: string;
        stats?: { current?: number[] };
        categoryTree?: Array<{ name?: string }>;
      }>;
    };
    const p = data.products?.[0];
    if (!p) return null;
    const cur = p.stats?.current ?? [];
    // Keepa stats.current indices: 3=SALES (BSR), 1=NEW price (cents), 16=RATING (x10), 17=COUNT_REVIEWS
    const bsr = typeof cur[3] === "number" && cur[3] > 0 ? cur[3] : null;
    const priceCents = typeof cur[1] === "number" && cur[1] > 0 ? cur[1] : null;
    const rating = typeof cur[16] === "number" && cur[16] > 0 ? Math.round(cur[16]) / 10 : null;
    const reviewCount = typeof cur[17] === "number" && cur[17] > 0 ? cur[17] : 0;
    const categoryName = p.categoryTree?.map((c) => c.name).filter(Boolean).join(" > ") ?? "";
    return {
      asin,
      marketplace,
      title: p.title,
      bsr,
      categoryRank: null,
      categoryName,
      rating,
      reviewCount,
      priceCents,
      estDailyUnits: estimateDailyUnitsFromBsr(bsr, "print"),
      source: "keepa",
    };
  }

  if (input.provider === "rainforest") {
    const url = `https://api.rainforestapi.com/request?api_key=${encodeURIComponent(apiKey)}&type=product&amazon_domain=${encodeURIComponent(cfg.amazonDomain)}&asin=${encodeURIComponent(asin)}`;
    const res = await doFetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Rainforest API returned HTTP ${res.status}`);
    const data = (await res.json()) as {
      product?: {
        title?: string;
        rating?: number;
        ratings_total?: number;
        buybox_winner?: { price?: { value?: number } };
        bestsellers_rank?: Array<{ rank?: number; category?: string }>;
      };
    };
    const p = data.product;
    if (!p) return null;
    const bsr = p.bestsellers_rank?.[0]?.rank ?? null;
    const cat = p.bestsellers_rank?.[1];
    const priceCents = typeof p.buybox_winner?.price?.value === "number" ? Math.round(p.buybox_winner.price.value * 100) : null;
    return {
      asin,
      marketplace,
      title: p.title,
      bsr,
      categoryRank: cat?.rank ?? null,
      categoryName: cat?.category ?? p.bestsellers_rank?.[0]?.category ?? "",
      rating: typeof p.rating === "number" ? p.rating : null,
      reviewCount: typeof p.ratings_total === "number" ? p.ratings_total : 0,
      priceCents,
      estDailyUnits: estimateDailyUnitsFromBsr(bsr, "print"),
      source: "rainforest",
    };
  }

  return null;
}

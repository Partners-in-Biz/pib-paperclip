/**
 * Planning Canvas card kinds for PiB Books (`card-book`, `card-series`, `card-niche`).
 * Lets users drop Books, Series, and KDP Niche Research cards onto any Planning Canvas board
 * and ask an agent to turn a canvas outline into a full book project & production pipeline.
 */
import type { CanvasCardCall, CanvasCardInput, CanvasCardKind } from "@partnersinbiz/pib-plugin-kit";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { getBook, getResearch, getSeries, searchBooks, searchResearch, searchSeries } from "./db.js";
import type { BookRecord, ResearchRecord, SeriesRecord } from "./domain.js";

export const BOOK_CARD = "card-book";
export const SERIES_CARD = "card-series";
export const NICHE_CARD = "card-niche";

export function toBookCard(b: BookRecord): CanvasCardInput {
  return {
    id: b.id,
    title: b.title,
    subtitle: `${b.format} · ${b.authorName || "Unassigned author"}`,
    status: b.status,
    meta: [
      { label: "Trim", value: `${b.trimSize} · ${b.targetPages}p` },
      ...(b.asin ? [{ label: "ASIN", value: b.asin }] : []),
    ],
    href: `/books?book=${encodeURIComponent(b.id)}`,
  };
}

export function toSeriesCard(s: SeriesRecord): CanvasCardInput {
  return {
    id: s.id,
    title: s.title,
    subtitle: `${s.format} series · target ${s.targetBooks} books`,
    status: "series",
    meta: [{ label: "Style refs", value: String(s.referenceAssetIds.length) }],
    href: `/books?tab=series&series=${encodeURIComponent(s.id)}`,
  };
}

export function toNicheCard(r: ResearchRecord): CanvasCardInput {
  return {
    id: r.id,
    title: r.niche,
    subtitle: `${r.format} · ${r.marketplace} KDP research`,
    status: r.status,
    meta: [
      { label: "Demand", value: `${r.demandScore}/100` },
      { label: "Profit", value: `${r.profitScore}/100` },
    ],
    href: `/books?tab=research&research=${encodeURIComponent(r.id)}`,
  };
}

export function bookCardKinds(ctx: PluginContext): CanvasCardKind[] {
  return [
    {
      type: BOOK_CARD,
      async resolve(ids: string[], call: CanvasCardCall) {
        const rows = await Promise.all(ids.map((id) => getBook(ctx, call.companyId, id)));
        return rows.filter((b): b is BookRecord => b !== null).map(toBookCard);
      },
      async search({ q, limit }, call) {
        return (await searchBooks(ctx, call.companyId, q, limit)).map(toBookCard);
      },
      async related() {
        return [];
      },
    },
    {
      type: SERIES_CARD,
      async resolve(ids: string[], call: CanvasCardCall) {
        const rows = await Promise.all(ids.map((id) => getSeries(ctx, call.companyId, id)));
        return rows.filter((s): s is SeriesRecord => s !== null).map(toSeriesCard);
      },
      async search({ q, limit }, call) {
        return (await searchSeries(ctx, call.companyId, q, limit)).map(toSeriesCard);
      },
      async related() {
        return [];
      },
    },
    {
      type: NICHE_CARD,
      async resolve(ids: string[], call: CanvasCardCall) {
        const rows = await Promise.all(ids.map((id) => getResearch(ctx, call.companyId, id)));
        return rows.filter((r): r is ResearchRecord => r !== null).map(toNicheCard);
      },
      async search({ q, limit }, call) {
        return (await searchResearch(ctx, call.companyId, q, limit)).map(toNicheCard);
      },
      async related() {
        return [];
      },
    },
  ];
}

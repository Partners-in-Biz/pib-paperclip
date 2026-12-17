/**
 * Planning Canvas card kinds for PiB Books (`card-book`, `card-series`, `card-niche`, `card-pen-name`).
 * Lets users drop Books, Series, and KDP Niche Research cards onto any Planning Canvas board
 * and ask an agent to turn a canvas outline into a full book project & production pipeline.
 */
import type { CanvasCardCall, CanvasCardInput, CanvasCardKind, CanvasCardRelatedGroup } from "@partnersinbiz/pib-plugin-kit";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { getBook, getResearch, getSeries, listBooks, listImprints, listPenNames, searchBooks, searchResearch, searchSeries, type PenNameListItem } from "./db.js";
import type { BookRecord, ResearchRecord, SeriesRecord } from "./domain.js";
import { PLUGIN_ID } from "./namespace.js";

export const BOOK_CARD = "card-book";
export const SERIES_CARD = "card-series";
export const NICHE_CARD = "card-niche";
export const PEN_NAME_CARD = "card-pen-name";

/** `of` of a related call: only Books' own records relate to Books' cards. */
type Of = { plugin: string; type: string; id: string };

export function toPenNameCard(p: PenNameListItem, imprintName?: string | null): CanvasCardInput {
  return {
    id: p.id,
    title: p.name,
    subtitle: p.genres.length ? p.genres.join(", ") : "No genres yet",
    status: p.status,
    meta: [
      { label: "Books", value: String(p.bookCount) },
      ...(imprintName ? [{ label: "Imprint", value: imprintName }] : []),
    ],
    href: `/books?penName=${encodeURIComponent(p.id)}`,
  };
}

/** `resolve` and `related` keep archived pen names (existing cards must still render); `search` leaves them out. */
async function penNameCards(ctx: PluginContext, companyId: string, keep: (p: PenNameListItem) => boolean, includeArchived = true): Promise<CanvasCardInput[]> {
  const [names, imprints] = await Promise.all([listPenNames(ctx, companyId, { includeArchived }), listImprints(ctx, companyId)]);
  const imprintName = new Map(imprints.map((i) => [i.id, i.name]));
  return names.filter(keep).map((p) => toPenNameCard(p, p.imprintId ? imprintName.get(p.imprintId) : null));
}

const group = (relation: string, label: string, cards: CanvasCardInput[]): CanvasCardRelatedGroup[] => (cards.length ? [{ relation, label, cards }] : []);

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
      /** Books of a pen name or of a series (the kit types each group by this kind). */
      async related({ of }, call) {
        if (of.plugin !== PLUGIN_ID) return [];
        if (of.type === PEN_NAME_CARD) return group("pen-name-books", "Books by this pen name", (await listBooks(ctx, call.companyId, { penNameId: of.id })).map(toBookCard));
        if (of.type === SERIES_CARD) return group("series-books", "Books", (await listBooks(ctx, call.companyId, { seriesId: of.id })).map(toBookCard));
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
      /** The series a book sits in, or the series of a pen name's books (derived). */
      async related({ of }, call) {
        if (of.plugin !== PLUGIN_ID) return [];
        if (of.type === BOOK_CARD) {
          const book = await getBook(ctx, call.companyId, of.id);
          const series = book?.seriesId ? await getSeries(ctx, call.companyId, book.seriesId) : null;
          return group("book-series", "Series", series ? [toSeriesCard(series)] : []);
        }
        if (of.type === PEN_NAME_CARD) {
          const ids = [...new Set((await listBooks(ctx, call.companyId, { penNameId: of.id })).map((b) => b.seriesId).filter((x): x is string => Boolean(x)))];
          const rows = await Promise.all(ids.map((id) => getSeries(ctx, call.companyId, id)));
          return group("pen-name-series", "Series", rows.filter((s): s is SeriesRecord => s !== null).map(toSeriesCard));
        }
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
    {
      type: PEN_NAME_CARD,
      async resolve(ids: string[], call: CanvasCardCall) {
        const wanted = new Set(ids);
        return penNameCards(ctx, call.companyId, (p) => wanted.has(p.id));
      },
      async search({ q, limit }, call) {
        const needle = q.trim().toLowerCase();
        return (await penNameCards(ctx, call.companyId, (p) => p.name.toLowerCase().includes(needle), false)).slice(0, limit);
      },
      /** The pen name of a book. */
      async related({ of }, call) {
        if (of.plugin !== PLUGIN_ID || of.type !== BOOK_CARD) return [];
        const penNameId = (await getBook(ctx, call.companyId, of.id))?.penNameId;
        return group("book-pen-name", "Pen name", penNameId ? await penNameCards(ctx, call.companyId, (p) => p.id === penNameId) : []);
      },
    },
  ];
}

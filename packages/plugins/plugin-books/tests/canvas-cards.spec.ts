/**
 * PAR-20681 (plan PAR-20665 rev 2, section c): the four Books canvas cards. The manifest declares the slots, the UI
 * exports a card per slot, the worker registers through the kit with `g.action`, and each kind maps its record and
 * its related groups (pen name -> books and series, book -> pen name and series, series -> books), with the foreign-plugin
 * guard, the empty cases and the pen-name resolve/search rules, on a faked db module.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { BOOK_CARD, NICHE_CARD, PEN_NAME_CARD, SERIES_CARD, toBookCard, toPenNameCard, toSeriesCard } from "../src/canvas-cards.js";
import { PLUGIN_ID } from "../src/namespace.js";
import type { PenNameListItem } from "../src/db.js";
import type { BookRecord, SeriesRecord } from "../src/domain.js";
import { bookCardKinds } from "../src/canvas-cards.js";

const CALL = { companyId: "co-1" } as never;
const book = (id: string, over: Record<string, unknown> = {}) => ({ id, title: `Book ${id}`, format: "paperback", authorName: "", status: "draft", trimSize: "6x9", targetPages: 100, asin: null, seriesId: null, penNameId: null, ...over });
const series = (id: string) => ({ id, title: `Series ${id}`, format: "comic", targetBooks: 3, referenceAssetIds: [] });
const penName = (id: string, name: string, status = "active", imprintId: string | null = null) => ({ id, name, genres: ["Cozy"], status, bookCount: 2, imprintId });

const store = vi.hoisted(() => ({
  books: [] as Array<Record<string, unknown>>,
  series: [] as Array<Record<string, unknown>>,
  pens: [] as Array<Record<string, unknown>>,
  imprints: [] as Array<Record<string, unknown>>,
  calls: [] as Array<unknown>,
}));
vi.mock("../src/db.js", () => ({
  getBook: async (_c: unknown, _co: string, id: string) => store.books.find((b) => b.id === id) ?? null,
  getSeries: async (_c: unknown, _co: string, id: string) => store.series.find((s) => s.id === id) ?? null,
  getResearch: async () => null,
  searchBooks: async () => [],
  searchSeries: async () => [],
  searchResearch: async () => [],
  listBooks: async (_c: unknown, _co: string, f: { penNameId?: string; seriesId?: string }) =>
    store.books.filter((b) => (!f.penNameId || b.penNameId === f.penNameId) && (!f.seriesId || b.seriesId === f.seriesId)),
  listImprints: async () => store.imprints,
  listPenNames: async (_c: unknown, _co: string, o: { includeArchived?: boolean }) => {
    store.calls.push(o);
    return store.pens.filter((p) => o.includeArchived || p.status === "active");
  },
}));

const kind = (type: string) => bookCardKinds({} as never).find((k) => k.type === type)!;
const relatedOf = async (type: string, of: { type: string; id: string; plugin?: string }) => {
  const k = kind(type);
  if (k.related === false) throw new Error("no related");
  return k.related({ of: { plugin: PLUGIN_ID, ...of }, limit: 10 }, CALL);
};
const ids = (groups: Awaited<ReturnType<typeof relatedOf>>) => groups.map((g) => [g.relation, g.label, g.cards.map((c) => c.id)]);

describe("Books canvas card kinds: resolve, search, related", () => {
  store.pens = [penName("pn1", "Mara Quill", "active", "im1"), penName("pn2", "Old Quill", "archived")];
  store.imprints = [{ id: "im1", name: "Quill House" }];
  store.series = [series("s1"), series("s2")];
  store.books = [book("b1", { penNameId: "pn1", seriesId: "s1" }), book("b2", { penNameId: "pn1", seriesId: "s1" }), book("b3", { penNameId: "pn1", seriesId: "s2" }), book("b4", { penNameId: "pn2" }), book("b5")];

  it("pen name -> its books, and its series deduped from those books", async () => {
    expect(ids(await relatedOf(BOOK_CARD, { type: PEN_NAME_CARD, id: "pn1" }))).toEqual([["pen-name-books", "Books by this pen name", ["b1", "b2", "b3"]]]);
    expect(ids(await relatedOf(SERIES_CARD, { type: PEN_NAME_CARD, id: "pn1" }))).toEqual([["pen-name-series", "Series", ["s1", "s2"]]]);
  });
  it("book -> its pen name and its series", async () => {
    expect(ids(await relatedOf(PEN_NAME_CARD, { type: BOOK_CARD, id: "b1" }))).toEqual([["book-pen-name", "Pen name", ["pn1"]]]);
    expect(ids(await relatedOf(SERIES_CARD, { type: BOOK_CARD, id: "b1" }))).toEqual([["book-series", "Series", ["s1"]]]);
  });
  it("series -> its books", async () => {
    expect(ids(await relatedOf(BOOK_CARD, { type: SERIES_CARD, id: "s1" }))).toEqual([["series-books", "Books", ["b1", "b2"]]]);
  });
  it("returns no group for a book with no series or pen name, and for unknown ids", async () => {
    expect(await relatedOf(SERIES_CARD, { type: BOOK_CARD, id: "b5" })).toEqual([]);
    expect(await relatedOf(PEN_NAME_CARD, { type: BOOK_CARD, id: "b5" })).toEqual([]);
    expect(await relatedOf(PEN_NAME_CARD, { type: BOOK_CARD, id: "missing" })).toEqual([]);
    expect(await relatedOf(BOOK_CARD, { type: PEN_NAME_CARD, id: "missing" })).toEqual([]);
  });
  it("answers only for an `of` from Books: a real record gives a group, the same id from another plugin gives none", async () => {
    const cases = [
      [BOOK_CARD, PEN_NAME_CARD, "pn1"],
      [BOOK_CARD, SERIES_CARD, "s1"],
      [SERIES_CARD, BOOK_CARD, "b1"],
      [SERIES_CARD, PEN_NAME_CARD, "pn1"],
      [PEN_NAME_CARD, BOOK_CARD, "b1"],
    ] as const;
    for (const [type, of, id] of cases) {
      expect((await relatedOf(type, { type: of, id })).length, `${type} of ${of}`).toBeGreaterThan(0);
      expect(await relatedOf(type, { plugin: "partnersinbiz.crm", type: of, id }), `${type} of ${of} (foreign)`).toEqual([]);
    }
  });
  it("pen-name resolve keeps archived pen names; search matches by name and leaves archived out", async () => {
    const k = kind(PEN_NAME_CARD);
    const search = k.search as Exclude<typeof k.search, false>;
    expect((await k.resolve(["pn1", "pn2", "nope"], CALL)).map((c) => c.id)).toEqual(["pn1", "pn2"]);
    expect((await k.resolve(["pn1"], CALL))[0]!.meta).toContainEqual({ label: "Imprint", value: "Quill House" });
    expect((await search({ q: "quill", limit: 10 }, CALL)).map((c) => c.id)).toEqual(["pn1"]);
    expect(await search({ q: "zzz", limit: 10 }, CALL)).toEqual([]);
  });
});

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const slots = manifest.ui?.slots ?? [];

describe("Books canvas card slots", () => {
  it("declares the four canvasNode slots with their entityCard kinds, and no new capability", () => {
    const cards = slots.filter((s) => s.type === "canvasNode");
    expect(cards.map((s) => [s.id, s.exportName, (s as { entityCard?: unknown }).entityCard])).toEqual([
      ["card-book", "BookCanvasCard", { kind: "book", search: true, related: true }],
      ["card-series", "SeriesCanvasCard", { kind: "series", search: true, related: true }],
      ["card-niche", "NicheCanvasCard", { kind: "niche", search: true, related: false }],
      ["card-pen-name", "PenNameCanvasCard", { kind: "pen-name", search: true, related: true }],
    ]);
    expect(manifest.capabilities).toContain("ui.sidebar.register");
  });

  it("exports a card per slot from ui/index.tsx, which only re-exports from canvas-card.tsx", () => {
    const index = read("../src/ui/index.tsx");
    const card = read("../src/ui/canvas-card.tsx");
    for (const name of slots.filter((s) => s.type === "canvasNode").map((s) => s.exportName)) {
      expect(index).toContain(name);
      expect(card).toMatch(new RegExp(`export const ${name} =`));
    }
    expect(index).toMatch(/export \{[^}]*\} from "\.\/canvas-card\.js"/);
    expect(card).toContain("EntityCanvasCard");
  });

  it("registers through registerCanvasCards with g.action itself, for the four kinds", () => {
    expect(read("../src/worker.ts")).toMatch(/registerCanvasCards\(\{\s*register: g\.action,/);
    expect(read("../src/canvas-cards.ts")).toContain("type: PEN_NAME_CARD");
    expect([BOOK_CARD, SERIES_CARD, NICHE_CARD, PEN_NAME_CARD]).toEqual(slots.filter((s) => s.type === "canvasNode").map((s) => s.id));
  });

  it("the three canvas actions are registered", async () => {
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);
    for (const key of ["canvas.cards.resolve", "canvas.cards.search", "canvas.cards.related"]) {
      expect(await harness.performAction(key, { items: [], q: "", of: { plugin: PLUGIN_ID, type: BOOK_CARD, id: "x" } }, { companyId: "co", actor: { type: "agent", agentId: "a", runId: "r" } as never })).toBeDefined();
    }
  });
});

describe("Books canvas card shapes", () => {
  const pen = { id: "pn 1", name: "Mara Quill", genres: ["Cozy mystery", "Romance"], status: "active", bookCount: 3 } as PenNameListItem;
  it("pen-name card: title, genres, status, meta and the profile link", () => {
    expect(toPenNameCard(pen, "Quill House")).toEqual({
      id: "pn 1",
      title: "Mara Quill",
      subtitle: "Cozy mystery, Romance",
      status: "active",
      meta: [{ label: "Books", value: "3" }, { label: "Imprint", value: "Quill House" }],
      href: "/books?penName=pn%201",
    });
    expect(toPenNameCard({ ...pen, genres: [] }).meta).toEqual([{ label: "Books", value: "3" }]);
  });
  it("book and series links open the book and the Series tab", () => {
    expect(toBookCard({ id: "b1", title: "T", format: "paperback", authorName: "", status: "draft", trimSize: "6x9", targetPages: 100, asin: null } as unknown as BookRecord).href).toBe("/books?book=b1");
    expect(toSeriesCard({ id: "s1", title: "S", format: "comic", targetBooks: 3, referenceAssetIds: [] } as unknown as SeriesRecord).href).toBe("/books?tab=series&series=s1");
  });
});

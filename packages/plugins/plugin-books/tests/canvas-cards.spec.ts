/**
 * PAR-20681 (plan PAR-20665 rev 2, section c): the four Books canvas cards. The manifest declares the slots, the UI
 * exports a card per slot, the worker registers through the kit with `g.action`, and each kind maps its record and
 * its related groups (pen name -> books and series, book -> pen name and series, series -> books).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { BOOK_CARD, NICHE_CARD, PEN_NAME_CARD, SERIES_CARD, toBookCard, toPenNameCard, toSeriesCard } from "../src/canvas-cards.js";
import { PLUGIN_ID } from "../src/namespace.js";
import type { PenNameListItem } from "../src/db.js";
import type { BookRecord, SeriesRecord } from "../src/domain.js";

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

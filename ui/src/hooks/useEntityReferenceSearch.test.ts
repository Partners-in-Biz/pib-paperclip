import { describe, expect, it } from "vitest";
import {
  parseScopedReferenceQuery,
  referenceItemToMarkdown,
  type ReferenceCategory,
} from "./useEntityReferenceSearch";

const CATEGORIES: ReferenceCategory[] = [
  { prefix: "canvas", label: "Canvases", singular: "Canvas", aliases: ["canvas", "canvases", "board"], source: { kind: "canvas" } },
  { prefix: "note", label: "Notes", singular: "Note", aliases: ["note", "notes"], source: { kind: "note" } },
  {
    prefix: "company",
    label: "Companies",
    singular: "Company",
    aliases: ["company", "companies", "client"],
    source: { kind: "plugin", pluginId: "p-crm", pluginKey: "partnersinbiz.crm", slotId: "card-company", entityKind: "company" },
  },
  {
    prefix: "studio",
    label: "Studios",
    singular: "Studio",
    aliases: ["studio", "studios"],
    source: { kind: "plugin", pluginId: "p-studio", pluginKey: "partnersinbiz.studio", slotId: "card-studio", entityKind: "studio" },
  },
];

describe("useEntityReferenceSearch helpers", () => {
  it("parses @type:query prefixes and aliases", () => {
    expect(parseScopedReferenceQuery("canvas:test", CATEGORIES)).toEqual({
      category: CATEGORIES[0],
      search: "test",
    });
    expect(parseScopedReferenceQuery("boards:Q3 launch", CATEGORIES)).toBeNull();
    expect(parseScopedReferenceQuery("board:Q3 launch", CATEGORIES)).toEqual({
      category: CATEGORIES[0],
      search: "Q3 launch",
    });
    expect(parseScopedReferenceQuery("companies:acme", CATEGORIES)).toEqual({
      category: CATEGORIES[2],
      search: "acme",
    });
    expect(parseScopedReferenceQuery("canvas", CATEGORIES)).toBeNull();
  });

  it("formats canvas, note, and plugin entity references as markdown mention links", () => {
    expect(
      referenceItemToMarkdown({
        id: "canvas:b1",
        kind: "canvas",
        prefix: "canvas",
        title: "Launch [v1]",
        canvasId: "b1",
      }),
    ).toBe("[@canvas:Launch v1](canvas://b1) ");

    expect(
      referenceItemToMarkdown({
        id: "note:n1",
        kind: "note",
        prefix: "note",
        title: "Weekly Standup",
        noteId: "n1",
      }),
    ).toBe("[@note:Weekly Standup](note://n1) ");

    expect(
      referenceItemToMarkdown({
        id: "entity:partnersinbiz.studio:card-studio:s1",
        kind: "entity",
        prefix: "studio",
        title: "Product Shoot",
        pluginKey: "partnersinbiz.studio",
        entityKind: "card-studio",
        entityId: "s1",
        href: "/studio-canvas?canvas=s1",
      }),
    ).toBe("[@studio:Product Shoot](entity://partnersinbiz.studio/card-studio/s1?href=%2Fstudio-canvas%3Fcanvas%3Ds1) ");
  });
});

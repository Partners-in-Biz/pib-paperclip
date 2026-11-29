import { describe, expect, it } from "vitest";
import { fillProblem, firstVisualSlot, fromTemplateParams, nameProblem, scopeChoices, scopeOf, templateRows } from "../src/ui/edit-template.js";

const slots = [{ slot: 1, accepts: "visual" as const, uses: 1, sourceSeconds: 4 }, { slot: 2, accepts: "audio" as const, uses: 1, sourceSeconds: 4 }];
const row = { id: "t1", name: "Promo", scope: "own", slots, placeholders: 2, captions: 1 };

describe("edit template page helpers", () => {
  it("reads only real template rows", () => {
    expect(templateRows(null)).toEqual([]);
    expect(templateRows({ templates: [{ id: 1 }, { id: "a", name: "A", slots: [] }] })).toEqual([{ id: "a", name: "A", slots: [], scope: "own", placeholders: 0, captions: 0 }]);
  });
  it("checks the name", () => {
    expect(nameProblem("  ")).toMatch(/name/);
    expect(nameProblem("x".repeat(81))).toMatch(/80/);
    expect(nameProblem("Promo")).toBeNull();
  });
  it("offers own work, plus the client when the edit has one", () => {
    expect(scopeOf(null)).toBe("own");
    expect(scopeOf({ kind: "company", id: "c9" })).toBe("company:c9");
    expect(scopeChoices("own").map((c) => c.value)).toEqual(["own"]);
    expect(scopeChoices("contact:5").map((c) => c.value)).toEqual(["contact:5", "own"]);
  });
  it("wants every slot filled with a kind it takes", () => {
    expect(fillProblem(slots, {})).toMatch(/slot 1/);
    expect(fillProblem(slots, { 1: { id: "a", kind: "image" }, 2: { id: "b", kind: "image" } })).toMatch(/Slot 2 takes a sound/);
    expect(fillProblem(slots, { 1: { id: "a", kind: "video" }, 2: { id: "b", kind: "audio" } })).toBeNull();
    expect(firstVisualSlot(slots)).toBe(1);
    expect(firstVisualSlot([slots[1]])).toBeNull();
  });
  it("builds the worker call", () => {
    expect(fromTemplateParams("co", "own", row, { 1: { id: "a" }, 2: { id: "b" } }, ["Hi"], " My cut ")).toEqual({ companyId: "co", client: "own", templateId: "t1", slots: { "1": "a", "2": "b" }, texts: ["Hi", ""], title: "My cut" });
    expect(fromTemplateParams("co", "own", row, {}, [], "")).not.toHaveProperty("title");
  });
});

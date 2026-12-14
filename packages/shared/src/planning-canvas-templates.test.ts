import { describe, expect, it } from "vitest";
import { planningCanvasTemplateSnapshot } from "./planning-canvas-templates.js";
import { planningCanvasItemInputSchema } from "./validators/planning-canvas.js";

const geo = { x: 0, y: 0, width: 100, height: 80, zIndex: 1, color: "yellow" };
const keys = () => {
  let n = 0;
  return () => `k${n++}`;
};

describe("planningCanvasTemplateSnapshot", () => {
  it("turns an unknown kind and a chart without its table into text cards, and keeps a projects timeline", () => {
    const out = planningCanvasTemplateSnapshot(
      [
        { itemKey: "a", itemType: "node", data: { ...geo, kind: "widget", title: "Future", content: "" } },
        { itemKey: "b", itemType: "node", data: { ...geo, kind: "chart", title: "", content: "", data: { type: "pie", tableKey: "gone", labelColumnId: "c", valueColumnIds: ["v"], title: "Pie" } } },
        { itemKey: "c", itemType: "node", data: { ...geo, kind: "timeline", title: "Road", content: "", data: { source: { kind: "projects" }, scale: "month" } } },
        { itemKey: "d", itemType: "connector", data: { fromKey: "a", toKey: "c" } },
      ],
      { newKey: keys() },
    );
    expect(out).toEqual([
      { itemType: "node", key: "k0", ...geo, kind: "text", title: "Future", content: "" },
      { itemType: "node", key: "k1", ...geo, kind: "text", title: "Pie", content: "" },
      { itemType: "node", key: "k2", ...geo, kind: "timeline", title: "Road", content: "", data: { source: { kind: "projects" }, scale: "month" } },
      { itemType: "connector", key: "k3", fromKey: "k0", toKey: "k2" },
    ]);
    for (const item of out) expect(planningCanvasItemInputSchema.safeParse(item).success).toBe(true);
  });

  it("is stable on its own output apart from keys (create from template re-runs it)", () => {
    const first = planningCanvasTemplateSnapshot(
      [{ itemKey: "x", itemType: "node", data: { ...geo, kind: "issue", title: "", content: "c", ref: { id: "00000000-0000-4000-8000-000000000001" } } }],
      { newKey: keys() },
    );
    const second = planningCanvasTemplateSnapshot(first.map((item) => ({ itemKey: item.key, itemType: item.itemType, data: item })), { newKey: () => "n0" });
    expect(first).toEqual([{ itemType: "node", key: "k0", ...geo, kind: "text", title: "Issue", content: "" }]);
    expect(second).toEqual([{ ...first[0], key: "n0" }]);
  });
});

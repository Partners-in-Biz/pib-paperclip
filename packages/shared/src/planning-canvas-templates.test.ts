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

  it("keeps a flow's title and steps without its agent, and strips a query-bound table", () => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    const out = planningCanvasTemplateSnapshot(
      [
        { itemKey: "f", itemType: "node", data: { ...geo, kind: "flow", title: "Flow", content: "", data: { title: "Weekly", agentId: uuid, steps: ["a", "b"] } } },
        {
          itemKey: "t",
          itemType: "node",
          data: {
            ...geo,
            kind: "table",
            title: "Issues",
            content: "",
            data: {
              columns: [{ id: "c1", name: "A", type: "text" }],
              rows: [{ id: "r1", issueId: uuid, cells: { c1: "x" } }],
              query: { kind: "issues", filter: { projectId: uuid, status: ["todo"] }, limit: 20 },
            },
          },
        },
      ],
      { newKey: keys() },
    );
    expect(out[0]).toMatchObject({ kind: "flow", data: { title: "Weekly", steps: ["a", "b"] } });
    expect((out[0] as unknown as { data: Record<string, unknown> }).data).not.toHaveProperty("agentId");
    expect(out[1]).toMatchObject({
      kind: "table",
      data: { rows: [], query: { kind: "issues", filter: { status: ["todo"] }, limit: 20 } },
    });
    for (const item of out) expect(planningCanvasItemInputSchema.safeParse(item).success).toBe(true);
  });

  it("strips poll sessionId and timer clock, keeps a frame link only when its frame is in the snapshot", () => {
    const sid = "00000000-0000-4000-8000-000000000009";
    const out = planningCanvasTemplateSnapshot(
      [
        { itemKey: "f", itemType: "node", data: { ...geo, kind: "frame", title: "F", content: "" } },
        { itemKey: "p", itemType: "node", data: { ...geo, kind: "poll", title: "", content: "", data: { mode: "poll", question: "q", sessionId: sid } } },
        { itemKey: "t", itemType: "node", data: { ...geo, kind: "timer", title: "", content: "", data: { durationSec: 60, startedAt: "2026-12-20T10:00:00.000Z", pausedRemainingSec: 5 } } },
        { itemKey: "s", itemType: "node", data: { ...geo, kind: "sticky", title: "", content: "", links: [{ type: "frame", frameKey: "f" }] } },
        { itemKey: "o", itemType: "node", data: { ...geo, kind: "sticky", title: "", content: "", links: [{ type: "frame", frameKey: "elsewhere" }] } },
      ],
      { newKey: keys() },
    );
    expect(out[1]).toMatchObject({ kind: "poll", data: { mode: "poll", question: "q" } });
    expect((out[1] as unknown as { data: Record<string, unknown> }).data).not.toHaveProperty("sessionId");
    expect((out[2] as unknown as { data: Record<string, unknown> }).data).toEqual({ durationSec: 60 });
    expect(out[3]).toMatchObject({ links: [{ type: "frame", frameKey: "k0" }] });
    expect(out[4]).not.toHaveProperty("links");
    for (const item of out) expect(planningCanvasItemInputSchema.safeParse(item).success).toBe(true);
  });
});

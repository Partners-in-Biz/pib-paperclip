// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import type { PlanningCanvasChartData, PlanningCanvasTableData } from "@paperclipai/shared";
import { ChartNode } from "../ChartNode";
import { buildChartModel, niceScale, pieSlices } from "./chart-data";

const table = (rows: Array<[string, unknown, unknown?]>): PlanningCanvasTableData => ({
  columns: [
    { id: "l", name: "Label", type: "text" },
    { id: "a", name: "A", type: "number" },
    { id: "b", name: "B", type: "number" },
  ],
  rows: rows.map(([l, a, b], i) => ({ id: `r${i}`, cells: { l, a: a as never, b: (b ?? null) as never } })),
});
const spec = { labelColumnId: "l", valueColumnIds: ["a"] };

function render(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(el));
  return { host, done: () => act(() => root.unmount()) };
}

describe("chart scales and cells", () => {
  it("builds a nice scale that includes zero", () => {
    expect(niceScale([3, 87])).toEqual({ min: 0, max: 100, ticks: [0, 50, 100] });
    expect(niceScale([5, 5], 4, false).ticks.length).toBeGreaterThan(1);
    expect(niceScale([-40, 10]).min).toBeLessThanOrEqual(-40);
  });

  it("skips cells that are not numbers and rows with none", () => {
    const m = buildChartModel(table([["x", 1], ["y", "abc"], ["z", 3, "q"], ["w", null]]), { labelColumnId: "l", valueColumnIds: ["a", "b"] });
    if (typeof m === "string") throw new Error(m);
    expect(m.labels).toEqual(["x", "z"]);
    expect(m.series[0].values).toEqual([1, 3]);
    expect(m.series[1].values).toEqual([null, null]);
    expect(m.skipped).toBe(2);
  });

  it("reports empty states", () => {
    expect(buildChartModel(undefined, spec)).toBe("no-table");
    expect(buildChartModel(table([["x", "n/a"]]), spec)).toBe("no-numbers");
    expect(buildChartModel(table([["x", 1]]), { labelColumnId: "l", valueColumnIds: ["gone"] })).toBe("no-column");
  });

  it("pie skips zero and negative values", () => {
    const m = buildChartModel(table([["a", 1], ["b", 0], ["c", -2], ["d", 3]]), spec);
    if (typeof m === "string") throw new Error(m);
    const s = pieSlices(m);
    expect(s.map((x) => x.label)).toEqual(["a", "d"]);
    expect(s[1].end).toBeCloseTo(Math.PI * 2);
  });
});

describe("ChartNode", () => {
  const data = (type: PlanningCanvasChartData["type"]): PlanningCanvasChartData => ({ type, tableKey: "t", ...spec, title: "Sales" });

  it.each(["bar", "line", "pie"] as const)("draws a %s chart and redraws when the table changes", (type) => {
    const root = document.createElement("div");
    document.body.append(root);
    const r = createRoot(root);
    act(() => r.render(<ChartNode nodeKey="c" data={data(type)} table={table([["x", 1], ["y", 2]])} />));
    const first = root.querySelector("svg[role=img]")!.innerHTML;
    expect(first).toContain("<title>");
    act(() => r.render(<ChartNode nodeKey="c" data={data(type)} table={table([["x", 1], ["y", 2], ["z", 9]])} />));
    expect(root.querySelector("svg[role=img]")!.innerHTML).not.toBe(first);
    act(() => r.unmount());
  });

  it("shows empty-state text for a deleted table and for no numbers", () => {
    const a = render(<ChartNode nodeKey="c" data={data("bar")} />);
    expect(a.host.textContent).toContain("missing or was deleted");
    expect(a.host.querySelector("svg[role=img]")).toBeNull();
    a.done();
    const b = render(<ChartNode nodeKey="c" data={data("bar")} table={table([["x", "n/a"]])} />);
    expect(b.host.textContent).toContain("no number cells");
    b.done();
  });

  it("draws a hostile label as text, not markup", () => {
    const evil = "<img src=x onerror=alert(1)>";
    const { host, done } = render(<ChartNode nodeKey="c" data={data("bar")} table={table([[evil, 4]])} />);
    expect(host.textContent).toContain(evil);
    expect(host.querySelector("img")).toBeNull();
    done();
  });

  it("draws a 500-row table in under 200 ms", () => {
    const rows: Array<[string, number]> = Array.from({ length: 500 }, (_, i) => [`row ${i}`, (i * 37) % 101]);
    for (const type of ["bar", "line", "pie"] as const) {
      const t0 = performance.now();
      const { done } = render(<ChartNode nodeKey="c" data={data(type)} table={table(rows)} />);
      const ms = performance.now() - t0;
      done();
      expect(ms).toBeLessThan(200);
    }
  });
});

describe("makeChartFromTable", () => {
  it("adds a bar chart beside the table", async () => {
    const { makeChartFromTable } = await import("./make-chart");
    const added: Array<[string, Record<string, unknown>]> = [];
    const t = table([["x", 1]]);
    const c = {
      nodeById: new Map([["t1", { x: 100, y: 50, width: 480, zIndex: 3 }]]),
      opStore: { addItem: (k: string, f: Record<string, unknown>) => added.push([k, f]) },
      setSelectedNodeIds: () => {},
    } as never;
    const key = makeChartFromTable(c, "t1", t);
    expect(key).toBe(added[0][0]);
    expect(added[0][1]).toMatchObject({ kind: "chart", data: { type: "bar", tableKey: "t1", labelColumnId: "l", valueColumnIds: ["a"] } });
    expect(added[0][1].x as number).toBeGreaterThan(580);
    expect(makeChartFromTable({ ...(c as object), nodeById: new Map() } as never, "gone", t)).toBeNull();
  });
});

describe("x-axis labels", () => {
  it("shows at most 5 labels, each cut to its slot", () => {
    const long = "Bartholomew-Wolfeschlegelsteinhausen";
    const rows: Array<[string, number]> = Array.from({ length: 12 }, (_, i) => [`${long}${i}`, i + 1]);
    const { host, done } = render(<ChartNode nodeKey="c" data={{ type: "bar", tableKey: "t", ...spec }} table={table(rows)} />);
    const texts = [...host.querySelectorAll("svg[role=img] text")].filter((t) => t.querySelector("title"));
    expect(texts.length).toBeLessThanOrEqual(5);
    for (const t of texts) expect((t.firstChild?.textContent ?? "").length).toBeLessThanOrEqual(9);
    done();
  });
});

// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "@/context/ThemeContext";
import type { PlanningCanvasTableData } from "@paperclipai/shared";
import { CanvasRefContext } from "@/components/planning-canvas/nodes/canvas-context";
import { TableNode } from "@/components/planning-canvas/nodes/TableNode";
import { ChartNode } from "@/components/planning-canvas/nodes/ChartNode";

vi.mock("@/lib/router", () => ({ Link: ({ children, to }: { children: unknown; to: string }) => <a href={to}>{children as never}</a> }));

const table: PlanningCanvasTableData = {
  columns: [{ id: "c1", name: "Item", type: "text" }, { id: "c2", name: "Qty", type: "number" }],
  rows: [{ id: "r1", cells: { c1: "a", c2: 3 } }],
};

function mount(activeBoard: unknown, data = table) {
  const addItem = vi.fn();
  const ctrl = { activeBoard, opStore: { addItem }, nodeById: new Map([["t", { x: 0, y: 0, width: 400, zIndex: 1 }]]), setSelectedNodeIds: vi.fn() };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ThemeProvider>
          <CanvasRefContext.Provider value={{ current: ctrl } as never}>
            <TableNode nodeKey="t" title="" data={data} />
          </CanvasRefContext.Provider>
        </ThemeProvider>
      </QueryClientProvider>,
    ),
  );
  const button = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Make chart"));
  return { button, addItem, done: () => act(() => root.unmount()) };
}

describe("Make chart permission gate", () => {
  it("is absent for view access and adds nothing", () => {
    const m = mount({ scope: "company", memberAccess: "view" });
    expect(m.button).toBeUndefined();
    expect(m.addItem).not.toHaveBeenCalled();
    m.done();
  });
  it("is absent for comment access", () => {
    const m = mount({ scope: "company", memberAccess: "comment" });
    expect(m.button).toBeUndefined();
    m.done();
  });
  it("renders for edit access and creates the chart", () => {
    const m = mount({ scope: "company", memberAccess: "edit" });
    expect(m.button).toBeDefined();
    act(() => m.button!.click());
    expect(m.addItem).toHaveBeenCalledTimes(1);
    expect(m.addItem.mock.calls[0][1]).toMatchObject({ kind: "chart", data: { tableKey: "t" } });
    m.done();
  });
  it("is disabled on a single-column table", () => {
    const m = mount({ scope: "personal" }, { columns: [table.columns[0]], rows: [] });
    expect(m.button?.disabled).toBe(true);
    m.done();
  });
});

describe("pie with no positive values", () => {
  it("shows the empty-state text", () => {
    const t: PlanningCanvasTableData = { ...table, rows: [{ id: "r", cells: { c1: "a", c2: 0 } }, { id: "s", cells: { c1: "b", c2: -4 } }] };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() => root.render(<ChartNode nodeKey="c" data={{ type: "pie", tableKey: "t", labelColumnId: "c1", valueColumnIds: ["c2"] }} table={t} />));
    expect(host.textContent).toContain("no number cells");
    expect(host.querySelector("svg[role=img]")).toBeNull();
    act(() => root.unmount());
  });
});

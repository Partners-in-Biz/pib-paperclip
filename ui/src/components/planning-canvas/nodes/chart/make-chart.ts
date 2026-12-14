import type { PlanningCanvasTableData } from "@paperclipai/shared";
import { createCanvasId, snapToGrid } from "@/lib/planning-canvas-helpers";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";

const CHART_WIDTH = 420;
const CHART_HEIGHT = 300;
const GAP = 40;

/**
 * Adds a chart node beside a table: label = the first column, values = the first number column
 * (else the second column). Needs a table with at least two columns. Returns the new key or null.
 */
export function makeChartFromTable(c: CanvasController, tableKey: string, table: PlanningCanvasTableData): string | null {
  const f = c.nodeById.get(tableKey);
  if (!f || table.columns.length < 2) return null;
  const [label, ...rest] = table.columns;
  const value = rest.find((col) => col.type === "number") ?? rest[0];
  const key = createCanvasId("chart");
  c.opStore.addItem(key, {
    kind: "chart",
    data: { type: "bar", tableKey, labelColumnId: label.id, valueColumnIds: [value.id] },
    x: snapToGrid(f.x + f.width + GAP),
    y: snapToGrid(f.y),
    width: CHART_WIDTH,
    height: CHART_HEIGHT,
    zIndex: f.zIndex + 1,
    color: "slate",
    title: "",
    content: "",
  });
  c.setSelectedNodeIds([key]);
  return key;
}

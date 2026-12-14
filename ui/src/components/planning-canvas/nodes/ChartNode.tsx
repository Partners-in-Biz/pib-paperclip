import { memo, useMemo } from "react";
import { BarChart3 } from "lucide-react";
import type { PlanningCanvasChartData, PlanningCanvasTableData } from "@paperclipai/shared";
import { RefCard } from "@/components/planning-canvas/nodes/RefCard";
import { buildChartModel, pieSlices } from "@/components/planning-canvas/nodes/chart/chart-data";
import { ChartLegend, ChartSvg } from "@/components/planning-canvas/nodes/chart/ChartSvg";

const EMPTY_TEXT = {
  "no-table": "The table for this chart is missing or was deleted.",
  "no-column": "The chart's columns are missing from its table.",
  "no-numbers": "The table has no number cells to draw.",
} as const;

/** A bar, line or pie chart drawn from a table node on the same board. Redraws when `table` changes. */
export const ChartNode = memo(function ChartNode({ data, table }: { nodeKey: string; data: PlanningCanvasChartData; table?: PlanningCanvasTableData }) {
  const model = useMemo(() => {
    const built = buildChartModel(table, data);
    // A pie needs a positive value to have an area; all zero or negative is the same as no numbers.
    return typeof built !== "string" && data.type === "pie" && pieSlices(built).length === 0 ? "no-numbers" : built;
  }, [table, data]);
  const title = data.title || `${data.type} chart`;
  return (
    <RefCard label="Chart" icon={<BarChart3 className="size-3.5" />}>
      <p className="min-w-0 truncate text-sm font-medium text-foreground">{title}</p>
      {typeof model === "string" ? (
        <p className="text-xs text-muted-foreground">{EMPTY_TEXT[model]}</p>
      ) : (
        <>
          <div className="min-h-0 flex-1">
            <ChartSvg type={data.type} model={model} title={title} />
          </div>
          <ChartLegend model={model} pie={data.type === "pie"} />
          {model.skipped > 0 ? <p className="text-xs text-muted-foreground">{model.skipped} cell(s) skipped: not numbers</p> : null}
        </>
      )}
    </RefCard>
  );
});

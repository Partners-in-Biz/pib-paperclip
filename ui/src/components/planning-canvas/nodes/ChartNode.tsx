import { memo } from "react";
import { BarChart3 } from "lucide-react";
import type { PlanningCanvasChartData } from "@paperclipai/shared";
import { RefCard } from "@/components/planning-canvas/nodes/RefCard";

/** Stub (wave 2 / 0): draws the title or chart type as text only. The real renderer comes with 12b-1. */
export const ChartNode = memo(function ChartNode({ data }: { nodeKey: string; data: PlanningCanvasChartData }) {
  return (
    <RefCard label="Chart" icon={<BarChart3 className="size-3.5" />}>
      <p className="min-w-0 truncate text-sm font-medium text-foreground">{data.title || `${data.type} chart`}</p>
    </RefCard>
  );
});

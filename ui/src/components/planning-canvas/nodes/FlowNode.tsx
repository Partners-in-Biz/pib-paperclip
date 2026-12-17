import { memo } from "react";
import { Workflow } from "lucide-react";
import type { PlanningCanvasFlowData } from "@paperclipai/shared";
import { RefCard } from "@/components/planning-canvas/nodes/RefCard";

/** Placeholder card until the flow UI lands (wave 3 / 6): title and step count only. */
export const FlowNode = memo(function FlowNode({ data, title }: { nodeKey: string; data: PlanningCanvasFlowData; title: string }) {
  const count = data.steps.length;
  return (
    <RefCard label="Flow" icon={<Workflow className="size-3.5" />}>
      <p className="truncate text-sm font-medium text-foreground">{data.title || title || "Untitled flow"}</p>
      <p className="text-xs text-muted-foreground">{count === 1 ? "1 step" : `${count} steps`}</p>
    </RefCard>
  );
});

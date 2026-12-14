import { memo } from "react";
import { File } from "lucide-react";
import type { PlanningCanvasFileData } from "@paperclipai/shared";
import { RefCard } from "@/components/planning-canvas/nodes/RefCard";

/** Stub (wave 2 / 0): draws the file name as text only. The real renderer comes with 13a. */
export const FileNode = memo(function FileNode({ data }: { nodeKey: string; data: PlanningCanvasFileData }) {
  return (
    <RefCard label="File" icon={<File className="size-3.5" />}>
      <p className="min-w-0 truncate text-sm font-medium text-foreground">{data.name}</p>
    </RefCard>
  );
});

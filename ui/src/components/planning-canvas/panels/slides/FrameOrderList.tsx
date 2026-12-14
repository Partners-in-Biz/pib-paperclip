import { useState } from "react";
import type { CanvasNode } from "@paperclipai/shared";
import { ArrowDown, ArrowUp, GripVertical } from "lucide-react";
import { cardTitle } from "@/components/planning-canvas/nodes/typed-meta";
import { reorderFrames } from "@/components/planning-canvas/present/frame-order";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Frame order list (12b-2). Editors drag a row, or use the arrow buttons, to reorder; the new
 * order goes up as one `onReorder` map. A viewer sees the list and cannot change it.
 */
export function FrameOrderList({
  frames,
  canReorder,
  onReorder,
}: {
  frames: CanvasNode[];
  canReorder: boolean;
  onReorder: (order: Map<string, number>) => void;
}) {
  const [dragId, setDragId] = useState<string | null>(null);
  if (frames.length === 0) return <p className="p-4 text-center text-xs text-muted-foreground">No frames yet. Add a frame to make a slide.</p>;
  const move = (id: string, to: number) => onReorder(reorderFrames(frames, id, to));
  return (
    <ol className="min-h-0 flex-1 overflow-y-auto p-1" data-testid="frame-order-list">
      {frames.map((frame, i) => (
        <li
          key={frame.id}
          data-frame-id={frame.id}
          draggable={canReorder}
          onDragStart={() => setDragId(frame.id)}
          onDragEnd={() => setDragId(null)}
          onDragOver={(e) => canReorder && e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (canReorder && dragId && dragId !== frame.id) move(dragId, i);
            setDragId(null);
          }}
          className={cn("flex items-center gap-1 rounded-md px-1 py-1 text-xs hover:bg-accent", dragId === frame.id && "opacity-50")}
        >
          {canReorder ? <GripVertical className="size-3.5 shrink-0 cursor-grab text-muted-foreground" aria-hidden /> : null}
          <span className="w-5 shrink-0 text-right text-muted-foreground">{i + 1}</span>
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{cardTitle(frame.title) || "Untitled frame"}</span>
          {canReorder ? (
            <>
              <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move ${frame.title || "frame"} up`} disabled={i === 0} onClick={() => move(frame.id, i - 1)}>
                <ArrowUp className="size-3.5" />
              </Button>
              <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move ${frame.title || "frame"} down`} disabled={i === frames.length - 1} onClick={() => move(frame.id, i + 1)}>
                <ArrowDown className="size-3.5" />
              </Button>
            </>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

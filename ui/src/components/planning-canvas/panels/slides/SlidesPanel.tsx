import { useMemo } from "react";
import { Presentation, X } from "lucide-react";
import { orderFrames } from "@/components/planning-canvas/present/frame-order";
import { FrameOrderList } from "@/components/planning-canvas/panels/slides/FrameOrderList";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import { type CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { Button } from "@/components/ui/button";

/** Slides: the board's frames in present order. Edit access reorders; view access only reads. */
export function SlidesPanel({ c }: { c: CanvasController }) {
  const { slidesOpen, setSlidesOpen, nodes, opStore, activeBoard } = c;
  const frames = useMemo(() => (slidesOpen ? orderFrames(nodes, opStore.slideOrders) : []), [slidesOpen, nodes, opStore.slideOrders]);
  if (!slidesOpen) return null;
  return (
    <aside
      aria-label="Slides"
      data-testid="planning-canvas-slides"
      className="pointer-events-auto z-30 flex w-72 shrink-0 flex-col border-l border-border bg-background/95 shadow-xl backdrop-blur-xs max-md:absolute max-md:inset-x-0 max-md:bottom-0 max-md:h-1/2 max-md:w-full max-md:border-l-0 max-md:border-t"
    >
      <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <Presentation className="size-3.5" />
          Slides
          <span className="font-normal text-muted-foreground">({frames.length})</span>
        </div>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Close Slides" onClick={() => setSlidesOpen(false)}>
          <X className="size-3.5" />
        </Button>
      </div>
      <FrameOrderList frames={frames} canReorder={canEditBoard(activeBoard)} onReorder={opStore.setFrameSlideOrders} />
    </aside>
  );
}

import { useCallback, useEffect, useRef, useState, type ReactNode, type TouchEvent } from "react";
import type { CanvasNode } from "@paperclipai/shared";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { presentActionForKey } from "@/components/planning-canvas/present/frame-order";
import { Button } from "@/components/ui/button";

const SWIPE_MIN = 50;

/**
 * Full-screen present mode: one frame at a time. Keys: Right, Space, PageDown next; Left, PageUp
 * previous; Esc exits. A horizontal swipe also moves. `renderFrame` draws the frame's contents,
 * so this stays a plain presenter (it also hands out `goToFrame` for frame links) that works for a viewer as well as an editor.
 */
export function PresentMode({
  frames,
  renderFrame,
  onExit,
}: {
  frames: CanvasNode[];
  renderFrame: (frame: CanvasNode, box: { width: number; height: number }, goToFrame: (frameId: string) => boolean) => ReactNode;
  onExit: () => void;
}) {
  const [index, setIndex] = useState(0);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const stage = useRef<HTMLDivElement>(null);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const last = frames.length - 1;
  const at = Math.min(index, Math.max(last, 0));

  const go = useCallback((delta: number) => setIndex((i) => Math.max(0, Math.min(i + delta, last))), [last]);

  /** Jump to a frame by id (a frame link). False, and no move, when it is not in the deck. */
  const goToFrame = useCallback(
    (frameId: string) => {
      const target = frames.findIndex((f) => f.id === frameId);
      if (target < 0) return false;
      setIndex(target);
      return true;
    },
    [frames],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = presentActionForKey(e.key);
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();
      if (action === "exit") onExit();
      else go(action === "next" ? 1 : -1);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [go, onExit]);

  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => setBox({ width: el.clientWidth, height: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    touchStart.current = t ? { x: t.clientX, y: t.clientY } : null;
  };
  const onTouchEnd = (e: TouchEvent) => {
    const start = touchStart.current;
    const t = e.changedTouches[0];
    touchStart.current = null;
    if (!start || !t) return;
    const dx = t.clientX - start.x;
    if (Math.abs(dx) >= SWIPE_MIN && Math.abs(dx) > Math.abs(t.clientY - start.y)) go(dx < 0 ? 1 : -1);
  };

  const frame = frames[at];
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Present"
      data-testid="planning-canvas-present"
      data-canvas-present=""
      className="fixed inset-0 z-50 flex flex-col bg-background"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <span className="min-w-0 truncate text-sm font-medium text-foreground" data-testid="present-title">
          {frame ? frame.title || "Untitled frame" : "No frames"}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <Button type="button" size="icon-sm" variant="ghost" aria-label="Previous frame" disabled={at <= 0} onClick={() => go(-1)}>
            <ChevronLeft className="size-4" />
          </Button>
          <span className="text-xs text-muted-foreground" data-testid="present-position">
            {frames.length === 0 ? "0 / 0" : `${at + 1} / ${frames.length}`}
          </span>
          <Button type="button" size="icon-sm" variant="ghost" aria-label="Next frame" disabled={at >= last} onClick={() => go(1)}>
            <ChevronRight className="size-4" />
          </Button>
          <Button type="button" size="icon-sm" variant="ghost" aria-label="Exit present mode" onClick={onExit}>
            <X className="size-4" />
          </Button>
        </div>
      </div>
      <div ref={stage} className="relative min-h-0 flex-1 overflow-hidden" data-testid="present-stage">
        {frame ? (
          renderFrame(frame, box, goToFrame)
        ) : (
          <p className="p-6 text-center text-sm text-muted-foreground">This board has no frames to present. Add a frame to start.</p>
        )}
      </div>
    </div>
  );
}

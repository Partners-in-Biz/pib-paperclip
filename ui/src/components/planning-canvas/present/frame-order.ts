import type { CanvasNode } from "@paperclipai/shared";

/**
 * Frames in slide order (12b-2): frames with a `slideOrder` first, lowest first; the rest follow
 * by position (top to bottom, then left to right). Ties keep a stable, id-based order.
 */
export function orderFrames(nodes: readonly CanvasNode[], slideOrders: ReadonlyMap<string, number>): CanvasNode[] {
  return nodes
    .filter((n) => n.kind === "frame")
    .sort((a, b) => {
      const oa = slideOrders.get(a.id);
      const ob = slideOrders.get(b.id);
      if (oa !== undefined && ob !== undefined && oa !== ob) return oa - ob;
      if ((oa === undefined) !== (ob === undefined)) return oa === undefined ? 1 : -1;
      return a.y - b.y || a.x - b.x || a.id.localeCompare(b.id);
    });
}

/** Move one frame to a new index; returns the whole new order as key to 0-based position. */
export function reorderFrames(ordered: readonly CanvasNode[], fromId: string, toIndex: number): Map<string, number> {
  const ids = ordered.map((f) => f.id);
  const from = ids.indexOf(fromId);
  const out = new Map<string, number>();
  if (from < 0) return out;
  ids.splice(from, 1);
  ids.splice(Math.max(0, Math.min(toIndex, ids.length)), 0, fromId);
  ids.forEach((id, i) => out.set(id, i));
  return out;
}

export type PresentAction = "next" | "prev" | "exit";

/** The key a presenter uses, as an action; null for any other key. */
export function presentActionForKey(key: string): PresentAction | null {
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
    case " ":
    case "Spacebar":
    case "PageDown":
      return "next";
    case "ArrowLeft":
    case "ArrowUp":
    case "PageUp":
      return "prev";
    case "Escape":
      return "exit";
    default:
      return null;
  }
}

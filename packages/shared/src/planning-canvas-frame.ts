/**
 * Frame membership by geometry (moved from `ui/src/lib/planning-canvas-helpers.ts`
 * so the server's template snapshot uses the same rule as the board UI): a
 * node belongs to a frame when its centre lies inside the frame. Frames are
 * never children of a frame.
 */
export interface PlanningCanvasFrameGeometry {
  id: string;
  kind: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** True when the centre of `box` lies inside `frame` (edges included). */
export function centreInsideFrame(frame: Omit<PlanningCanvasFrameGeometry, "id" | "kind">, box: Omit<PlanningCanvasFrameGeometry, "id" | "kind">) {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  return cx >= frame.x && cx <= frame.x + frame.width && cy >= frame.y && cy <= frame.y + frame.height;
}

/** Nodes whose centre lies inside a frame node (frames themselves excluded). */
export function getNodesInsideFrame<T extends PlanningCanvasFrameGeometry>(frame: T, allNodes: T[]): T[] {
  if (frame.kind !== "frame") return [];
  return allNodes.filter((node) => node.id !== frame.id && node.kind !== "frame" && centreInsideFrame(frame, node));
}

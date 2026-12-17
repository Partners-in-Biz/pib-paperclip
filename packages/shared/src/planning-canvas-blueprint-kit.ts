import type { CanvasNodeColor, CanvasShapeVariant, PlanningCanvasItemInput } from "./types/planning-canvas.js";

/** Item builders shared by the built-in blueprints and the AI playbooks (plan PAR-14257 D 18). */

export type NodeOpts = { color?: CanvasNodeColor; width?: number; height?: number; shape?: CanvasShapeVariant };

export function node(kind: "frame" | "sticky" | "text" | "shape", key: string, x: number, y: number, title: string, content: string, opts: NodeOpts = {}): PlanningCanvasItemInput {
  const frame = kind === "frame";
  return {
    itemType: "node",
    key,
    kind,
    x,
    y,
    width: opts.width ?? (frame ? 760 : 220),
    height: opts.height ?? (frame ? 420 : 120),
    zIndex: frame ? 0 : 1,
    color: opts.color ?? (frame ? "slate" : "yellow"),
    title,
    content,
    ...(opts.shape ? { shape: opts.shape } : {}),
  };
}

export function edge(key: string, fromKey: string, toKey: string, label?: string): PlanningCanvasItemInput {
  return { itemType: "connector", key, fromKey, toKey, ...(label ? { label } : {}) };
}

/** Stickies laid out in a frame, two per row. */
export function column(frameKey: string, x: number, y: number, title: string, color: CanvasNodeColor, stickies: Array<[key: string, title: string, content: string]>) {
  const height = 80 + Math.ceil(stickies.length / 2) * 150;
  return [
    node("frame", frameKey, x, y, title, "", { width: 520, height }),
    ...stickies.map(([key, stickyTitle, content], i) => node("sticky", key, x + 20 + (i % 2) * 250, y + 60 + Math.floor(i / 2) * 150, stickyTitle, content, { color })),
  ];
}

export const keysOf = (rows: Array<[string, string, string]>) => rows.map(([key]) => key);

import { clampZoom } from "@/components/planning-canvas/canvas-constants";

type Box = { x: number; y: number; width: number; height: number };
export type FitViewport = { x: number; y: number; zoom: number };

/** Below this board width (the `md` breakpoint) Fit keeps text readable instead of showing everything. */
export const MOBILE_FIT_MAX_WIDTH = 768;
/** Lowest zoom Fit lands on at phone width. Below it card text is too small to read. */
export const MOBILE_FIT_MIN_ZOOM = 0.8;
const FIT_PADDING = 80;
const MOBILE_FIT_MARGIN = 16;

/**
 * Viewport for "Fit to screen". On a wide board it shows every node. On a phone it never goes below
 * MOBILE_FIT_MIN_ZOOM: when that crops the content it anchors the top-left of the content in view.
 */
export function fitViewport(nodes: Box[], rect: { width: number; height: number }): FitViewport {
  if (nodes.length === 0) return { x: 40, y: 40, zoom: 1 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
  }
  const contentW = Math.max(200, maxX - minX + FIT_PADDING * 2);
  const contentH = Math.max(200, maxY - minY + FIT_PADDING * 2);
  const fitted = clampZoom(Math.min(rect.width / contentW, rect.height / contentH, 1.1));
  const mobile = rect.width < MOBILE_FIT_MAX_WIDTH;
  if (mobile && fitted < MOBILE_FIT_MIN_ZOOM) {
    return { x: Math.round(MOBILE_FIT_MARGIN - minX * MOBILE_FIT_MIN_ZOOM), y: Math.round(MOBILE_FIT_MARGIN - minY * MOBILE_FIT_MIN_ZOOM), zoom: MOBILE_FIT_MIN_ZOOM };
  }
  return {
    x: Math.round((rect.width - (maxX - minX) * fitted) / 2 - minX * fitted),
    y: Math.round((rect.height - (maxY - minY) * fitted) / 2 - minY * fitted),
    zoom: fitted,
  };
}

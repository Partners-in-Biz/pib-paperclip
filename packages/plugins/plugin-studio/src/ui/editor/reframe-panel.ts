/** Reframe button logic (PAR-10126 T7): pure helpers, no React. */
import type { EditDoc } from "../../video-edit/timeline.js";

export interface ReframeEngineOption { key: string; label: string; isDefault?: boolean; qualityNote?: string; configured?: boolean }

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

/** The edit's frame as "9:16 (1080 x 1920)"; null before the doc loads. */
export function frameLabel(doc: Pick<EditDoc, "project"> | null): string | null {
  const w = doc?.project?.width;
  const h = doc?.project?.height;
  if (!w || !h) return null;
  const g = gcd(w, h);
  return `${w / g}:${h / g} (${w} × ${h})`;
}

/** True when the clip has x or y keys: a reframe replaces them. */
export function hasPositionKeys(clip: { keyframes?: { x?: unknown[]; y?: unknown[] } }): boolean {
  const k = clip.keyframes;
  return Boolean(k && ((k.x && k.x.length) || (k.y && k.y.length)));
}

/** The engine preselected: the company default, else the first one. */
export function defaultEngine(options: readonly ReframeEngineOption[]): string {
  return (options.find((o) => o.isDefault) ?? options[0])?.key ?? "";
}

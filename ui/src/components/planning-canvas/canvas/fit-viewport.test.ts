import { describe, expect, it } from "vitest";
import { MOBILE_FIT_MIN_ZOOM, fitViewport } from "./fit-viewport";

const big = Array.from({ length: 40 }, (_, i) => ({ x: (i % 8) * 300, y: Math.floor(i / 8) * 220, width: 230, height: 150 }));

describe("fitViewport", () => {
  it("resets for an empty board", () => {
    expect(fitViewport([], { width: 390, height: 700 })).toEqual({ x: 40, y: 40, zoom: 1 });
  });
  it("keeps the whole board in view on a wide screen", () => {
    expect(fitViewport(big, { width: 1440, height: 900 }).zoom).toBeLessThan(MOBILE_FIT_MIN_ZOOM);
  });
  it("floors the zoom on a phone and anchors the top-left of the content", () => {
    const v = fitViewport(big, { width: 390, height: 700 });
    expect(v.zoom).toBe(MOBILE_FIT_MIN_ZOOM);
    expect(v.x).toBe(16);
    expect(v.y).toBe(16);
  });
  it("still centres a small board on a phone", () => {
    const v = fitViewport([{ x: 0, y: 0, width: 100, height: 100 }], { width: 390, height: 700 });
    expect(v.zoom).toBeGreaterThanOrEqual(MOBILE_FIT_MIN_ZOOM);
    expect(v.x).toBeGreaterThan(0);
  });
});

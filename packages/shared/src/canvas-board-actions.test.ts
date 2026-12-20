import { describe, expect, it } from "vitest";
import { planningCanvasThemeHex } from "./canvas-board-actions.js";
import { parsePlanningCanvasTheme } from "./validators/planning-canvas.js";

describe("planningCanvasThemeHex (PAR-21341)", () => {
  it("keeps #rrggbb, lower-cased, and drops everything else", () => {
    expect(planningCanvasThemeHex("#AABBCC")).toBe("#aabbcc");
    for (const bad of ["red;}x{", "url(https://evil.test/x)", "#abc", "#aabbccdd", " #aabbcc", "red", 5, null, undefined]) {
      expect(planningCanvasThemeHex(bad)).toBeNull();
    }
  });

  it("agrees with core's theme gate", () => {
    for (const value of ["#AABBCC", "#123456", "red;}x{", "url(x)", "#abc"]) {
      const ok = parsePlanningCanvasTheme({ colors: { blue: value } }).success;
      expect(ok).toBe(planningCanvasThemeHex(value) !== null);
    }
  });
});

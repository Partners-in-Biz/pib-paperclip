import { describe, expect, it } from "vitest";
import { canvasColorLowContrast, canvasThemeCssVars, contrastRatio, themedCanvasTokens, validCanvasTheme, withBoardTheme } from "./planning-canvas-theme";

describe("planning canvas theme helpers (PAR-21340)", () => {
  it("ignores a stored value the shared validator refuses, so it never reaches a style attribute", () => {
    expect(validCanvasTheme({ colors: { blue: "red;}x{" } })).toBeNull();
    expect(validCanvasTheme({ colors: { blue: "url(x)" } })).toBeNull();
    expect(validCanvasTheme({ colors: { teal: "#112233" } })).toBeNull();
    expect(validCanvasTheme("nope")).toBeNull();
    expect(validCanvasTheme(null)).toBeNull();
    expect(canvasThemeCssVars(validCanvasTheme({ colors: { blue: "red;}x{" } }))).toEqual({});
  });

  it("turns a valid theme into --canvas-<token> variables and a token list, in token order", () => {
    const theme = validCanvasTheme({ colors: { rose: "#E11D48", yellow: "#fde047" } });
    expect(canvasThemeCssVars(theme)).toEqual({ "--canvas-yellow": "#fde047", "--canvas-rose": "#e11d48" });
    expect(themedCanvasTokens(theme)).toEqual(["yellow", "rose"]);
  });

  it("computes WCAG contrast and flags text below 3:1 per scheme", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 0);
    // Light scheme: dark text. A near-black colour is low contrast, a near-white one is fine.
    expect(canvasColorLowContrast("#111111", false)).toBe(true);
    expect(canvasColorLowContrast("#fafafa", false)).toBe(false);
    // Dark scheme: light text.
    expect(canvasColorLowContrast("#111111", true)).toBe(false);
    expect(canvasColorLowContrast("#fafafa", true)).toBe(true);
    expect(canvasColorLowContrast("nonsense", false)).toBe(false);
  });

  it("swaps the theme into a cached board and leaves a missing cache alone", () => {
    expect(withBoardTheme({ id: "b", theme: null, palette: null }, { a: 1 }, { b: 2 })).toEqual({ id: "b", theme: { a: 1 }, palette: { b: 2 } });
    expect(withBoardTheme(undefined, 1, 2)).toBeUndefined();
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { canvasFontCssVars, canvasFontsToLoad, loadCanvasFont } from "./planning-canvas-fonts";

const created: Array<{ family: string; source: string }> = [];
beforeEach(() => {
  created.length = 0;
  class FakeFace {
    constructor(public family: string, public source: string) {
      created.push({ family, source });
    }
    async load() {
      return this as unknown as FontFace;
    }
  }
  vi.stubGlobal("FontFace", FakeFace);
  Object.defineProperty(document, "fonts", { value: { add: vi.fn() }, configurable: true });
});
afterEach(() => vi.unstubAllGlobals());

it("names no file to load for no theme, no fonts, or inter alone", () => {
  expect(canvasFontsToLoad(null)).toEqual([]);
  expect(canvasFontsToLoad({ colors: { blue: "#3b82f6" } })).toEqual([]);
  expect(canvasFontsToLoad({ fonts: { heading: "inter", body: "inter" } })).toEqual([]);
  expect(canvasFontCssVars(null)).toEqual({});
});

it("lists each bundled font once, heading first", () => {
  expect(canvasFontsToLoad({ fonts: { heading: "caveat", body: "caveat" } })).toEqual(["caveat"]);
  expect(canvasFontsToLoad({ fonts: { heading: "poppins", body: "merriweather" } })).toEqual(["poppins", "merriweather"]);
});

it("loads a font's two faces once, however often it is asked", async () => {
  await Promise.all([loadCanvasFont("merriweather"), loadCanvasFont("merriweather")]);
  await loadCanvasFont("merriweather");
  expect(created.map((c) => c.source)).toEqual([
    'url(/fonts/merriweather-latin-400-normal.woff2) format("woff2")',
    'url(/fonts/merriweather-latin-700-normal.woff2) format("woff2")',
  ]);
  await loadCanvasFont("inter");
  expect(created).toHaveLength(2);
});

it("sets only the variables for the fonts named", () => {
  expect(canvasFontCssVars({ fonts: { body: "poppins" } })).toEqual({ "--canvas-font-body": '"PC Poppins", sans-serif' });
});

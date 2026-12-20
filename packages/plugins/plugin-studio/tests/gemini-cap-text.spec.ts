/** A cap change must not leave stale operator-facing text (PAR-21284). */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GEMINI_MONTHLY_USD_CAP, geminiCapCredits } from "../src/gemini/price.js";

describe("Gemini cap text", () => {
  it("README states the current cap and credits", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).toContain(`a hard USD ${GEMINI_MONTHLY_USD_CAP} a month`);
    expect(readme).toContain(`${geminiCapCredits()} credits`);
    expect(readme).not.toMatch(/USD 30 Gemini|USD 30\/mo|USD 30 a month/);
  });
});

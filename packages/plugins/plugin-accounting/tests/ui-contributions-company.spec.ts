/**
 * PAR-21665: the sidebar row asks `ui-contributions` for the viewed company, as the Cockpit group does (PAR-21663).
 * Reads the shipped UI source; a call that drops the company, or a new single-argument call, fails here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = readFileSync(join(import.meta.dirname, "..", "src", "ui", "index.tsx"), "utf8");

/** The text between the call's opening and matching closing parenthesis. */
function callArgs(text: string, from: number): string {
  let depth = 0;
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")" && --depth === 0) return text.slice(from + 1, i);
  }
  throw new Error("unclosed call");
}

describe("accounting sidebar reads ui-contributions for the viewed company (PAR-21665)", () => {
  it("every useGroupedNav call passes the host company", () => {
    const calls = [...SRC.matchAll(/\buseGroupedNav\(/g)].map((m) => callArgs(SRC, m.index! + "useGroupedNav".length).trim());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(`"partnersinbiz.accounting", context.companyId`);
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERRUPT_KEY, readInterrupt, saveInterrupt } from "../src/ui/interrupt-pref.js";

function pointer(coarse: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: coarse && query === "(pointer: coarse)", media: query }));
}

describe("Interrupt by talking default (PAR-15051 M1)", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it("defaults to off when pointer: coarse (a phone), on otherwise", () => {
    pointer(true);
    expect(readInterrupt()).toBe(false);
    pointer(false);
    expect(readInterrupt()).toBe(true);
  });
  it("a saved choice wins on either device", () => {
    pointer(true);
    saveInterrupt(true);
    expect(localStorage.getItem(INTERRUPT_KEY)).toBe("on");
    expect(readInterrupt()).toBe(true);
    pointer(false);
    saveInterrupt(false);
    expect(readInterrupt()).toBe(false);
  });
});

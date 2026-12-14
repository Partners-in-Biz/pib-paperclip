import { describe, expect, it } from "vitest";
import { previewPercentageMinor, rateLabel, toMinor, tryMinor, tryRateBp } from "../src/ui/amount.js";

describe("amount parsing in the UI", () => {
  it("reads South African and plain formats into minor units", () => {
    expect(toMinor("1 234,50")).toBe(123450);
    expect(toMinor("1234.5")).toBe(123450);
    expect(toMinor("R 99")).toBe(9900);
  });

  it("tryMinor never throws, so a form can check an empty box while rendering", () => {
    expect(tryMinor("")).toBeNull();
    expect(tryMinor("abc")).toBeNull();
    expect(tryMinor("12.00")).toBe(1200);
  });

  it("toMinor still throws for an empty amount on submit", () => {
    expect(() => toMinor("")).toThrow("Enter a valid amount");
  });
});

describe("percentage line helpers in the UI", () => {
  it("reads a rate into basis points, refusing 0, over 100 and 3 decimals", () => {
    expect(tryRateBp("15")).toBe(1500);
    expect(tryRateBp("12,5%")).toBe(1250);
    expect(tryRateBp("12.25")).toBe(1225);
    for (const bad of ["", "0", "100.01", "1.234", "abc", "-5"]) expect(tryRateBp(bad)).toBeNull();
    expect(tryRateBp("100")).toBe(10_000);
  });

  it("previews half up and exactly for a large base", () => {
    expect(previewPercentageMinor(1_000_000, 1500)).toBe(150_000);
    expect(previewPercentageMinor(987_654_321, 1225)).toBe(120_987_654);
    expect(previewPercentageMinor(1, 5000)).toBe(1);
    expect(previewPercentageMinor(0, 1500)).toBe(0);
  });

  it("labels rates like the server", () => {
    expect([1500, 1250, 1225, 1].map(rateLabel)).toEqual(["15%", "12.5%", "12.25%", "0.01%"]);
  });
});

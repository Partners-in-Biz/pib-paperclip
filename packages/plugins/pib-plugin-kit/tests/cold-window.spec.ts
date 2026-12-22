import { describe, expect, it } from "vitest";
import { COUNTRY_TIME_ZONES, coldTimeZones, isInColdWindow, nextColdWindow } from "../src/index.js";

const at = (iso: string) => new Date(iso);
const open = (iso: string, country: string) => isInColdWindow(at(iso), coldTimeZones(country));
const next = (iso: string, country: string) => nextColdWindow(at(iso), coldTimeZones(country))?.toISOString() ?? null;

/** 2027-01-12 is a Tuesday. */
describe("cold send window", () => {
  it.each([
    ["GB", "2027-01-12T09:00:00Z", "2027-01-12T16:30:00Z"],
    ["ZA", "2027-01-12T07:00:00Z", "2027-01-12T14:30:00Z"],
    // US: from 09:00 in Los Angeles to 16:30 in New York, winter and summer.
    ["US", "2027-01-12T17:00:00Z", "2027-01-12T21:30:00Z"],
    ["US", "2027-07-13T16:00:00Z", "2027-07-13T20:30:00Z"],
  ])("%s opens at %s and closes at %s", (country, from, to) => {
    expect(open(from, country)).toBe(true);
    expect(open(new Date(at(from).getTime() - 60_000).toISOString(), country)).toBe(false);
    expect(open(new Date(at(to).getTime() - 60_000).toISOString(), country)).toBe(true);
    expect(open(to, country)).toBe(false);
  });

  it("moves Friday 16:30 to Monday 09:00 and keeps an open time", () => {
    expect(next("2027-01-15T16:30:00Z", "GB")).toBe("2027-01-18T09:00:00.000Z");
    expect(next("2027-01-15T14:30:00Z", "ZA")).toBe("2027-01-18T07:00:00.000Z");
    expect(next("2027-01-12T10:07:31Z", "GB")).toBe("2027-01-12T10:07:31.000Z");
    expect(next("2027-01-12T08:59:59Z", "GB")).toBe("2027-01-12T09:00:00.000Z");
  });

  it("follows the UK clock forward and back", () => {
    // Clocks go forward on 2027-03-28 and back on 2027-10-31.
    expect(next("2027-03-26T16:30:00Z", "GB")).toBe("2027-03-29T08:00:00.000Z");
    expect(next("2027-10-29T15:30:00Z", "GB")).toBe("2027-11-01T09:00:00.000Z");
  });

  it("gives no zone and no window for an unknown country", () => {
    for (const country of [null, undefined, "", "XX", "United Kingdom", "toString"]) {
      expect(coldTimeZones(country)).toEqual([]);
    }
    expect(open("2027-01-12T10:00:00Z", "XX")).toBe(false);
    expect(next("2027-01-12T10:00:00Z", "XX")).toBeNull();
    expect(coldTimeZones(" uk ")).toEqual(["Europe/London"]);
  });

  it("never falls back to another zone or sends on bad input", () => {
    expect(isInColdWindow(at("2027-01-12T10:00:00Z"), ["Mars/Olympus"])).toBe(false);
    expect(nextColdWindow(at("2027-01-12T10:00:00Z"), ["Africa/Johannesburg", "Mars/Olympus"])).toBeNull();
    expect(nextColdWindow(at("nonsense"), ["Europe/London"])).toBeNull();
  });

  it("finds a shared opening for every listed country except Russia", () => {
    for (const country of Object.keys(COUNTRY_TIME_ZONES)) {
      expect([country, next("2027-01-12T00:00:00Z", country) !== null]).toEqual([country, country !== "RU"]);
    }
  });
});

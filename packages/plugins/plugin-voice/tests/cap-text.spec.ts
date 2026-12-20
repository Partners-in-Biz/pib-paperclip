/** A cap change must not leave stale operator-facing text (PAR-21284). */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { instanceConfigSchema } from "../src/config.js";
import { LIVE_DAY_CAP_MICRO_USD, LIVE_MONTH_CAP_MICRO_USD } from "../src/live-price.js";

const usd = (micro: number) => micro / 1_000_000;

describe("Live cap text", () => {
  it("config description and README state the current caps", () => {
    const day = usd(LIVE_DAY_CAP_MICRO_USD);
    const month = usd(LIVE_MONTH_CAP_MICRO_USD);
    expect(JSON.stringify(instanceConfigSchema)).toContain(`USD ${day} a day, USD ${month} a month`);
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).toContain(`USD ${day} a UTC day and USD ${month} a UTC month`);
  });
});

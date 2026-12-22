import { describe, expect, it } from "vitest";
import { UNSETTLED_RETRY_MAX_MS, unsettledRetryDelayMs } from "../services/unsettled-retry-backoff.js";

describe("unsettledRetryDelayMs", () => {
  const now = Date.parse("2026-12-22T00:00:00Z");
  const delay = (waitedMs: number) => unsettledRetryDelayMs(now - waitedMs, { minimumMs: 30_000, divisor: 4, now });

  it("keeps the minimum while the work is recent, then grows, then stops at a day", () => {
    expect(delay(0)).toBe(30_000);
    expect(delay(120_000)).toBe(30_000);
    expect(delay(60 * 60_000)).toBe(15 * 60_000);
    expect(delay(40 * UNSETTLED_RETRY_MAX_MS)).toBe(UNSETTLED_RETRY_MAX_MS);
  });

  it("uses the minimum without a usable timestamp or with one in the future", () => {
    expect(unsettledRetryDelayMs(null, { minimumMs: 30_000, divisor: 4, now })).toBe(30_000);
    expect(unsettledRetryDelayMs(new Date(Number.NaN), { minimumMs: 30_000, divisor: 4, now })).toBe(30_000);
    expect(delay(-60_000)).toBe(30_000);
  });
});

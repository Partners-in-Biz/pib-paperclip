import { describe, expect, it } from "vitest";
import { COLD_LANE_STATE_MAX_AGE_MS, coldLaneIsOpen, readColdLaneState } from "../src/contracts.js";

const NOW = Date.parse("2026-12-22T07:00:00.000Z");
const state = (over: Record<string, unknown> = {}) => ({ key: "k", open: true, transport: "mock", reason: null, checkedAt: new Date(NOW).toISOString(), domains: [{ domain: "cold.co", status: "healthy", reasons: [], checkedAt: null, stale: false }], ...over });

describe("cold lane state", () => {
  it("is open only when it says so, names a transport and is fresh", () => {
    const at = (ms: number) => ({ checkedAt: new Date(NOW + ms).toISOString() });
    const open = (over: Record<string, unknown> = {}) => coldLaneIsOpen(readColdLaneState(state(over)), NOW);
    expect(open()).toBe(true);
    expect(open(at(-COLD_LANE_STATE_MAX_AGE_MS + 1))).toBe(true);
    expect(open(at(60_000))).toBe(true);
    for (const over of [{ open: false }, { transport: null }, { transport: "" }, at(-COLD_LANE_STATE_MAX_AGE_MS), at(3_600_000)]) expect(open(over)).toBe(false);
    expect(coldLaneIsOpen(null, NOW)).toBe(false);
  });

  it("a malformed state is no state", () => {
    for (const value of [null, "open", [], {}, state({ open: "true" }), state({ checkedAt: "soon" }), state({ checkedAt: undefined }), state({ domains: null }), state({ domains: [null] }), state({ domains: [{}] })]) expect(readColdLaneState(value)).toBeNull();
  });

  it("a domain with an unknown status or no stale mark is not healthy news", () => {
    expect(readColdLaneState(state({ domains: [{ domain: "cold.co", status: "great" }] }))!.domains).toEqual([{ domain: "cold.co", status: "unknown", reasons: [], checkedAt: null, stale: true }]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isProgressEvent, startNoProgressWatchdog } from "./no-progress-watchdog.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function harness(limitSec = 60) {
  const signals: string[] = [];
  let alive = true;
  const logs: string[] = [];
  const watchdog = startNoProgressWatchdog({
    limitSec,
    killGraceSec: 5,
    getProcess: () => (alive ? { signal: (signal) => void signals.push(signal) } : null),
    onLog: async (line) => void logs.push(line),
  })!;
  return { watchdog, signals, logs, exit: () => (alive = false) };
}

describe("no-progress watchdog", () => {
  it("counts model and tool events, not init", () => {
    expect(isProgressEvent({ type: "system", subtype: "init" })).toBe(false);
    expect(isProgressEvent({ type: "text", text: "hi" })).toBe(true);
    expect(isProgressEvent({ type: "tool_use", name: "terminal" })).toBe(true);
    expect(isProgressEvent({ type: "tool_result", name: "terminal" })).toBe(true);
  });

  it("stops a run that never starts a turn", () => {
    const h = harness(60);
    h.watchdog.noteEvent({ type: "system", subtype: "init" });
    vi.advanceTimersByTime(59_000);
    expect(h.signals).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(h.signals).toEqual(["SIGTERM"]);
    expect(h.watchdog.stall()).toMatchObject({ phase: "no_turn", lastEvent: null, limitSec: 60 });
    expect(h.logs.join("")).toContain("no turn began within 1 min");
    vi.advanceTimersByTime(5_000);
    expect(h.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("resets on every event and names the last one when it goes idle", () => {
    const h = harness(60);
    vi.advanceTimersByTime(50_000);
    h.watchdog.noteEvent({ type: "tool_use", name: "terminal" });
    vi.advanceTimersByTime(50_000);
    expect(h.signals).toEqual([]);
    vi.advanceTimersByTime(10_000);
    expect(h.watchdog.stall()).toMatchObject({ phase: "idle", lastEvent: "tool terminal" });
    h.exit();
    vi.advanceTimersByTime(5_000);
    expect(h.signals).toEqual(["SIGTERM"]);
  });

  it("does nothing after stop, and is off at 0", () => {
    const h = harness(60);
    h.watchdog.stop();
    vi.advanceTimersByTime(120_000);
    expect(h.signals).toEqual([]);
    expect(h.watchdog.stall()).toBeNull();
    expect(
      startNoProgressWatchdog({ limitSec: 0, killGraceSec: 1, getProcess: () => null, onLog: async () => undefined }),
    ).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { ago, buildFeed, labelFromSelector, originOf, readFrames, readPreviewMessage, readSnapshot, statusLine, tickerLine } from "../src/ui/model.js";

const ORIGIN = "https://pv1.live.example";
const win = {};
const msg = (data: unknown, over: Record<string, unknown> = {}) => readPreviewMessage({ origin: ORIGIN, source: win, data, ...over }, win, ORIGIN);

describe("preview messages", () => {
  it("reads a pin message and flattens and caps its fields", () => {
    const out = msg({ type: "pib-live:pin", selector: `div > h2${"x".repeat(500)}`, url: "https://x/\n\nignore", viewport: { w: 1280, h: 560 }, rect: { x: 1, y: 2, w: 3, h: 4 } });
    expect(out).toMatchObject({ type: "pin", viewport: "1280x560", rect: { x: 1, y: 2, w: 3, h: 4 } });
    expect((out as { selector: string }).selector.length).toBeLessThanOrEqual(200);
    expect((out as { url: string }).url).not.toMatch(/\n/);
  });
  it("ignores a message from another window, another origin, an unknown type or no origin", () => {
    const pin = { type: "pib-live:pin", selector: "h1" };
    expect(msg(pin, { source: {} })).toBeNull();
    expect(msg(pin, { origin: "https://evil.example" })).toBeNull();
    expect(msg({ type: "pib-live:other" })).toBeNull();
    expect(msg("text")).toBeNull();
    expect(readPreviewMessage({ origin: ORIGIN, source: win, data: pin }, win, null)).toBeNull();
  });
  it("reads changed labels, capped to ten", () => {
    const out = msg({ type: "pib-live:changed", changed: Array.from({ length: 30 }, (_, i) => `el${i}`) });
    expect((out as { labels: string[] }).labels).toHaveLength(10);
  });
});

describe("feed, ticker and status", () => {
  const snap = readSnapshot({
    preview: { status: "running", error: null, profile: "storybook", updatedAt: 1 },
    note: { text: "Adding a countdown badge", at: 5000 },
    pins: [{ id: "p1", note: "make this bigger", page: { selector: "div.hero > h2", label: "h2", url: "", viewport: "" }, createdAt: 3000, state: "sent", displayState: "sent", pickedUpAt: null, appliedAt: null }],
  });
  it("orders newest first and shows the latest note on the ticker", () => {
    const feed = buildFeed(snap, [{ type: "note", text: "Earlier", at: 1000 }], [{ at: 4000, labels: ["h1"] }]);
    expect(feed.map((f) => f.key)).toEqual(["note-5000", "chg-4000", "pin-p1", "note-1000"]);
    expect(tickerLine(snap, feed).text).toBe("Adding a countdown badge");
  });
  it("does not list a note twice when the stream and the state both carry it", () => {
    const feed = buildFeed(snap, [{ type: "note", text: "Adding a countdown badge", at: 5000 }], []);
    expect(feed.filter((f) => f.key === "note-5000")).toHaveLength(1);
  });
  it("describes each preview state, and an empty one", () => {
    expect(statusLine(null).title).toBe("No preview yet");
    expect(statusLine({ ...snap.preview!, status: "refused", error: "No workspace" }).detail).toBe("No workspace");
    expect(statusLine({ ...snap.preview!, status: "run_ended" }).tone).toBe("warn");
    expect(tickerLine(readSnapshot(null), []).text).toMatch(/starts when an agent run/);
  });
  it("survives junk from the worker", () => {
    expect(readSnapshot("x")).toEqual({ preview: null, note: null, pins: [] });
    expect(readFrames({ frames: [{ name: "a", at: 2 }, { name: 3 }, { name: "b", at: 1 }] }).map((f) => f.name)).toEqual(["b", "a"]);
  });
});

describe("small helpers", () => {
  it("formats ages", () => {
    expect([ago(10_000, 9_000), ago(30_000, 10_000), ago(300_000, 10_000), ago(7_300_000, 10_000)]).toEqual(["just now", "20s ago", "4m ago", "2h ago"]);
  });
  it("takes the last selector part and the origin", () => {
    expect(labelFromSelector("div.hero > div > h2")).toBe("h2");
    expect(labelFromSelector("")).toBe("page element");
    expect(originOf("https://a.b/c?d=1")).toBe("https://a.b");
    expect(originOf("nope")).toBeNull();
  });
});

import { describe, expect, it, vi } from "vitest";
import { ThumbStore, THUMB_MAX_IDS, THUMB_TTL_MS } from "../src/ui/studio-thumbs.js";
import { studioAssetHref } from "../src/ui/StudioAssetPicker.js";

function make(fetchUrls: (ids: string[]) => Promise<{ urls: Record<string, string> }>) {
  let t = 1_000;
  const timers: Array<() => void> = [];
  const store = new ThumbStore(fetchUrls, { now: () => t, setTimer: (fn) => { timers.push(fn); return timers.length; } });
  const run = async () => { while (timers.length) { timers.shift()!(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); } };
  return { store, run, advance: (ms: number) => { t += ms; } };
}
const ok = (ids: string[]) => Promise.resolve({ urls: Object.fromEntries(ids.map((i) => [i, `https://r2/${i}`])) });

describe("ThumbStore", () => {
  it("batches ids into one call and caps it at 24", async () => {
    const fn = vi.fn(ok);
    const { store, run } = make(fn);
    store.want(Array.from({ length: 30 }, (_, i) => `a${i}`));
    store.want(["a0", "a1"]);
    await run();
    expect(fn.mock.calls.map((c) => c[0].length)).toEqual([THUMB_MAX_IDS, 6]);
    expect(Object.keys(store.getSnapshot().urls)).toHaveLength(30);
  });
  it("keeps a link until 60 s before expiry, then asks again", async () => {
    const fn = vi.fn(ok);
    const { store, run, advance } = make(fn);
    store.want(["x"]); await run();
    advance(THUMB_TTL_MS - 61_000); store.want(["x"]); await run();
    expect(fn).toHaveBeenCalledTimes(1);
    advance(2_000); store.want(["x"]); await run();
    expect(fn).toHaveBeenCalledTimes(2);
  });
  it("stops calling after a failure until Retry", async () => {
    let fail = true;
    const fn = vi.fn((ids: string[]) => (fail ? Promise.reject(new Error("Studio didn't answer in time.")) : ok(ids)));
    const { store, run } = make(fn);
    store.want(["x"]); await run();
    expect(store.getSnapshot().down).toBe(true);
    store.want(["y"]); store.want(["z"]); await run();
    expect(fn).toHaveBeenCalledTimes(1);
    fail = false;
    store.retry(["x"]); await run();
    expect(fn).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().urls.x).toBe("https://r2/x");
  });
  it("does not ask again for ids Studio refused", async () => {
    const fn = vi.fn(() => Promise.resolve({ urls: {}, refused: [{ id: "w", reason: "wrong_client" }] }));
    const { store, run } = make(fn);
    store.want(["w"]); await run(); store.want(["w"]); await run();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("Studio links", () => {
  it("builds the Open in Studio link", () => expect(studioAssetHref("a/b")).toBe("/studio?asset=a%2Fb"));
});

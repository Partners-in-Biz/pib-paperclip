/**
 * The Studio bridge helpers (PAR-20678, plan PAR-20665 (b)): request names, payload, reply matching by request id and
 * the host-set company, the 10 s default timeout and `no_ack`, and refusing a missing restriction before any emit.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  registerStudioBridgeReplies,
  requestStudioAssets,
  requestStudioAssetUrls,
  requestStudioLink,
  requestStudioModels,
  STUDIO_BRIDGE_TIMEOUT_MS,
  STUDIO_PLUGIN_ID,
  studioBridgeAnswered,
  studioBridgeFailed,
  studioBridgeRequested,
  type StudioBridgeTarget,
} from "../src/studio-bridge.js";

type Handler = (event: { companyId: string; payload: unknown }) => Promise<void> | void;
type Reply = { event: string; companyId?: string; payload: Record<string, unknown> };

/** A fake event bus: emitted requests are answered by `answer` (one or more replies), replies reach the subscribed handlers. */
function bus(answer: (name: string, companyId: string, payload: Record<string, unknown>) => Reply | Reply[] | null) {
  const handlers = new Map<string, Handler[]>();
  const emitted: Array<{ name: string; companyId: string; payload: Record<string, unknown> }> = [];
  const ctx = {
    events: {
      on: (name: string, h: Handler) => void handlers.set(name, [...(handlers.get(name) ?? []), h]),
      emit: async (name: string, companyId: string, payload: Record<string, unknown>) => {
        emitted.push({ name, companyId, payload });
        const out = answer(name, companyId, payload);
        if (!out) return;
        queueMicrotask(() => {
          for (const reply of Array.isArray(out) ? out : [out]) {
            for (const h of handlers.get(`plugin.${STUDIO_PLUGIN_ID}.${reply.event}`) ?? []) void h({ companyId: reply.companyId ?? companyId, payload: reply.payload });
          }
        });
      },
    },
  };
  return { ctx: ctx as never, emitted, handlers };
}

const T: StudioBridgeTarget = { companyId: "co-1", userId: "user-1", restriction: "unrestricted", client: { kind: "company", ref: "acme" } };

afterEach(() => vi.useRealTimers());

describe("requests", () => {
  it("assets: emits the bare request name with person, restriction, client and query; parses the reply", async () => {
    const b = bus((_n, _c, p) => ({
      event: studioBridgeAnswered("assets"),
      payload: { requestId: p.requestId, assets: [{ id: "a1", name: "Cover", kind: "image", mime: "image/png", thumbUrl: "https://r2/x", linked: [{ type: "book", id: "b1" }, { type: "issue", id: "i1" }] }, { bad: true }] },
    }));
    const out = await requestStudioAssets(b.ctx, { ...T, query: { kind: "image", search: "cov", target: { type: "book", id: "b1" }, limit: 500 } });
    expect(out).toEqual({ status: "answered", requestId: expect.any(String), data: { assets: [{ id: "a1", name: "Cover", kind: "image", mime: "image/png", thumbUrl: "https://r2/x", linked: [{ type: "book", id: "b1" }] }] } });
    expect(b.emitted).toHaveLength(1);
    expect(b.emitted[0]).toMatchObject({
      name: studioBridgeRequested("assets"),
      companyId: "co-1",
      payload: { companyId: "co-1", userId: "user-1", restriction: "unrestricted", client: { kind: "company", ref: "acme" }, kind: "image", search: "cov", target: { type: "book", id: "b1" }, limit: 48 },
    });
    expect(b.emitted[0]!.name).toBe("studio.assets-requested");
  });

  it("asset-urls: keeps only asked-for ids; refused ids carry their reason", async () => {
    const b = bus((_n, _c, p) => ({
      event: studioBridgeAnswered("asset-urls"),
      payload: { requestId: p.requestId, urls: { a1: "https://r2/a1", zz: "https://r2/zz" }, refused: [{ id: "a2", reason: "wrong_client" }, { id: "zz", reason: "x" }] },
    }));
    const out = await requestStudioAssetUrls(b.ctx, { ...T, assetIds: ["a1", "a2", "a1"] });
    expect(out).toMatchObject({ status: "answered", data: { urls: { a1: "https://r2/a1" }, refused: [{ id: "a2", reason: "wrong_client" }] } });
    expect(b.emitted[0]!.payload.assetIds).toEqual(["a1", "a2"]);
  });

  it("asset-urls: more than 24 ids, or none, is refused without an emit", async () => {
    const b = bus(() => null);
    expect(await requestStudioAssetUrls(b.ctx, { ...T, assetIds: Array.from({ length: 25 }, (_, i) => `a${i}`) })).toMatchObject({ status: "failed", reason: "bad_request" });
    expect(await requestStudioAssetUrls(b.ctx, { ...T, assetIds: [] })).toMatchObject({ status: "failed", reason: "bad_request" });
    expect(b.emitted).toHaveLength(0);
  });

  it("link: the reply must name the same asset and target", async () => {
    const good = bus((_n, _c, p) => ({ event: studioBridgeAnswered("link"), payload: { requestId: p.requestId, assetId: "a1", targetType: "pen_name", targetId: "pn_1" } }));
    expect(await requestStudioLink(good.ctx, { ...T, assetId: "a1", target: { type: "pen_name", id: "pn_1" } })).toMatchObject({ status: "answered", data: { assetId: "a1", targetType: "pen_name", targetId: "pn_1" } });
    const other = bus((_n, _c, p) => ({ event: studioBridgeAnswered("link"), payload: { requestId: p.requestId, assetId: "a9", targetType: "pen_name", targetId: "pn_1" } }));
    expect(await requestStudioLink(other.ctx, { ...T, assetId: "a1", target: { type: "pen_name", id: "pn_1" } })).toMatchObject({ status: "failed", hint: "bad_reply" });
    const bad = bus(() => null);
    expect(await requestStudioLink(bad.ctx, { ...T, assetId: "a1", target: { type: "issue" as never, id: "i1" } })).toMatchObject({ status: "failed", reason: "bad_request" });
    expect(bad.emitted).toHaveLength(0);
  });

  it("models: parses ids, labels and options", async () => {
    const b = bus((_n, _c, p) => ({ event: studioBridgeAnswered("models"), payload: { requestId: p.requestId, models: [{ id: "m1", label: "Soul", ratios: ["1:1"], resolutions: ["1k"], maxRefs: 2 }, { id: 3 }] } }));
    expect(await requestStudioModels(b.ctx, T)).toMatchObject({ status: "answered", data: { models: [{ id: "m1", label: "Soul", ratios: ["1:1"], resolutions: ["1k"], maxRefs: 2 }] } });
  });

  it("a failed reply passes Studio's typed reason and hint through", async () => {
    const b = bus((_n, _c, p) => ({ event: studioBridgeFailed("assets"), payload: { requestId: p.requestId, reason: "restricted", hint: "No client work." } }));
    expect(await requestStudioAssets(b.ctx, T)).toMatchObject({ status: "failed", reason: "restricted", hint: "No client work." });
  });
});

describe("the person and the restriction", () => {
  it("an empty userId or a restriction other than restricted/unrestricted is refused before any emit", async () => {
    const b = bus(() => null);
    expect(await requestStudioModels(b.ctx, { ...T, userId: "  " })).toMatchObject({ status: "failed", reason: "restriction_unknown" });
    expect(await requestStudioModels(b.ctx, { ...T, restriction: "unavailable" })).toMatchObject({ status: "failed", reason: "restriction_unknown" });
    expect(await requestStudioModels(b.ctx, { ...T, restriction: undefined as never })).toMatchObject({ status: "failed", reason: "restriction_unknown" });
    expect(await requestStudioModels(b.ctx, { ...T, client: { kind: "vendor" as never, ref: "x" } })).toMatchObject({ status: "failed", reason: "bad_request" });
    expect(b.emitted).toHaveLength(0);
  });

  it("own work sends client null", async () => {
    const b = bus((_n, _c, p) => ({ event: studioBridgeAnswered("models"), payload: { requestId: p.requestId, models: [] } }));
    await requestStudioModels(b.ctx, { ...T, client: null });
    expect(b.emitted[0]!.payload.client).toBeNull();
  });
});

describe("reply matching and timeouts", () => {
  it("a reply for another company is never taken: no_ack", async () => {
    const b = bus((_n, _c, p) => ({ event: studioBridgeAnswered("models"), companyId: "co-other", payload: { requestId: p.requestId, models: [] } }));
    expect(await requestStudioModels(b.ctx, { ...T, timeoutMs: 30 })).toMatchObject({ status: "no_ack" });
  });

  it("a reply for another request id is never taken; the right one is", async () => {
    const b = bus((_n, _c, p) => [
      { event: studioBridgeAnswered("models"), payload: { requestId: "someoneelse1", models: [{ id: "wrong", label: "Wrong" }] } },
      { event: studioBridgeAnswered("models"), payload: { requestId: p.requestId, models: [{ id: "right", label: "Right" }] } },
    ]);
    expect(await requestStudioModels(b.ctx, T)).toMatchObject({ status: "answered", data: { models: [{ id: "right" }] } });
  });

  it("a reply on another op's event is never taken", async () => {
    const b = bus((_n, _c, p) => ({ event: studioBridgeAnswered("assets"), payload: { requestId: p.requestId, assets: [] } }));
    expect(await requestStudioModels(b.ctx, { ...T, timeoutMs: 30 })).toMatchObject({ status: "no_ack" });
  });

  it("waits 10 s by default, then no_ack; a late reply changes nothing", async () => {
    vi.useFakeTimers();
    expect(STUDIO_BRIDGE_TIMEOUT_MS).toBe(10_000);
    let late: (() => void) | null = null;
    const b = bus((_n, _c, p) => {
      late = () => {
        for (const h of b.handlers.get(`plugin.${STUDIO_PLUGIN_ID}.${studioBridgeAnswered("models")}`) ?? []) void h({ companyId: "co-1", payload: { requestId: p.requestId, models: [] } });
      };
      return null;
    });
    const pending = requestStudioModels(b.ctx, T);
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ status: "no_ack" });
    late!();
    expect(await pending).toMatchObject({ status: "no_ack" });
  });

  it("an emit that throws is a failure, not a hang", async () => {
    const ctx = { events: { on: () => undefined, emit: async () => { throw new Error("bus down"); } } } as never;
    expect(await requestStudioModels(ctx, T)).toMatchObject({ status: "failed", reason: "failed", hint: "bus down" });
  });

  it("a reused request id while one is pending is refused", async () => {
    const b = bus(() => null);
    const first = requestStudioModels(b.ctx, { ...T, requestId: "abcdef123456", timeoutMs: 30 });
    expect(await requestStudioModels(b.ctx, { ...T, requestId: "abcdef123456" })).toMatchObject({ status: "failed", hint: "duplicate_request_id" });
    expect(await first).toMatchObject({ status: "no_ack" });
  });

  it("subscribes to every op's two reply names once per context", () => {
    const b = bus(() => null);
    registerStudioBridgeReplies(b.ctx);
    registerStudioBridgeReplies(b.ctx);
    expect([...b.handlers.keys()].sort()).toEqual(
      ["asset-urls", "assets", "link", "models"].flatMap((op) => [`plugin.${STUDIO_PLUGIN_ID}.studio.${op}.answered`, `plugin.${STUDIO_PLUGIN_ID}.studio.${op}.failed`]).sort(),
    );
    for (const list of b.handlers.values()) expect(list).toHaveLength(1);
  });
});

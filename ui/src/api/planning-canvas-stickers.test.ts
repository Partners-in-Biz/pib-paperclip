import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPlugins = vi.hoisted(() => ({ bridgePerformAction: vi.fn() }));
vi.mock("./plugins", () => ({ pluginsApi: mockPlugins }));

import { planningCanvasStickersApi } from "./planning-canvas-stickers";

describe("planningCanvasStickersApi", () => {
  beforeEach(() => {
    mockPlugins.bridgePerformAction.mockReset();
    mockPlugins.bridgePerformAction.mockResolvedValue({ data: { ok: true } });
  });

  it("prices a prompt sticker through Studio's estimate with the sticker flag", async () => {
    await planningCanvasStickersApi.estimate("co-1", { projectId: null, boardId: "b1" }, "m1", "a fox");
    expect(mockPlugins.bridgePerformAction).toHaveBeenCalledWith(
      "partnersinbiz.studio",
      "estimate",
      { companyId: "co-1", boardScope: { projectId: null, boardId: "b1" }, model: "m1", prompt: "a fox", sticker: true },
      "co-1",
    );
  });

  it("generates with the confirmed amount and client", async () => {
    await planningCanvasStickersApi.generate("co-1", { projectId: null }, { model: "m1", prompt: "a fox", expectedCredits: 0.5, expectedClient: null });
    expect(mockPlugins.bridgePerformAction.mock.calls[0]![1]).toBe("generate");
    expect(mockPlugins.bridgePerformAction.mock.calls[0]![2]).toMatchObject({ sticker: true, expectedCredits: 0.5, expectedClient: null });
  });

  it("makes a sticker from an uploaded picture", async () => {
    await planningCanvasStickersApi.makeFromAsset("co-1", "asset-1", "Dog");
    expect(mockPlugins.bridgePerformAction).toHaveBeenCalledWith("partnersinbiz.studio", "make-sticker", { companyId: "co-1", assetId: "asset-1", name: "Dog" }, "co-1");
  });
});

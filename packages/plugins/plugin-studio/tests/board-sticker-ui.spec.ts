/** The photo path on the board card (PAR-21344): upload-image, then make-sticker, in the board client's work; no estimate, no generate. */
import { describe, expect, it, vi } from "vitest";
import { MAX_PHOTO_BYTES, photoProblem, stickerCardFromPhoto } from "../src/ui/board-sticker.js";
import { propsFromSettings, settingsFromProps } from "../src/ui/board-generate.js";

const file = (over: Partial<{ size: number; type: string; name: string }> = {}) => ({ size: 1000, type: "image/jpeg", name: "dog.jpg", ...over }) as unknown as File;

describe("stickerCardFromPhoto", () => {
  it("uploads into the board client's work, cuts out, and returns a Studio media card; never estimates or generates", async () => {
    const boardClient = vi.fn(async () => ({ effective: { ref: "company:acme" } }));
    const uploadImage = vi.fn(async () => ({ asset: { id: "photo-1" } }));
    const makeSticker = vi.fn(async () => ({ asset: { id: "sticker-1", name: "dog (sticker)" } }));
    const op = await stickerCardFromPhoto({ boardClient, uploadImage, makeSticker, readBase64: async () => "QUJD" }, { file: file(), companyId: "co", boardScope: { projectId: null }, at: { x: 5, y: 6 } });
    expect(uploadImage).toHaveBeenCalledWith({ companyId: "co", base64: "QUJD", name: "dog", client: "company:acme" });
    expect(makeSticker).toHaveBeenCalledWith({ companyId: "co", assetId: "photo-1", name: "dog (sticker)" });
    expect(op).toMatchObject({ op: "add", item: { x: 5, y: 6, data: { plugin: "partnersinbiz.studio", type: "studio-media", assetId: "sticker-1" } } });
  });

  it("own work when the board has no client; refuses a big or non-picture file before reading it", async () => {
    const uploadImage = vi.fn(async (_args?: Record<string, unknown>) => ({ asset: { id: "p" } }));
    const deps = { boardClient: async () => ({ effective: null }), uploadImage, makeSticker: async () => ({ asset: { id: "s" } }), readBase64: vi.fn(async () => "QUJD") };
    await stickerCardFromPhoto(deps, { file: file(), companyId: "co", boardScope: {}, at: { x: 0, y: 0 } });
    expect(uploadImage.mock.calls[0]![0]).not.toHaveProperty("client");
    await expect(stickerCardFromPhoto(deps, { file: file({ size: MAX_PHOTO_BYTES + 1 }), companyId: "co", boardScope: {}, at: { x: 0, y: 0 } })).rejects.toThrow(/10 MB/);
    expect(photoProblem({ size: 1, type: "image/gif" })).toMatch(/PNG, JPEG or WebP/);
    expect(deps.readBase64).toHaveBeenCalledTimes(1);
  });
});

describe("the card's sticker setting", () => {
  it("is kept in the node's props for an image card only", () => {
    const s = settingsFromProps({ kind: "image", prompt: "x", sticker: "1" });
    expect(s.sticker).toBe(true);
    expect(propsFromSettings(s).sticker).toBe("1");
    expect(settingsFromProps({ kind: "video", prompt: "x", sticker: "1" }).sticker).toBeUndefined();
    expect(propsFromSettings({ ...s, sticker: undefined })).not.toHaveProperty("sticker");
  });
});

import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { instanceConfigSchema } from "../src/config.js";
import { LOOK_PACKS, PROVIDERS, fakeReframeTrack, fineModelReady, matteModelReady, musicFor, reframeFor, yunetReady, providerOptions, providerStatus, resolveLookPack, resolveProvider, sttFor } from "../src/providers/registry.js";

const cfg = (def: Record<string, string | undefined>, key: string | null) =>
  ({
    providerDefault: async (c: "stt" | "tts") => def[c],
    hasSecret: async () => key !== null,
    xaiKey: async () => {
      if (!key) throw Object.assign(new Error('Voice needs an xAI key: set it under "xAI voice"'), { code: "not_configured" });
      return key;
    },
  }) as never;

describe("providers registry", () => {
  it("resolves override, then company default, then first", () => {
    expect(resolveProvider("stt").key).toBe("xai");
    expect(resolveProvider("tts", undefined, "xai").key).toBe("xai");
    expect(resolveProvider("stt", "xai", "nope").key).toBe("xai");
    expect(() => resolveProvider("stt", "nope", "xai")).toThrow(/Unknown provider/);
    expect(() => resolveProvider("tts", undefined, "nope")).toThrow(/Unknown provider/);
    try {
      resolveProvider("stt", "nope");
    } catch (e) {
      expect((e as { code?: string }).code).toBe("bad_request");
    }
  });

  it("reports status per capability without the key", async () => {
    expect(await providerStatus(cfg({}, "k"))).toEqual([
      { capability: "stt", provider: "xai", label: "xAI (Grok)", configured: true },
      { capability: "tts", provider: "xai", label: "xAI (Grok)", configured: true },
      { capability: "music", provider: "gemini", label: "Google Gemini", configured: true },
      expect.objectContaining({ capability: "reframe", provider: "local-face" }),
      expect.objectContaining({ capability: "matting", provider: "local-fast" }),
    ]);
    expect((await providerStatus(cfg({}, null))).filter((p) => p.capability !== "reframe" && p.capability !== "matting").every((p) => !p.configured)).toBe(true);
  });

  it("sttFor: bad provider and missing key fail; fake switch never needs a key", async () => {
    await expect(sttFor("nope", cfg({}, "k"))).rejects.toThrow(/Unknown provider/);
    await expect(sttFor(undefined, cfg({}, null))).rejects.toThrow(/xAI voice/);
    expect((await sttFor(undefined, cfg({}, "k"))).key).toBe("xai");
    process.env.PIB_STUDIO_FAKE_PROVIDER = "1";
    try {
      expect((await sttFor(undefined, cfg({}, null))).key).toBe("fake");
    } finally {
      delete process.env.PIB_STUDIO_FAKE_PROVIDER;
    }
  });

  it("looks kind: unknown pack refused, default resolves, options list it", async () => {
    expect(resolveLookPack().key).toBe("pib-basic");
    expect(resolveLookPack("pib-basic", "nope").key).toBe("pib-basic");
    expect(resolveLookPack(undefined, "pib-basic").ids).toHaveLength(12);
    expect(() => resolveLookPack("nope")).toThrow(/Unknown look pack/);
    expect(() => resolveLookPack(undefined, "nope")).toThrow(/Unknown look pack/);
    const opts = await providerOptions({ providerDefault: async (c: string) => (c === "looks" ? "pib-basic" : undefined) } as never);
    expect(opts.looks).toEqual(LOOK_PACKS.map((p) => ({ key: p.key, label: p.label, ids: p.ids, isDefault: p.key === "pib-basic" })));
    const broken = await providerOptions({ providerDefault: async (c: string) => (c === "looks" ? "nope" : undefined) } as never);
    expect(broken.looks.filter((p) => p.isDefault).map((p) => p.key)).toEqual(["pib-basic"]);
  });
});

describe("music capability (PAR-10255, PAR-16130)", () => {
  const hasOnly = (...paths: string[]) => ({ hasSecret: async (p: string) => paths.includes(p) });
  it("lists music in status and options: Gemini first, Stability when only its key is set", async () => {
    const status = await providerStatus(cfg({}, "secret-key"));
    expect(status.find((p) => p.capability === "music")).toMatchObject({ capability: "music", provider: "gemini", label: "Google Gemini", configured: true });
    expect(JSON.stringify(status)).not.toContain("secret-key");
    const options = await providerOptions({ providerDefault: async () => undefined });
    expect(options.music.map((o) => o.key)).toEqual(["gemini", "stability"]);
    expect(options.music[0]).toMatchObject({ isDefault: true, price: expect.stringContaining("USD 0.04") });
    expect(options.music[1]).toMatchObject({ price: "USD 0.08 (1.28 credits) per track, up to 180 s", qualityNote: "Stable Audio 2.5, instrumental music and sound beds" });
    const stabilityOnly = await providerOptions({ providerDefault: async () => undefined, ...hasOnly("stability.apiKey") });
    expect(stabilityOnly.music.find((o) => o.isDefault)?.key).toBe("stability");
  });
  it("resolveProvider takes gemini and stability, first is gemini", () => {
    expect(resolveProvider("music").key).toBe("gemini");
    expect(resolveProvider("music", "stability").key).toBe("stability");
    try {
      resolveProvider("music", "nope");
      expect.unreachable();
    } catch (e) {
      expect((e as { code?: string }).code).toBe("bad_request");
    }
  });
  it("musicFor: missing key fails naming the default; the fake switch needs none; an override picks the provider", async () => {
    const notSet = (what: string) => async () => { throw Object.assign(new Error(`Music needs a ${what} key`), { code: "not_configured" }); };
    const config = { ...hasOnly(), stabilityKey: notSet("Stability AI"), geminiKey: notSet("Gemini") } as never;
    const prev = process.env.PIB_STUDIO_FAKE_PROVIDER;
    delete process.env.PIB_STUDIO_FAKE_PROVIDER;
    await expect(musicFor(config)).rejects.toThrow(/Gemini key/);
    await expect(musicFor(config, "stability")).rejects.toThrow(/Stability AI key/);
    await expect(musicFor(config, "nope")).rejects.toThrow(/Unknown provider/);
    const stabilityOnly = { ...hasOnly("stability.apiKey"), stabilityKey: async () => "k", geminiKey: notSet("Gemini") } as never;
    expect((await musicFor(stabilityOnly)).key).toBe("stability");
    const geminiSet = { ...hasOnly("gemini.apiKey", "stability.apiKey"), geminiKey: async () => "k", stabilityKey: async () => "k" } as never;
    const g = await musicFor(geminiSet);
    expect(g.key).toBe("gemini");
    expect(g.plan?.(30)).toEqual({ model: "lyria-3-clip-preview", usd: 0.04 });
    expect(g.plan?.(31)).toEqual({ model: "lyria-3.5", usd: 0.08 });
    process.env.PIB_STUDIO_FAKE_PROVIDER = "1";
    expect((await musicFor(config)).key).toBe("gemini");
    expect((await musicFor(config, "stability")).key).toBe("fake");
    if (prev === undefined) delete process.env.PIB_STUDIO_FAKE_PROVIDER;
    else process.env.PIB_STUDIO_FAKE_PROVIDER = prev;
  });
});

describe("reframe capability (PAR-10270)", () => {
  it("override wins, then company default, then first; unknown key refused", () => {
    expect(resolveProvider("reframe").key).toBe("local-face");
    expect(resolveProvider("reframe", undefined, "centre").key).toBe("centre");
    expect(resolveProvider("reframe", "local-face", "centre").key).toBe("local-face");
    expect(() => resolveProvider("reframe", "nope")).toThrow(/Unknown provider/);
    expect(() => resolveProvider("reframe", undefined, "nope")).toThrow(/Unknown provider/);
  });
  it("options list both with price and quality note; the company default is marked", async () => {
    const opts = await providerOptions({ providerDefault: async (c: string) => (c === "reframe" ? "centre" : undefined) } as never);
    expect(opts.reframe.map((o) => [o.key, o.isDefault, o.price])).toEqual([
      ["local-face", false, "free, runs on our server"],
      ["centre", true, "free, runs on our server"],
    ]);
    expect(opts.reframe.every((o) => o.label && o.qualityNote)).toBe(true);
  });
  it("local-face is configured only with the pinned yunet.onnx", () => {
    const dir = mkdtempSync(join(tmpdir(), "yunet-"));
    try {
      expect(yunetReady(dir)).toBe(false);
      writeFileSync(join(dir, "yunet.onnx"), "not the model");
      expect(yunetReady(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("PIB_STUDIO_FAKE_PROVIDER=1 returns the fixed track; centre has no boxes", async () => {
    const config = { providerDefault: async () => undefined } as never;
    const input = { from: 0, to: 2, width: 1920, height: 1080 };
    process.env.PIB_STUDIO_FAKE_PROVIDER = "1";
    try {
      const engine = await reframeFor(undefined, config);
      expect(engine.key).toBe("fake");
      const t = await engine.track(input);
      expect(t).toEqual(fakeReframeTrack(input));
      expect(t.samples).toHaveLength(10);
      expect(t.samples[0]).toEqual({ t: 0, boxes: [{ x: 768, y: 324, w: 384, h: 216, score: 0.99 }] });
      await expect(reframeFor("nope", config)).rejects.toThrow(/Unknown provider/);
    } finally {
      delete process.env.PIB_STUDIO_FAKE_PROVIDER;
    }
    expect((await (await reframeFor("centre", config)).track(input)).samples).toEqual([]);
  });
});

describe("matting capability (PAR-10126 T17)", () => {
  it("has local-fast (the default) and local-fine (PAR-15819), both free; unknown key refused", async () => {
    expect(PROVIDERS.matting.map((p) => p.key)).toEqual(["local-fast", "local-fine"]);
    expect(resolveProvider("matting").key).toBe("local-fast");
    expect(resolveProvider("matting", undefined, "local-fine").key).toBe("local-fine");
    expect(resolveProvider("matting", "local-fast", "local-fine").key).toBe("local-fast");
    expect(() => resolveProvider("matting", "chroma")).toThrow(/Unknown provider/);
    const opts = await providerOptions({ providerDefault: async () => undefined } as never);
    expect(opts.matting).toEqual([
      expect.objectContaining({ key: "local-fast", price: "free, runs on our server", qualityNote: expect.stringContaining("plain background"), isDefault: true }),
      expect.objectContaining({ key: "local-fine", price: "free, runs on our server", qualityNote: expect.stringContaining("busy background"), isDefault: false, configured: expect.any(Boolean) }),
    ]);
  });
  it("the providers.matting setting is an enum of the registry keys", () => {
    const providers = (instanceConfigSchema().properties as Record<string, { properties: Record<string, { enum?: string[]; default?: string }> }>).providers;
    expect(providers.properties.matting).toMatchObject({ enum: PROVIDERS.matting.map((p) => p.key), default: "local-fast" });
  });
  it("local-fast is configured only with the pinned selfie-segmentation.onnx", () => {
    const dir = mkdtempSync(join(tmpdir(), "matte-model-"));
    try {
      expect(matteModelReady(dir)).toBe(false);
      writeFileSync(join(dir, "selfie-segmentation.onnx"), "not the model");
      expect(matteModelReady(dir)).toBe(false);
      copyFileSync(fileURLToPath(new URL("../ml-models/selfie-segmentation.onnx", import.meta.url)), join(dir, "selfie-segmentation.onnx"));
      expect(matteModelReady(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("local-fine is configured only with the pinned MODNet, never from a folder inside studio-files", () => {
    const root = mkdtempSync(join(tmpdir(), "fine-model-"));
    const saved = { files: process.env.PIB_STUDIO_WORKDIR };
    try {
      process.env.PIB_STUDIO_WORKDIR = join(root, "studio-files");
      const dir = join(root, "studio-models");
      expect(fineModelReady(dir)).toBe(false);
      mkdirSync(dir);
      writeFileSync(join(dir, "modnet.onnx"), "not the model");
      expect(fineModelReady(dir)).toBe(false);
      // A file inside the swept folder is never ready, whatever it holds.
      mkdirSync(join(root, "studio-files", "models"), { recursive: true });
      expect(fineModelReady(join(root, "studio-files", "models"))).toBe(false);
    } finally {
      if (saved.files === undefined) delete process.env.PIB_STUDIO_WORKDIR;
      else process.env.PIB_STUDIO_WORKDIR = saved.files;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

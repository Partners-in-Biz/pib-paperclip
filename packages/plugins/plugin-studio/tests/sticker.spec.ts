/**
 * Stickers (PAR-21344 part 2): the board card's Sticker preset prices before it runs and counts toward the daily limit,
 * the photo path makes no provider call and no ledger write, the cut-out is a PNG with alpha, a viewer can't make one.
 * The real runner on a real picture is in ml-matte-still.spec.ts (skipped in CI).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { requestBody } from "../src/generation.js";
import { BOARD_MODELS } from "../src/ui/board-generate.js";
import { matteSticker, MAX_STICKER_INPUT_BYTES, pngHasAlpha, stickerFromAsset, stickerId, STICKER_PROMPT_SUFFIX, STICKER_TAG } from "../src/sticker.js";
import type { RunHandle, RunResult } from "../src/video-edit/ffmpeg.js";
import { writeFileSync } from "node:fs";

const CO = "b2600000-0000-4000-8000-000000000001";
const MEMBER = "b2600000-0000-4000-8000-000000000011";
const VIEWER = "b2600000-0000-4000-8000-000000000012";
const MODEL = BOARD_MODELS.find((m) => m.kind === "image" && m.minRefs === 0)!.id;
const VIDEO_MODEL = BOARD_MODELS.find((m) => m.kind === "video" && m.minRefs === 0)!.id;

/** An 8x8 RGBA and an 8x8 RGB PNG header + padding: only the first 26 bytes are read by the alpha check. */
function png(colorType: number, size = 64): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(size);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 8, 0, 0, 0, 8, 8, colorType]);
  return b;
}
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);

beforeAll(() => {
  process.env.PIB_STUDIO_FAKE_PROVIDER = "1";
});
afterAll(() => {
  delete process.env.PIB_STUDIO_FAKE_PROVIDER;
});
afterEach(() => vi.unstubAllGlobals());

async function studio(opts: { usedToday?: number } = {}) {
  const at = new Date().toISOString();
  const member = (userId: string, role: string) => ({ id: `m-${userId}`, companyId: CO, principalType: "user" as const, principalId: userId, status: "active" as const, membershipRole: role, grants: [], createdAt: at, updatedAt: at });
  const harness = createTestHarness({ manifest, config: { r2: { accountId: "acct", bucket: "pib-private", accessKeyId: "AK", secretAccessKey: { type: "secret_ref", secretId: "sec-1" } }, boards: { generate: true } } });
  harness.seed({ accessMembers: [member(MEMBER, "member"), member(VIEWER, "viewer")] });
  const db = harness.ctx.db as { namespace: string; query: (sql: string, params?: unknown[]) => Promise<unknown[]>; execute: (sql: string, params?: unknown[]) => Promise<{ rowCount: number }> };
  db.namespace = "plugin_studio_test";
  const writes: Array<{ sql: string; params: unknown[] }> = [];
  db.query = async (sql) => {
    if (/SELECT COUNT\(\*\) AS n FROM \S+\.generations/.test(sql)) return [{ n: opts.usedToday ?? 0 }];
    if (/credit_limits/.test(sql)) return [{ scope_key: "company", monthly_credits: 100, updated_by: MEMBER, updated_at: at }];
    return [];
  };
  db.execute = async (sql, params = []) => {
    writes.push({ sql, params });
    return { rowCount: 1 };
  };
  await plugin.definition.setup(harness.ctx);
  const as = (userId: string) => ({ companyId: CO, actor: { type: "user" as const, userId, onBehalfOfUserId: userId, onBehalfOfRestricted: false } });
  return { harness, writes, as };
}

const card = { model: MODEL, prompt: "a fox", boardScope: { projectId: null }, inputKeys: [], sticker: true };
const refused = (code: string) => expect.objectContaining({ ok: false, refused: true, code });

describe("the board card's Sticker preset", () => {
  it("adds the die-cut wording to an image prompt, and refuses a video model or an image task", () => {
    expect(requestBody({ model: MODEL, prompt: "a fox", sticker: true }).prompt).toBe(`a fox, ${STICKER_PROMPT_SUFFIX}`);
    expect(requestBody({ model: MODEL, prompt: "a fox" }).prompt).toBe("a fox");
    expect(() => requestBody({ model: VIDEO_MODEL, prompt: "a fox", sticker: true })).toThrow(expect.objectContaining({ code: "bad_request" }));
  });

  it("shows the estimate, the payer and the daily limit before anything is written", async () => {
    const { harness, writes, as } = await studio({ usedToday: 3 });
    expect(await harness.performAction("estimate", card, as(MEMBER))).toMatchObject({ creditsTotal: expect.any(Number), dailyLimit: 20, usedToday: 3, client: null, clientName: null });
    expect(writes).toEqual([]);
  });

  it("refuses the 21st sticker of the day before any provider call or write", async () => {
    const { harness, writes, as } = await studio({ usedToday: 20 });
    expect(await harness.performAction("generate", card, as(MEMBER))).toEqual(refused("board_daily_limit"));
    expect(writes).toEqual([]);
  });

  it("with no cut-out model, estimate and generate refuse before any write", async () => {
    const { harness, writes, as } = await studio();
    delete process.env.PIB_STUDIO_FAKE_PROVIDER;
    process.env.PIB_STUDIO_MODELS_DIR = "/nonexistent-models";
    try {
      expect(await harness.performAction("estimate", card, as(MEMBER))).toEqual(refused("not_configured"));
      expect(await harness.performAction("generate", card, as(MEMBER))).toEqual(refused("not_configured"));
      expect(writes).toEqual([]);
    } finally {
      delete process.env.PIB_STUDIO_MODELS_DIR;
      process.env.PIB_STUDIO_FAKE_PROVIDER = "1";
    }
  });

  it("a viewer can't price or make a sticker", async () => {
    const { harness, writes, as } = await studio();
    expect(await harness.performAction("generate", card, as(VIEWER))).toEqual(refused("forbidden"));
    expect(await harness.performAction("make-sticker", { assetId: "a1" }, as(VIEWER))).toEqual(refused("forbidden"));
    expect(writes).toEqual([]);
  });
});

function fakeRunner(result: Partial<RunResult> = {}, writeOut: Uint8Array | null = png(6)) {
  const calls: string[][] = [];
  const start = vi.fn(async (args: string[]) => {
    calls.push(args);
    if (writeOut) writeFileSync(args[args.indexOf("--out") + 1]!, writeOut);
    const done: RunResult = { outcome: "ok", exitCode: 0, signal: null, stderrTail: "", stdout: "{}", durationMs: 1, ...result };
    return { pgid: 1, cancel: () => undefined, done: Promise.resolve(done) } as unknown as RunHandle;
  });
  return { start, calls };
}

describe("matteSticker", () => {
  it("runs matte-still on the picture and returns a PNG with alpha", async () => {
    const r = fakeRunner();
    const out = await matteSticker(JPEG, "g1", { startRunner: r.start, modelPath: () => "/m/u2netp.onnx" });
    expect(pngHasAlpha(out)).toBe(true);
    expect(r.calls[0]!.slice(0, 3)).toEqual(["matte-still", "--model", "/m/u2netp.onnx"]);
    expect(r.calls[0]![r.calls[0]!.indexOf("--in") + 1]).toMatch(/input\.jpg$/);
  });

  it("refuses over 10 MB, a non-picture, a failed run and a result without alpha", async () => {
    const r = fakeRunner();
    const deps = { startRunner: r.start, modelPath: () => "/m/u2netp.onnx" };
    await expect(matteSticker(new Uint8Array(MAX_STICKER_INPUT_BYTES + 1), "g1", deps)).rejects.toMatchObject({ code: "too_large" });
    await expect(matteSticker(new Uint8Array([1, 2, 3, 4]), "g1", deps)).rejects.toMatchObject({ code: "unsupported_type" });
    expect(r.start).not.toHaveBeenCalled();
    const timeout = fakeRunner({ outcome: "timeout", exitCode: null }, null);
    await expect(matteSticker(JPEG, "g1", { ...deps, startRunner: timeout.start })).rejects.toMatchObject({ code: "timeout", message: expect.stringMatching(/cut-out took too long/) });
    const flat = fakeRunner({}, png(2));
    await expect(matteSticker(JPEG, "g1", { ...deps, startRunner: flat.start })).rejects.toMatchObject({ code: "runner_failed" });
  });
});

describe("the photo path", () => {
  it("cuts out an uploaded picture and saves it tagged sticker: no provider call, no ledger write", async () => {
    const row = { id: "asset-1", company_id: CO, client_kind: null, client_ref: null, client_name: null, project_id: null, name: "Dog", kind: "image", alt_text: null, status: "draft", source: "attachment", generation_id: null, tags: [], current_version: 1, created_at: new Date().toISOString(), r2_key: `studio/${CO}/own/asset-1/v1.jpg`, mime: "image/jpeg", bytes: JPEG.length };
    const sql: string[] = [];
    const ctx = {
      db: { namespace: "plugin_studio_test", query: async (q: string) => (sql.push(q), [row]), execute: async (q: string) => (sql.push(q), { rowCount: 1 }) },
      config: { get: async () => ({ r2: { accountId: "acct", bucket: "pib-private", accessKeyId: "AK", secretAccessKey: "s" } }) },
      secrets: { resolve: async () => "resolved" },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    } as unknown as PluginContext;
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (fetched.push(String(url)), new Response(JPEG))));
    const stored: Array<Record<string, unknown>> = [];
    const r = fakeRunner();
    const out = await stickerFromAsset(ctx, CO, { assetId: "asset-1" }, { userId: MEMBER, restriction: { restricted: false } as never }, {
      startRunner: r.start,
      modelPath: () => "/m/u2netp.onnx",
      store: async (_c, input) => (stored.push(input as unknown as Record<string, unknown>), input.id!),
    });
    expect(out.asset).toBeDefined();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: stickerId("asset-1", 1), mime: "image/png", tags: [STICKER_TAG], name: "Dog (sticker)", sourceRef: "sticker:asset-1:v1" });
    expect(pngHasAlpha(stored[0]!.bytes as Uint8Array)).toBe(true);
    // Only the source picture was read from storage; no provider host, no ledger or generation row.
    expect(fetched).toHaveLength(1);
    expect(fetched[0]).toContain("pib-private");
    expect(sql.filter((q) => /generations|ledger|reserve|credit/i.test(q) && !/^SELECT a\./.test(q))).toEqual([]);
  });
});

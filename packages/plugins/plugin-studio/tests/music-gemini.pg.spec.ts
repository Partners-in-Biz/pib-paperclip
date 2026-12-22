/** Music on Gemini Lyria (PAR-16130) against real Postgres: provider key, cap, refund rules, parallel reserve, RPC budget. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { recordStoredAsset, type StoreInput } from "../src/assets.js";
import { geminiCapCredits, GEMINI_MONTHLY_USD_CAP } from "../src/gemini/price.js";
import { COMPANY_SCOPE, currentPeriod, setCap } from "../src/ledger.js";
import { FAKE_MUSIC_MP3 } from "../src/music/fake-mp3.js";
import { geminiMusicPlan } from "../src/music/gemini-music.js";
import type { MusicGenerator, MusicResult } from "../src/music/stable-audio.js";
import { createEditAction } from "../src/video-edit/actions.js";
import { GEMINI_WAIT_MS, musicAction, type MusicDeps } from "../src/video-edit/music.js";
import type { ProbeResult } from "../src/video-edit/probe.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const USER = { userId: "owner-1" };
const PROMPT = "warm lo-fi beat with soft piano, secret-launch-code";
const PERIOD = currentPeriod();

const available = await embeddedAvailable();
let pg: Pg;
beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});

const T = (name: string) => `${pg.db.namespace}.${name}`;
const logs: Array<[string, string]> = [];
const makeCtx = (): PluginContext =>
  ({
    db: pg.db,
    logger: { info: (...a: unknown[]) => logs.push(["info", JSON.stringify(a)]), warn: (...a: unknown[]) => logs.push(["warn", JSON.stringify(a)]), error: (...a: unknown[]) => logs.push(["error", JSON.stringify(a)]), debug: () => undefined },
    config: { get: async () => ({}) },
    state: { get: async () => null, set: async () => undefined, delete: async () => undefined },
    projects: { get: async () => null },
  }) as unknown as PluginContext;

const sound = (durationSec: number): ProbeResult => ({ durationSec, width: null, height: null, fps: null, videoCodec: null, audioCodec: "mp3", hasVideo: false, hasAudio: true, formatName: "mp3", sizeBytes: 18 }) as unknown as ProbeResult;
const refused = (charged: "no" | "maybe", httpStatus: number | null, code = "provider_error"): MusicResult => ({ ok: false, charged, httpStatus, code, message: `Gemini failed (${httpStatus}).`, ms: 7 });
const ok = (): MusicResult => ({ ok: true, audio: new Uint8Array(FAKE_MUSIC_MP3), mime: "audio/mpeg", ms: 4200 });
const gen = (result: MusicResult | (() => Promise<MusicResult>)): MusicGenerator & { calls: number } => {
  const g = { key: "gemini", model: "lyria-3-clip-preview", plan: geminiMusicPlan, calls: 0, generate: async () => (g.calls++, typeof result === "function" ? result() : result) };
  return g;
};

describe.skipIf(!available)("Music on Gemini against real Postgres", () => {
  let ctx: PluginContext;
  let deps: (music?: MusicGenerator, over?: Partial<MusicDeps>) => MusicDeps;
  beforeEach(async () => {
    await pg.reset();
    logs.length = 0;
    ctx = makeCtx();
    for (const co of [CO, OTHER]) await setCap(ctx, co, COMPANY_SCOPE, 1000, "owner-1");
    const store = async (input: StoreInput) => {
      const id = input.id!;
      await recordStoredAsset(ctx, { ...input, id, key: `studio/${input.companyId}/own/${id}/v1.mp3`, size: input.bytes.length, sha256: "x" });
      return id;
    };
    deps = (music = gen(ok()), over = {}) => ({ music, store, probe: async () => sound(20), ...over });
  });

  const rows = async (sql: string, params: unknown[] = []) => (await pg.db.query(sql, params)) as Record<string, unknown>[];
  const ledger = () => rows(`SELECT kind, credits::float AS credits FROM ${T("credit_ledger")} ORDER BY kind`);
  const gens = () => rows(`SELECT status, provider, model, error_code, asset_id, params FROM ${T("generations")}`);
  const newEdit = async (companyId = CO) => createEditAction(ctx, companyId, { title: "Spring ad" }, USER);
  const p = (edit: { id: string; revision: number }, extra: Record<string, unknown> = {}) => ({ editId: edit.id, baseRevision: edit.revision, prompt: PROMPT, duration: 20, at: 2, ...extra });
  const useCap = async (credits: number) => {
    const id = `00000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, "0")}`;
    await pg.db.execute(`INSERT INTO ${T("generations")} (id, group_id, company_id, provider, model, prompt, period, estimated_credits) VALUES ($1, $1, $2, 'gemini', 'm', 'p', $3, 1)`, [id, CO, PERIOD]);
    await pg.db.execute(`INSERT INTO ${T("credit_ledger")} (generation_id, kind, company_id, period, credits) VALUES ($1, 'reserve', $2, $3, $4)`, [id, CO, PERIOD, credits]);
  };

  it("20 s: a Lyria clip row with provider gemini, 0.64 credits (USD 0.04), licence and SynthID in params, no prompt in logs", async () => {
    const edit = await newEdit();
    const out = (await musicAction(ctx, CO, p(edit), USER, deps())) as Record<string, any>;
    expect(out).toMatchObject({ status: "succeeded", creditsCharged: 0.64, usdCharged: 0.04, start: 2 });
    expect(await ledger()).toEqual([{ kind: "reserve", credits: 0.64 }]);
    expect((await gens())[0]).toMatchObject({ status: "succeeded", provider: "gemini", model: "lyria-3-clip-preview", asset_id: out.assetId });
    expect((await gens())[0]!.params).toEqual({ editId: edit.id, duration: 20, at: 2, licence: "gemini-api-terms", synthid: true });
    expect(logs.map((l) => l[1]).join("\n")).not.toContain("secret-launch-code");
  });

  it("90 s: lyria-3.5 at USD 0.08 (1.28 credits)", async () => {
    const edit = await newEdit();
    const out = (await musicAction(ctx, CO, p(edit, { duration: 90 }), USER, deps(undefined, { probe: async () => sound(90) }))) as Record<string, any>;
    expect(out).toMatchObject({ status: "succeeded", creditsCharged: 1.28, usdCharged: 0.08 });
    expect((await gens())[0]).toMatchObject({ provider: "gemini", model: "lyria-3.5" });
  });

  it("cap reached: provider_cap_reached with no row, reserve or call", async () => {
    const edit = await newEdit();
    await useCap(geminiCapCredits() - 0.63);
    const g = gen(ok());
    await expect(musicAction(ctx, CO, p(edit), USER, deps(g))).rejects.toMatchObject({ code: "provider_cap_reached", message: expect.stringContaining(`USD ${GEMINI_MONTHLY_USD_CAP}`) });
    expect(g.calls).toBe(0);
    expect(await gens()).toHaveLength(1); // only the seeded usage row
    expect(await ledger()).toHaveLength(1);
  });

  it("a Stability row does not count against the Gemini cap", async () => {
    const edit = await newEdit();
    const id = "00000000-0000-4000-8000-000000000001";
    await pg.db.execute(`INSERT INTO ${T("generations")} (id, group_id, company_id, provider, model, prompt, period, estimated_credits) VALUES ($1, $1, $2, 'stability', 'm', 'p', $3, 1)`, [id, CO, PERIOD]);
    await pg.db.execute(`INSERT INTO ${T("credit_ledger")} (generation_id, kind, company_id, period, credits) VALUES ($1, 'reserve', $2, $3, 399)`, [id, CO, PERIOD]);
    await useCap(geminiCapCredits() - 0.64);
    await expect(musicAction(ctx, CO, p(edit), USER, deps())).resolves.toMatchObject({ status: "succeeded" });
  });

  it('charged "no": failed, exactly one refund, net 0', async () => {
    const edit = await newEdit();
    const err = await musicAction(ctx, CO, p(edit), USER, deps(gen(refused("no", 429)))).catch((e) => e);
    expect(err).toMatchObject({ code: "provider_error", message: expect.stringContaining("Nothing was charged.") });
    expect(await ledger()).toEqual([{ kind: "refund", credits: -0.64 }, { kind: "reserve", credits: 0.64 }]);
  });

  it('charged "maybe": failed, reserve kept, still counted by the cap', async () => {
    const edit = await newEdit();
    const err = await musicAction(ctx, CO, p(edit), USER, deps(gen(refused("maybe", null, "provider_timeout")))).catch((e) => e);
    expect(err.message).toContain("may have been charged");
    expect(await ledger()).toEqual([{ kind: "reserve", credits: 0.64 }]);
    await useCap(geminiCapCredits() - 1.0); // with the kept 0.64, only 0.36 is left
    await expect(musicAction(ctx, CO, p(edit), USER, deps())).rejects.toMatchObject({ code: "provider_cap_reached" });
  });

  it("two parallel calls with room for one reserve exactly once, in one company and across two", async () => {
    await useCap(geminiCapCredits() - 0.64);
    const a = await newEdit();
    const b = await newEdit();
    const same = await Promise.allSettled([musicAction(ctx, CO, p(a), USER, deps()), musicAction(ctx, CO, p(b), USER, deps())]);
    expect(same.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(same.filter((r) => r.status === "rejected")[0]).toMatchObject({ reason: { code: "provider_cap_reached" } });
    expect(await rows(`SELECT 1 FROM ${T("credit_ledger")} WHERE kind = 'reserve' AND credits = 0.64`)).toHaveLength(1);

    await pg.reset();
    for (const co of [CO, OTHER]) await setCap(ctx, co, COMPANY_SCOPE, 1000, "owner-1");
    await useCap(geminiCapCredits() - 0.64);
    const c = await newEdit(CO);
    const d = await newEdit(OTHER);
    const two = await Promise.allSettled([musicAction(ctx, CO, p(c), USER, deps()), musicAction(ctx, OTHER, p(d), USER, deps())]);
    expect(two.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await rows(`SELECT 1 FROM ${T("credit_ledger")} WHERE kind = 'reserve' AND credits = 0.64`)).toHaveLength(1);
  });

  it("the sweeper failed the row first: the late success logs studio.music.orphan_asset", async () => {
    const edit = await newEdit();
    const slow = gen(async () => {
      await pg.db.execute(`UPDATE ${T("generations")} SET status = 'failed', error_code = 'lost_submission'`);
      return ok();
    });
    await musicAction(ctx, CO, p(edit), USER, deps(slow)).catch(() => undefined);
    const warn = logs.find(([level, line]) => level === "warn" && line.includes("studio.music.orphan_asset"));
    expect(warn?.[1]).toContain("generationId");
  });

  describe("RPC budget (30 s host limit)", () => {
    /** A clock the test moves; sleepers wake when it passes their time. */
    const clock = (start = 1_000) => {
      let t = start;
      const sleepers: Array<{ at: number; wake: () => void }> = [];
      return {
        now: () => t,
        sleep: (ms: number) => new Promise<void>((resolve) => sleepers.push({ at: t + ms, wake: resolve })),
        advance(ms: number) {
          t += ms;
          for (const s of sleepers.filter((x) => x.at <= t)) s.wake();
        },
      };
    };

    it("a job still running waits 12 s, then answers synthesizing; the asset arrives later and nothing is placed", async () => {
      const edit = await newEdit();
      let release!: (r: MusicResult) => void;
      const slow = gen(() => new Promise<MusicResult>((r) => (release = r)));
      let slept = -1;
      const out = (await musicAction(ctx, CO, p(edit), USER, deps(slow, { now: () => 1_000, sleep: async (ms) => void (slept = ms) }))) as Record<string, any>;
      expect(GEMINI_WAIT_MS).toBe(12_000);
      expect(slept).toBe(12_000);
      expect(out).toMatchObject({ status: "synthesizing" });
      release(ok());
      await expect.poll(async () => (await gens())[0]!.status).toBe("succeeded");
      expect(await ledger()).toEqual([{ kind: "reserve", credits: 0.64 }]);
    });

    it("late finish: the job ends at 11.99 s, the probe takes 20 s: music_not_placed before 30 s, asset and charge kept", async () => {
      const edit = await newEdit();
      const c = clock();
      const probeSeen: Array<number | undefined> = [];
      const g = gen(async () => (c.advance(11_990), ok()));
      const probe = async (_key: string, timeoutSec?: number) => {
        probeSeen.push(timeoutSec);
        c.advance(20_000);
        return new Promise<ProbeResult>(() => undefined); // still running at the deadline
      };
      const err = await musicAction(ctx, CO, p(edit), USER, deps(g, { now: c.now, sleep: c.sleep, probe })).catch((e) => e);
      expect(err).toMatchObject({ code: "music_not_placed", message: expect.stringContaining("Add asset") });
      expect(c.now() - 1_000).toBeLessThan(40_000);
      expect(probeSeen).toEqual([15]); // 27 s deadline minus 11.99 s, floored
      expect((await gens())[0]).toMatchObject({ status: "succeeded", provider: "gemini" });
      expect(await ledger()).toEqual([{ kind: "reserve", credits: 0.64 }]);
      expect(await rows(`SELECT 1 FROM ${T("assets")}`)).toHaveLength(1);
      const [e] = await rows(`SELECT revision FROM ${T("video_edits")} WHERE id = $1`, [edit.id]);
      expect(Number(e!.revision)).toBe(edit.revision);
    });
  });
});

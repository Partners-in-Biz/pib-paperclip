/**
 * PAR-16199 plan rev 4, "T1 acceptance" (spend), for `gemini-spend.ts`.
 */
import { describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  GEMINI_HYDROGEN_RATES,
  geminiReserveMicroUsd,
  geminiUsageMicroUsd,
  releaseGeminiSpend,
  reserveGeminiSpend,
  settleGeminiSpend,
  type GeminiReservation,
} from "../src/gemini-spend.js";

type Key = { scopeKind: string; scopeId?: string; namespace?: string; stateKey: string };
const keyOf = (k: Key) => `${k.scopeKind}|${k.scopeId ?? ""}|${k.namespace}|${k.stateKey}`;

function fakeState(opts: { throwOnGet?: (k: Key) => boolean; throwOnSet?: (k: Key) => boolean } = {}) {
  const map = new Map<string, unknown>();
  const gets: string[] = [];
  const ctx = {
    state: {
      get: async (k: Key) => {
        gets.push(keyOf(k));
        if (opts.throwOnGet?.(k)) throw new Error("state down");
        return map.get(keyOf(k)) ?? null;
      },
      set: async (k: Key, v: unknown) => {
        if (opts.throwOnSet?.(k)) throw new Error("state down");
        map.set(keyOf(k), v);
      },
      delete: async () => undefined,
    },
  } as unknown as Pick<PluginContext, "state">;
  return { ctx, map, gets };
}

const NS = "gemini-files-spend";
const NOW = new Date("2026-12-08T23:59:59Z");
const M = `instance||${NS}|month:2026-12`;
const D = `instance||${NS}|day:2026-12-08`;
const C = (co: string) => `company|${co}|${NS}|day:2026-12-08`;
// Telephony caps (plan row 1): USD 3 / month, USD 0.50 / day; company share 60% = USD 0.30.
const caps = { monthCapMicroUsd: 3_000_000, dayCapMicroUsd: 500_000 };

describe("pricing", () => {
  it("reserves the plan's worst case for a 30-min call (USD 0.276) and prices usage with thinking at the output rate", () => {
    expect(geminiReserveMicroUsd(GEMINI_HYDROGEN_RATES, 5_000 + 30 * 1_800, 4_000 + 30 * 700)).toBe(276_000);
    expect(geminiUsageMicroUsd(GEMINI_HYDROGEN_RATES, { inputTokens: 58_155, outputTokens: 13_286, thoughtTokens: 8_235 })).toBe(248_640);
    expect(geminiUsageMicroUsd(GEMINI_HYDROGEN_RATES, null)).toBeNull();
  });
});

describe("reserveGeminiSpend", () => {
  it("writes month, day and company under UTC keys", async () => {
    const { ctx, map } = fakeState();
    const out = await reserveGeminiSpend(ctx, { companyId: "co-1", amount: 100_000, caps, now: NOW });
    expect(out).toEqual({ ok: true, reservation: { amount: 100_000, companyId: "co-1", day: "day:2026-12-08", month: "month:2026-12" } });
    expect(Object.fromEntries(map)).toEqual({ [M]: 100_000, [D]: 100_000, [C("co-1")]: 100_000 });
    // A local time zone never moves the key: the same instant reads as the same UTC day.
    expect(new Date("2026-12-09T01:59:59+02:00").toISOString().slice(0, 10)).toBe("2026-12-08");
  });

  it("checks month, then day, then the company share", async () => {
    const { ctx, map } = fakeState();
    map.set(M, 2_950_000);
    map.set(D, 450_000);
    map.set(C("co-1"), 290_000);
    expect(await reserveGeminiSpend(ctx, { companyId: "co-1", amount: 60_000, caps, now: NOW })).toEqual({ ok: false, reason: "budget_month" });
    map.set(M, 0);
    expect(await reserveGeminiSpend(ctx, { companyId: "co-1", amount: 60_000, caps, now: NOW })).toEqual({ ok: false, reason: "budget_day" });
    map.set(D, 0);
    expect(await reserveGeminiSpend(ctx, { companyId: "co-1", amount: 60_000, caps, now: NOW })).toEqual({ ok: false, reason: "budget_company" });
    // Another company still has its own share.
    expect(await reserveGeminiSpend(ctx, { companyId: "co-2", amount: 60_000, caps, now: NOW })).toMatchObject({ ok: true });
  });

  it("one worst-case 30-min call fits the 60% share; a 5-min call more for the same company does not", async () => {
    const { ctx } = fakeState();
    expect(await reserveGeminiSpend(ctx, { companyId: "co-1", amount: 276_000, caps, now: NOW })).toMatchObject({ ok: true });
    // 276k + 77.25k fits the day (500k) but not the company share (300k).
    expect(await reserveGeminiSpend(ctx, { companyId: "co-1", amount: 77_250, caps, now: NOW })).toEqual({ ok: false, reason: "budget_company" });
    expect(await reserveGeminiSpend(ctx, { companyId: "co-1", amount: 24_000, caps, now: NOW })).toMatchObject({ ok: true });
  });

  it("reserves per call: concurrent reserves never read the same total", async () => {
    const { ctx, map } = fakeState();
    const outs = await Promise.all(Array.from({ length: 6 }, (_, i) => reserveGeminiSpend(ctx, { companyId: `co-${i}`, amount: 100_000, caps, now: NOW })));
    expect(outs.filter((o) => o.ok)).toHaveLength(5);
    expect(map.get(D)).toBe(500_000);
  });

  it.each([M, D, C("co-1")])("fails closed when reading %s throws", async (bad) => {
    const { ctx, map } = fakeState({ throwOnGet: (k) => keyOf(k) === bad });
    expect(await reserveGeminiSpend(ctx, { companyId: "co-1", amount: 1, caps, now: NOW })).toEqual({ ok: false, reason: "state_error" });
    expect(map.size).toBe(0);
  });

  it("fails closed on an unreadable counter and on a write that throws (keeping the over-count)", async () => {
    const bad = fakeState();
    bad.map.set(D, "lots");
    expect(await reserveGeminiSpend(bad.ctx, { companyId: "co-1", amount: 1, caps, now: NOW })).toEqual({ ok: false, reason: "state_error" });
    const half = fakeState({ throwOnSet: (k) => k.stateKey.startsWith("day:") });
    expect(await reserveGeminiSpend(half.ctx, { companyId: "co-1", amount: 5, caps, now: NOW })).toEqual({ ok: false, reason: "state_error" });
    expect(half.map.get(M)).toBe(5);
  });

  it("refuses a bad amount, company or cap", async () => {
    const { ctx } = fakeState();
    for (const input of [
      { companyId: "co-1", amount: 0, caps },
      { companyId: "co-1", amount: 1.5, caps },
      { companyId: "", amount: 1, caps },
      { companyId: "co-1", amount: 1, caps: { ...caps, companyShare: 0 } },
      { companyId: "co-1", amount: 1, caps: { ...caps, dayCapMicroUsd: -1 } },
    ]) {
      expect(await reserveGeminiSpend(ctx, { ...input, now: NOW })).toEqual({ ok: false, reason: "bad_input" });
    }
  });
});

describe("settleGeminiSpend", () => {
  async function reserved(amount: number) {
    const s = fakeState();
    const out = await reserveGeminiSpend(s.ctx, { companyId: "co-1", amount, caps, now: NOW });
    if (!out.ok) throw new Error("reserve failed");
    return { ...s, r: out.reservation };
  }

  it("moves the reservation down to the reported cost", async () => {
    const { ctx, map, r } = await reserved(276_000);
    expect(await settleGeminiSpend(ctx, r, 248_640)).toEqual({ settled: true, amount: 248_640 });
    expect([map.get(M), map.get(D), map.get(C("co-1"))]).toEqual([248_640, 248_640, 248_640]);
  });

  it("is never refused above the reservation or a cap", async () => {
    const { ctx, map, r } = await reserved(276_000);
    expect(await settleGeminiSpend(ctx, r, 650_000)).toEqual({ settled: true, amount: 650_000 });
    expect([map.get(D), map.get(C("co-1"))]).toEqual([650_000, 650_000]);
  });

  it("keeps the reservation when usage is missing", async () => {
    const { ctx, map, r } = await reserved(276_000);
    expect(await settleGeminiSpend(ctx, r, null)).toEqual({ settled: false, amount: 276_000, reason: "no_usage" });
    expect(map.get(D)).toBe(276_000);
  });

  it("settles on the reservation's day after UTC midnight", async () => {
    const { ctx, map, r } = await reserved(100_000);
    const next = await reserveGeminiSpend(ctx, { companyId: "co-1", amount: 10_000, caps, now: new Date("2026-12-09T00:00:01Z") });
    expect(next.ok).toBe(true);
    await settleGeminiSpend(ctx, r, 40_000);
    expect(map.get(D)).toBe(40_000);
    expect(map.get(`instance||${NS}|day:2026-12-09`)).toBe(10_000);
  });

  it("never throws on a state error", async () => {
    const { r } = await reserved(1_000);
    const broken = fakeState({ throwOnGet: () => true });
    expect(await settleGeminiSpend(broken.ctx, r, 10)).toEqual({ settled: false, amount: 1_000, reason: "state_error" });
  });
});

describe("releaseGeminiSpend", () => {
  const r: GeminiReservation = { amount: 100_000, companyId: "co-1", day: "day:2026-12-08", month: "month:2026-12" };
  const seeded = () => {
    const s = fakeState();
    s.map.set(M, 150_000);
    s.map.set(D, 150_000);
    s.map.set(C("co-1"), 100_000);
    return s;
  };

  it("gives the reservation back on charged:no", async () => {
    const { ctx, map } = seeded();
    expect(await releaseGeminiSpend(ctx, r, { charged: "no" })).toBe(true);
    expect([map.get(M), map.get(D), map.get(C("co-1"))]).toEqual([50_000, 50_000, 0]);
  });

  it("keeps it on charged:maybe", async () => {
    const { ctx, map } = seeded();
    expect(await releaseGeminiSpend(ctx, r, { charged: "maybe" })).toBe(false);
    expect(map.get(D)).toBe(150_000);
  });

  it("never throws on a state error and never goes below zero", async () => {
    const broken = fakeState({ throwOnSet: () => true });
    expect(await releaseGeminiSpend(broken.ctx, r, { charged: "no" })).toBe(false);
    const empty = fakeState();
    expect(await releaseGeminiSpend(empty.ctx, r, { charged: "no" })).toBe(true);
    expect(empty.map.get(D)).toBe(0);
  });
});

/**
 * PAR-17829 plan rev 3, T2a: the Gemini Decisions cap inside `jevEvaluate`. Each test fails on the code before T2a.
 */
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  GEMINI_DECISION_RATES,
  GEMINI_DECISIONS_SPEND_NAMESPACE,
  decideBatch,
  decisionConfig,
  decisionMediaPart,
  decisionSpend,
  resetDecisionBudgetWarnings,
  estimateDecisionInputTokens,
  jevEvaluate,
  JevError,
  type DecisionClientConfig,
  type JevQuestions,
} from "../src/decisions.js";
import { geminiReserveMicroUsd, releaseGeminiSpend, reserveGeminiSpend, settleGeminiSpend } from "../src/gemini-spend.js";

type Key = { scopeKind: string; scopeId?: string; namespace?: string; stateKey: string };
const keyOf = (k: Key) => `${k.scopeKind}|${k.scopeId ?? ""}|${k.namespace}|${k.stateKey}`;

function fakeState(opts: { throwOnGet?: boolean } = {}) {
  const map = new Map<string, unknown>();
  const state = {
    state: {
      get: async (k: Key) => {
        if (opts.throwOnGet) throw new Error("state down");
        return map.get(keyOf(k)) ?? null;
      },
      set: async (k: Key, v: unknown) => void map.set(keyOf(k), v),
      delete: async () => undefined,
    },
  } as unknown as Pick<PluginContext, "state">;
  return { state, map };
}

const NS = GEMINI_DECISIONS_SPEND_NAMESPACE;
const DAY = "2026-12-20";
const NOW = new Date(`${DAY}T10:00:00Z`);
const M = `instance||${NS}|month:2026-12`;
const D = (day = DAY) => `instance||${NS}|day:${day}`;
const C = `company|co-1|${NS}|day:${DAY}`;
const caps = { monthCapMicroUsd: 1_500_000, dayCapMicroUsd: 150_000, companyShare: 1 };
const questions: JevQuestions = { spam: { type: "noul", instructions: "Is this spam?" } };
const okBody = (usage: Record<string, number> | null = { total_input_tokens: 1_000 }) =>
  JSON.stringify({ model: "gemini-decision-1", answers: { spam: { type: "noul", noul: 0.9 } }, ...(usage ? { usage } : {}) });

function scripted(responses: Array<() => Response>) {
  let calls = 0;
  const fetchImpl = (async () => {
    const next = responses[Math.min(calls, responses.length - 1)]!;
    calls += 1;
    return next();
  }) as unknown as typeof fetch;
  return { fetchImpl, count: () => calls };
}

function configWith(state: Pick<PluginContext, "state">, overrides: Partial<NonNullable<DecisionClientConfig["spend"]>> = {}): DecisionClientConfig {
  return { apiKey: "k", endpoint: "https://decisions.test/v1beta/decisions", spend: { state, companyId: "co-1", caps, namespace: NS, ...overrides } };
}

/** The reserve `jevEvaluate` takes for this text input and these questions. */
const reserveFor = (input: string) =>
  geminiReserveMicroUsd(GEMINI_DECISION_RATES, estimateDecisionInputTokens(input, { spam: { type: "noul", instructions: "Is this spam?" } }), 0);

describe("jevEvaluate spend cap", () => {
  it("over the cap: makes no fetch and throws JevError code gemini_budget", async () => {
    const { state, map } = fakeState();
    map.set(D(), 150_000);
    const f = scripted([() => new Response(okBody(), { status: 200 })]);
    const err = await jevEvaluate(configWith(state), "hello", questions, { fetchImpl: f.fetchImpl, now: () => NOW }).catch((e) => e);
    expect(err).toBeInstanceOf(JevError);
    expect(err.code).toBe("gemini_budget");
    expect(err.budgetReason).toBe("budget_day");
    expect(err.status).toBeNull();
    expect(err.retryable).toBe(false);
    expect(f.count()).toBe(0);
  });

  it("a gemini_budget refusal logs one warn line per UTC day per namespace", async () => {
    resetDecisionBudgetWarnings();
    const { state, map } = fakeState();
    map.set(D(), 150_000);
    map.set(D("2026-12-21"), 150_000);
    const warn = vi.fn();
    const f = scripted([() => new Response(okBody(), { status: 200 })]);
    const config = configWith(state, { logger: { warn } });
    for (let i = 0; i < 3; i += 1) await jevEvaluate(config, "hello", questions, { fetchImpl: f.fetchImpl, now: () => NOW }).catch(() => undefined);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![1]).toMatchObject({ reason: "budget_day", namespace: NS, day: DAY });
    await jevEvaluate(config, "hello", questions, { fetchImpl: f.fetchImpl, now: () => new Date("2026-12-21T01:00:00Z") }).catch(() => undefined);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(f.count()).toBe(0);
  });

  it("decisionSpend wires the plugin's state, the decisions namespace and its logger", () => {
    const { state } = fakeState();
    const logger = { warn: vi.fn() };
    const spend = decisionSpend({ ...state, logger } as unknown as PluginContext, "co-1", caps);
    expect(spend).toMatchObject({ companyId: "co-1", caps, namespace: NS });
    expect(spend.logger).toBe(logger);
  });

  it("503 then 200 holds the reserve twice minus the settle delta", async () => {
    const { state, map } = fakeState();
    const f = scripted([() => new Response("down", { status: 503 }), () => new Response(okBody({ total_input_tokens: 1_000 }), { status: 200 })]);
    await jevEvaluate(configWith(state), "hello", questions, { fetchImpl: f.fetchImpl, now: () => NOW });
    const reserve = reserveFor("hello");
    const settled = 100; // 1,000 tokens x 0.1
    expect(f.count()).toBe(2);
    expect(map.get(D())).toBe(reserve * 2 - (reserve - settled));
    expect(map.get(M)).toBe(reserve + settled);
    expect(map.get(C)).toBe(reserve + settled);
  });

  it("429 releases its reservation", async () => {
    const { state, map } = fakeState();
    const f = scripted([() => new Response("slow down", { status: 429 }), () => new Response(okBody({ total_input_tokens: 1_000 }), { status: 200 })]);
    await jevEvaluate(configWith(state), "hello", questions, { fetchImpl: f.fetchImpl, now: () => NOW });
    expect(f.count()).toBe(2);
    expect(map.get(D())).toBe(100);
    expect(map.get(M)).toBe(100);
  });

  it("402 releases, exhausts the UTC day (next call no fetch) and the next day works; the month is untouched", async () => {
    const { state, map } = fakeState();
    const f = scripted([() => new Response("prepayment credits are depleted", { status: 402 }), () => new Response(okBody({ total_input_tokens: 1_000 }), { status: 200 })]);
    const first = await jevEvaluate(configWith(state), "hello", questions, { fetchImpl: f.fetchImpl, now: () => NOW }).catch((e) => e);
    expect(first).toBeInstanceOf(JevError);
    expect(first.status).toBe(402);
    expect(f.count()).toBe(1);
    expect(map.get(D())).toBe(150_000);
    expect(map.get(M)).toBe(0);
    expect(map.get(C)).toBe(0);

    const second = await jevEvaluate(configWith(state), "hello", questions, { fetchImpl: f.fetchImpl, now: () => NOW }).catch((e) => e);
    expect(second.code).toBe("gemini_budget");
    expect(f.count()).toBe(1);

    const tomorrow = new Date("2026-12-21T00:00:01Z");
    const third = await jevEvaluate(configWith(state), "hello", questions, { fetchImpl: f.fetchImpl, now: () => tomorrow });
    expect(third.usage?.input_tokens).toBe(1_000);
    expect(f.count()).toBe(2);
    expect(map.get(D("2026-12-21"))).toBe(100);
  });

  it("settle maps total_input_tokens; a missing usage keeps the reservation", async () => {
    const a = fakeState();
    await jevEvaluate(configWith(a.state), "hello", questions, {
      fetchImpl: scripted([() => new Response(okBody({ total_input_tokens: 2_000, input_tokens: 50 }), { status: 200 })]).fetchImpl,
      now: () => NOW,
    });
    expect(a.map.get(D())).toBe(200);

    const b = fakeState();
    await jevEvaluate(configWith(b.state), "hello", questions, { fetchImpl: scripted([() => new Response(okBody(null), { status: 200 })]).fetchImpl, now: () => NOW });
    expect(b.map.get(D())).toBe(reserveFor("hello"));
  });

  it("a media part reserves the API ceiling: 262,144 tokens = 26,215 micro", async () => {
    const part = decisionMediaPart({ mimeType: "image/png", data: "AAAA" });
    expect(geminiReserveMicroUsd(GEMINI_DECISION_RATES, estimateDecisionInputTokens(part, questions), 0)).toBe(26_215);
    const { state, map } = fakeState();
    await jevEvaluate(configWith(state), [part], questions, { fetchImpl: scripted([() => new Response(okBody(null), { status: 200 })]).fetchImpl, now: () => NOW });
    expect(map.get(D())).toBe(26_215);
  });

  it("a state read that throws refuses with state_error and makes no fetch", async () => {
    const { state } = fakeState({ throwOnGet: true });
    const f = scripted([() => new Response(okBody(), { status: 200 })]);
    const err = await jevEvaluate(configWith(state), "hello", questions, { fetchImpl: f.fetchImpl, now: () => NOW }).catch((e) => e);
    expect(err.code).toBe("gemini_budget");
    expect(err.budgetReason).toBe("state_error");
    expect(f.count()).toBe(0);
  });

});

describe("decideBatch on a budget error", () => {
  it("makes no item-by-item calls and returns null for every item", async () => {
    // decideBatch reads the real clock; pin it so the D() day key matches on every day.
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    try {
    const { state, map } = fakeState();
    map.set(D(), 150_000);
    const f = scripted([() => new Response(okBody(), { status: 200 })]);
    const warns: string[] = [];
    const ctx = { db: { namespace: "plugin_test_abc", execute: async () => ({ rowCount: 1 }) }, logger: { warn: (m: string) => warns.push(m), info: () => undefined } } as never;
    const items = ["a", "b", "c", "d"];
    const out = await decideBatch(ctx, "co-1", { config: configWith(state), purpose: "p", subjectKind: "t", items, idOf: (i) => i, stateOf: (i) => i, questions, maxItems: 2, fetchImpl: f.fetchImpl });
    expect(out).toEqual([null, null, null, null]);
    expect(f.count()).toBe(0);
    expect(warns).toEqual(["Gemini decision batch stopped: budget used up"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("decisionConfig", () => {
  it("passes spend through and keeps today's shape without it", async () => {
    const resolver = { get: async (k: string) => (k === "jev.apiKey" ? "key" : null) } as never;
    const { state } = fakeState();
    const spend = { state, companyId: "co-1", caps, namespace: NS };
    expect(await decisionConfig(resolver, {}, spend)).toEqual({ apiKey: "key", model: "gemini-decision-1", spend });
  });
});

describe("gemini-spend namespace", () => {
  it("the default namespace is unchanged: an existing gemini-files-spend counter is still read", async () => {
    const { state, map } = fakeState();
    map.set(`instance||gemini-files-spend|day:${DAY}`, 140_000);
    const out = await reserveGeminiSpend(state, { companyId: "co-1", amount: 20_000, caps, now: NOW });
    expect(out).toEqual({ ok: false, reason: "budget_day" });
    const other = await reserveGeminiSpend(state, { companyId: "co-1", amount: 20_000, caps, now: NOW, namespace: NS });
    expect(other.ok).toBe(true);
  });

  it("settle and release write to the namespace the reservation came from", async () => {
    const { state, map } = fakeState();
    const r1 = await reserveGeminiSpend(state, { companyId: "co-1", amount: 1_000, caps, now: NOW, namespace: NS });
    const r2 = await reserveGeminiSpend(state, { companyId: "co-1", amount: 1_000, caps, now: NOW, namespace: NS });
    if (!r1.ok || !r2.ok) throw new Error("reserve failed");
    expect(r1.reservation.namespace).toBe(NS);
    await settleGeminiSpend(state, r1.reservation, 300);
    await releaseGeminiSpend(state, r2.reservation, { charged: "no" });
    expect(map.get(D())).toBe(300);
    expect(map.has(`instance||gemini-files-spend|day:${DAY}`)).toBe(false);
  });
});

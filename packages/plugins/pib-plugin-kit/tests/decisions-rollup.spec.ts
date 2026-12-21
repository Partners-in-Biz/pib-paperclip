import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import {
  DECISIONS_ROLLUP_JOB,
  DECISIONS_ROLLUP_NAMESPACE,
  decisionRollupDays,
  decisionRollupEvent,
  emitDecisionSpendRollup,
  GEMINI_DECISIONS_SPEND_NAMESPACE,
} from "../src/index.js";

type Slot = { scopeKind: string; scopeId?: string; namespace?: string; stateKey: string };
const k = (s: Slot) => `${s.scopeKind}|${s.scopeId ?? ""}|${s.namespace ?? "default"}|${s.stateKey}`;
const stable = (v: unknown): string => JSON.stringify(v, (_key, value) => (value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value));

/** Plugin state, per-company settings and a finance ledger with the host's dedupe (same key + receipt: created:false; else 409). */
function fake(companies: string[], config: Record<string, Record<string, unknown>> = {}) {
  const state = new Map<string, unknown>();
  const ledger: Array<PluginFinanceEventInput & { id: string }> = [];
  const hooks = { failStateSetOnce: null as null | ((slot: Slot, value: unknown) => boolean), beforeRecord: null as null | ((input: PluginFinanceEventInput) => void) };
  let n = 0;
  const ctx = {
    companies: { list: vi.fn(async () => companies.map((id) => ({ id }))) },
    config: { get: vi.fn(async (companyId: string) => config[companyId] ?? { saved: true }) },
    state: {
      get: vi.fn(async (slot: Slot) => (state.has(k(slot)) ? structuredClone(state.get(k(slot))) : null)),
      set: vi.fn(async (slot: Slot, value: unknown) => {
        if (hooks.failStateSetOnce?.(slot, value)) {
          hooks.failStateSetOnce = null;
          throw new Error("state write failed");
        }
        state.set(k(slot), structuredClone(value));
      }),
    },
    finance: {
      recordEvent: vi.fn(async (input: PluginFinanceEventInput) => {
        hooks.beforeRecord?.(input);
        const existing = ledger.find((row) => row.companyId === input.companyId && row.idempotencyKey === input.idempotencyKey);
        if (existing) {
          const { id, ...stored } = existing;
          if (stable(stored) !== stable(input)) throw Object.assign(new Error("Idempotency key already used for a different finance receipt"), { data: { httpStatus: 409 } });
          return { id, created: false };
        }
        const id = `fe-${++n}`;
        ledger.push({ ...structuredClone(input), id });
        return { id, created: true };
      }),
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as PluginContext;
  const counter = (companyId: string, day: string, micro: number) => state.set(k({ scopeKind: "company", scopeId: companyId, namespace: GEMINI_DECISIONS_SPEND_NAMESPACE, stateKey: `day:${day}` }), micro);
  const rollup = (companyId: string, key: string) => state.get(k({ scopeKind: "company", scopeId: companyId, namespace: DECISIONS_ROLLUP_NAMESPACE, stateKey: key }));
  /** Pretend the company already ran once, so only the 3-day window is read. */
  const started = (companyId: string) => state.set(k({ scopeKind: "company", scopeId: companyId, namespace: DECISIONS_ROLLUP_NAMESPACE, stateKey: "rollup:startedAt" }), "2026-12-01T01:15:00.000Z");
  return { ctx, state, ledger, hooks, counter, rollup, started };
}

const PLUGIN = "partnersinbiz.mailbox";
const NOW = new Date("2026-12-20T01:15:00.000Z");
const D = "2026-12-19";

describe("decisionRollupDays", () => {
  it("covers D-1..D-3 once past the 01:00 grace", () => {
    expect(decisionRollupDays(NOW, false)).toEqual(["2026-12-17", "2026-12-18", "2026-12-19"]);
  });
  it("skips yesterday before 01:00 UTC", () => {
    expect(decisionRollupDays(new Date("2026-12-20T00:59:59.999Z"), false)).toEqual(["2026-12-17", "2026-12-18"]);
    expect(decisionRollupDays(new Date("2026-12-20T01:00:00.000Z"), false)).toContain(D);
  });
  it("first run starts at the 1st of the previous month (and across a year end)", () => {
    const days = decisionRollupDays(NOW, true);
    expect(days[0]).toBe("2026-11-01");
    expect(days.at(-1)).toBe(D);
    expect(days).toHaveLength(30 + 19);
    expect(decisionRollupDays(new Date("2027-01-02T02:00:00.000Z"), true)[0]).toBe("2026-12-01");
  });
});

describe("emitDecisionSpendRollup", () => {
  let f: ReturnType<typeof fake>;
  beforeEach(() => {
    f = fake(["c1"]);
    f.started("c1");
  });

  it("emits one event per company and day with the delta, fixed occurredAt, upper-bound label", async () => {
    f.counter("c1", D, 1_234_567);
    const result = await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    expect(result).toMatchObject({ created: 1, conflicts: 0, failed: 0 });
    expect(f.ledger).toHaveLength(1);
    const event = f.ledger[0]!;
    expect(event).toMatchObject({
      companyId: "c1",
      idempotencyKey: `decisions:${PLUGIN}:c1:${D}:0`,
      eventKind: "inference_charge",
      direction: "debit",
      biller: "google",
      amountCents: 123.4567,
      currency: "USD",
      estimated: true,
      occurredAt: `${D}T23:59:59.999Z`,
      projectId: null,
      model: "gemini-decision-1",
      metadataJson: { category: "decisions", plugin: PLUGIN, counterMicro: 1_234_567, seq: 0 },
    });
    expect(event.description).toMatch(/upper bound/);
    expect(f.rollup("c1", `day:${D}`)).toEqual({ e: 1_234_567, seq: 1, pending: null });
  });

  it("a rerun with the same counter writes nothing", async () => {
    f.counter("c1", D, 500);
    await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    const second = await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    expect(second).toMatchObject({ created: 0, replayed: 0 });
    expect(f.ledger).toHaveLength(1);
  });

  it("re-sending a stored receipt answers created:false (the host keeps one row)", async () => {
    f.counter("c1", D, 500);
    await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    const sent = (f.ctx.finance.recordEvent as ReturnType<typeof vi.fn>).mock.calls[0]![0] as PluginFinanceEventInput;
    await expect(f.ctx.finance.recordEvent(structuredClone(sent))).resolves.toMatchObject({ created: false });
  });

  it("a late settle adds only the difference, under the next seq", async () => {
    f.counter("c1", D, 1_000);
    await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    f.counter("c1", D, 1_300);
    await emitDecisionSpendRollup(f.ctx, PLUGIN, new Date("2026-12-21T01:15:00.000Z"));
    expect(f.ledger.map((e) => [e.idempotencyKey, e.direction, e.amountCents])).toEqual([
      [`decisions:${PLUGIN}:c1:${D}:0`, "debit", 0.1],
      [`decisions:${PLUGIN}:c1:${D}:1`, "debit", 0.03],
    ]);
  });

  it("a lowered counter writes a credit", async () => {
    f.counter("c1", D, 10_000);
    await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    f.counter("c1", D, 4_000);
    await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    expect(f.ledger[1]).toMatchObject({ direction: "credit", amountCents: 0.6, idempotencyKey: `decisions:${PLUGIN}:c1:${D}:1` });
  });

  it("a counter that returns to an earlier value (0→100→60→100) writes seq 0, 1, 2 with no 409", async () => {
    await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW); // 0: nothing
    for (const value of [100, 60, 100]) {
      f.counter("c1", D, value);
      await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    }
    expect(f.ledger.map((e) => [e.idempotencyKey.split(":").at(-1), e.direction, e.amountCents])).toEqual([
      ["0", "debit", 0.01],
      ["1", "credit", 0.004],
      ["2", "debit", 0.004],
    ]);
  });

  it("emit lands, state write fails: the retry re-sends the pending receipt (created:false) and advances", async () => {
    f.counter("c1", D, 700);
    f.hooks.failStateSetOnce = (slot, value) => slot.stateKey === `day:${D}` && (value as { pending: unknown }).pending === null;
    await expect(emitDecisionSpendRollup(f.ctx, PLUGIN, NOW)).rejects.toThrow(/1 failure/);
    expect(f.ledger).toHaveLength(1);
    expect(f.rollup("c1", `day:${D}`)).toEqual({ e: 0, seq: 0, pending: 700 });
    const retry = await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    expect(retry).toMatchObject({ created: 0, replayed: 1 });
    expect(f.ledger).toHaveLength(1);
    expect(f.rollup("c1", `day:${D}`)).toEqual({ e: 700, seq: 1, pending: null });
  });

  it("a counter that moves between the failed state write and the retry: same receipt, then the movement under seq+1", async () => {
    f.counter("c1", D, 700);
    f.hooks.failStateSetOnce = (slot, value) => slot.stateKey === `day:${D}` && (value as { pending: unknown }).pending === null;
    await expect(emitDecisionSpendRollup(f.ctx, PLUGIN, NOW)).rejects.toThrow();
    f.counter("c1", D, 900);
    const retry = await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    expect(retry).toMatchObject({ replayed: 1, created: 0, conflicts: 0 });
    expect(f.ledger).toHaveLength(1);
    expect(f.ledger[0]!.metadataJson).toMatchObject({ counterMicro: 700 });
    const next = await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    expect(next).toMatchObject({ created: 1 });
    expect(f.ledger[1]).toMatchObject({ idempotencyKey: `decisions:${PLUGIN}:c1:${D}:1`, amountCents: 0.02, direction: "debit" });
  });

  it("an emit that fails (host down) keeps pending and retries the same receipt", async () => {
    f.counter("c1", D, 300);
    (f.ctx.finance.recordEvent as ReturnType<typeof vi.fn>).mockRejectedValueOnce(Object.assign(new Error("down"), { data: { httpStatus: 503 } }));
    await expect(emitDecisionSpendRollup(f.ctx, PLUGIN, NOW)).rejects.toThrow(/1 failure/);
    expect(f.rollup("c1", `day:${D}`)).toEqual({ e: 0, seq: 0, pending: 300 });
    f.counter("c1", D, 400);
    await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    expect(f.ledger[0]!.metadataJson).toMatchObject({ counterMicro: 300, seq: 0 });
  });

  it("a 409 is caught and counted, state is not advanced, other companies go on, the job fails at the end", async () => {
    f = fake(["c1", "c2"]);
    f.started("c1");
    f.started("c2");
    f.counter("c1", D, 100);
    f.counter("c2", D, 200);
    // Someone else used c1's key with a different receipt.
    f.ledger.push({ ...decisionRollupEvent({ pluginId: PLUGIN, companyId: "c1", day: D, seq: 0, counter: 999, reported: 0 }), id: "other" });
    await expect(emitDecisionSpendRollup(f.ctx, PLUGIN, NOW)).rejects.toThrow(/1 conflict\(s\), 0 failure\(s\); 1 created/);
    expect(f.rollup("c1", `day:${D}`)).toEqual({ e: 0, seq: 0, pending: 100 });
    expect(f.ledger.find((e) => e.companyId === "c2")).toMatchObject({ amountCents: 0.02 });
    const warn = (f.ctx.logger.warn as ReturnType<typeof vi.fn>).mock.calls.find(([msg]) => String(msg).includes("different receipt"));
    expect(warn![1]).toEqual({ key: `decisions:${PLUGIN}:c1:${D}:0` });
  });

  it("skips a day still inside the 01:00 grace", async () => {
    f.counter("c1", D, 100);
    const result = await emitDecisionSpendRollup(f.ctx, PLUGIN, new Date("2026-12-20T00:30:00.000Z"));
    expect(result.created).toBe(0);
    expect(f.ledger).toHaveLength(0);
  });

  it("the first run backfills from the 1st of the previous month, then marks the company started", async () => {
    f = fake(["c1"]);
    f.counter("c1", "2026-11-01", 10);
    f.counter("c1", "2026-12-05", 20);
    f.counter("c1", "2026-10-31", 30); // before the backfill
    const first = await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    expect(first.created).toBe(2);
    expect(f.ledger.map((e) => e.occurredAt.slice(0, 10))).toEqual(["2026-11-01", "2026-12-05"]);
    expect(f.rollup("c1", "rollup:startedAt")).toBe(NOW.toISOString());
    f.counter("c1", "2026-11-01", 50);
    await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW); // window only now
    expect(f.ledger).toHaveLength(2);
  });

  it("a failed first run is not marked started, so the backfill runs again", async () => {
    f = fake(["c1"]);
    f.counter("c1", "2026-11-03", 10);
    (f.ctx.finance.recordEvent as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("no status"));
    await expect(emitDecisionSpendRollup(f.ctx, PLUGIN, NOW)).rejects.toThrow();
    expect(f.rollup("c1", "rollup:startedAt")).toBeUndefined();
    await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    expect(f.ledger).toHaveLength(1);
  });

  it("decisionsRollupEnabled=false does nothing for that company", async () => {
    f = fake(["off", "on"], { off: { decisionsRollupEnabled: false }, on: { decisionsRollupEnabled: true } });
    f.counter("off", D, 100);
    f.counter("on", D, 100);
    const result = await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    expect(result).toMatchObject({ disabled: 1, companies: 1 });
    expect(f.ledger.map((e) => e.companyId)).toEqual(["on"]);
    expect([...f.state.keys()].filter((key) => key.includes("|off|") && key.includes(DECISIONS_ROLLUP_NAMESPACE))).toEqual([]);
  });

  it("asks the host only for actionable companies", async () => {
    await emitDecisionSpendRollup(f.ctx, PLUGIN, NOW);
    expect(f.ctx.companies.list).toHaveBeenCalledWith({ limit: 100, offset: 0, actionableOnly: true });
  });

  it("declares a nightly job at 15 1 * * *", () => {
    expect(DECISIONS_ROLLUP_JOB.schedule).toBe("15 1 * * *");
  });
});

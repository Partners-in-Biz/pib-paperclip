import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import { FINANCE_OUTBOX_DOWN_TICKS, FINANCE_OUTBOX_LIMIT, FINANCE_OUTBOX_MAX_ATTEMPTS, forEachFinanceCompany, runFinanceOutbox, type FinanceOutboxOptions } from "../src/index.js";

type Row = { id: string; created_at: string; synced: boolean; attempts: number; error: string | null };

/**
 * A tiny table. The outbox's SELECT sees unsynced, unparked rows from the cutover, oldest first, capped by LIMIT; its
 * count sees parked rows; its UPDATE either marks one row sent or counts a failed attempt.
 */
function fake(rows: Row[], recordEvent: (input: PluginFinanceEventInput) => Promise<{ id: string; created: boolean }>) {
  const sql: string[] = [];
  const due = (r: Row, cutover: unknown) => !r.synced && Date.parse(r.created_at) >= Date.parse(String(cutover));
  const ctx = {
    db: {
      query: async (statement: string, params: unknown[]) => {
        sql.push(statement);
        if (statement.includes("count(*)")) return [{ n: rows.filter((r) => due(r, params[0]) && r.attempts >= FINANCE_OUTBOX_MAX_ATTEMPTS).length }];
        const limit = Number(/LIMIT (\d+)/.exec(statement)![1]);
        return rows
          .filter((r) => due(r, params[0]) && r.attempts < FINANCE_OUTBOX_MAX_ATTEMPTS)
          .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
          .slice(0, limit)
          .map((r) => ({ ...r }));
      },
      execute: async (statement: string, params: unknown[]) => {
        sql.push(statement);
        const row = rows.find((r) => r.id === params[0] && !r.synced);
        if (row && statement.includes("SET finance_synced_at")) row.synced = true;
        else if (row) {
          if (statement.includes("finance_attempts + 1")) row.attempts += 1;
          row.error = String(params[1]);
        }
        return { rowCount: row ? 1 : 0 };
      },
    },
    finance: { recordEvent },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as PluginContext;
  return { ctx, sql };
}

const options = (name: string, cutover = "2026-12-01T00:00:00Z"): FinanceOutboxOptions<Row> => ({
  name,
  cutover,
  table: "ns.t",
  keys: ["id"],
  from: "ns.t",
  select: "id, created_at",
  toEvent: (row) => ({ companyId: "co", idempotencyKey: `t:${row.id}`, eventKind: "inference_charge", biller: "b", amountCents: 1, occurredAt: row.created_at }),
});

const rowAt = (id: string, created_at: string): Row => ({ id, created_at, synced: false, attempts: 0, error: null });
const conflict = () => Object.assign(new Error("different payload"), { data: { httpStatus: 409 } });
const rejected = () => Object.assign(new Error("agent not found"), { data: { httpStatus: 422 } });

describe("runFinanceOutbox", () => {
  it("sends oldest first and marks each row sent", async () => {
    const sent: string[] = [];
    const rows = [rowAt("b", "2026-12-02T00:00:00Z"), rowAt("a", "2026-12-01T10:00:00Z")];
    const { ctx } = fake(rows, async (e) => (sent.push(e.idempotencyKey), { id: "x", created: true }));
    const result = await runFinanceOutbox(ctx, options("order"));
    expect(sent).toEqual(["t:a", "t:b"]);
    expect(result).toMatchObject({ sent: 2, conflicts: 0, failed: 0, skipped: false });
    expect(rows.every((r) => r.synced)).toBe(true);
  });

  it("leaves a row unsynced after a transient error and sends it on the next tick", async () => {
    let calls = 0;
    const rows = [rowAt("a", "2026-12-01T10:00:00Z")];
    const { ctx } = fake(rows, async () => {
      calls += 1;
      if (calls === 1) throw new Error("socket hang up");
      return { id: "x", created: true };
    });
    expect(await runFinanceOutbox(ctx, options("transient"))).toMatchObject({ sent: 0, failed: 1 });
    expect(rows[0]!.synced).toBe(false);
    expect(await runFinanceOutbox(ctx, options("transient"))).toMatchObject({ sent: 1, failed: 0 });
    expect(rows[0]!.synced).toBe(true);
    expect(calls).toBe(2);
  });

  it("keeps sending the other rows when one is rejected, and counts the attempt with its error", async () => {
    const rows = [rowAt("a", "2026-12-01T10:00:00Z"), rowAt("b", "2026-12-01T11:00:00Z")];
    const { ctx } = fake(rows, async (e) => {
      if (e.idempotencyKey === "t:a") throw rejected();
      return { id: "x", created: true };
    });
    expect(await runFinanceOutbox(ctx, options("partial"))).toMatchObject({ sent: 1, failed: 1, parked: 0 });
    expect(rows.map((r) => r.synced)).toEqual([false, true]);
    expect(rows[0]).toMatchObject({ attempts: 1, error: "422: agent not found" });
  });

  it("parks 50 always-failing rows within 5 ticks, then sends the newer good row in the next tick", async () => {
    const recordEvent = vi.fn(async (e: PluginFinanceEventInput) => {
      if (e.idempotencyKey !== "t:good") throw rejected();
      return { id: "x", created: true };
    });
    const rows = Array.from({ length: 50 }, (_, i) => rowAt(`p${String(i).padStart(2, "0")}`, `2026-12-01T10:${String(i).padStart(2, "0")}:00Z`));
    const good = rowAt("good", "2026-12-02T00:00:00Z");
    rows.push(good);
    const { ctx } = fake(rows, recordEvent);
    let ticks = 0;
    while (!good.synced && ticks < 10) {
      const before = rows.filter((r) => r.attempts >= FINANCE_OUTBOX_MAX_ATTEMPTS).length;
      await runFinanceOutbox(ctx, options("poison"));
      ticks += 1;
      if (good.synced) expect(before).toBe(50); // sent in the first tick after the poison rows were parked
    }
    expect(good.synced).toBe(true);
    expect(ticks).toBe(FINANCE_OUTBOX_MAX_ATTEMPTS + 1);
    expect(rows.filter((r) => r.id !== "good").every((r) => !r.synced && r.attempts === FINANCE_OUTBOX_MAX_ATTEMPTS)).toBe(true);
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining("parked"), expect.objectContaining({ outbox: "poison", parked: 50 }));
    // Parked rows are no longer selected or sent.
    recordEvent.mockClear();
    expect(await runFinanceOutbox(ctx, options("poison"))).toMatchObject({ sent: 0, failed: 0, parked: 50 });
    expect(recordEvent).not.toHaveBeenCalled();
  });

  it("selects only unparked rows and counts parked ones with the same filter", async () => {
    const { ctx, sql } = fake([rowAt("a", "2026-12-01T10:00:00Z")], async () => ({ id: "x", created: true }));
    await runFinanceOutbox(ctx, options("sql"));
    expect(sql[0]).toContain(`finance_attempts < ${FINANCE_OUTBOX_MAX_ATTEMPTS}`);
    expect(sql.find((q) => q.includes("count(*)"))).toContain(`finance_attempts >= ${FINANCE_OUTBOX_MAX_ATTEMPTS}`);
  });

  it("stops the tick without counting when the probe row fails the same way (no status, 429, 5xx)", async () => {
    for (const error of [new Error("socket hang up"), Object.assign(new Error("busy"), { status: 429 }), Object.assign(new Error("down"), { data: { httpStatus: 503 } })]) {
      const rows = [rowAt("a", "2026-12-01T10:00:00Z"), rowAt("b", "2026-12-01T11:00:00Z"), rowAt("c", "2026-12-01T12:00:00Z")];
      const recordEvent = vi.fn(async () => {
        throw error;
      });
      const { ctx } = fake(rows, recordEvent);
      expect(await runFinanceOutbox(ctx, options(`outage-${String(error.message)}`))).toMatchObject({ sent: 0, failed: 2, hostDown: true });
      expect(recordEvent).toHaveBeenCalledTimes(2);
      expect(rows.map((r) => r.attempts)).toEqual([0, 0, 0]);
      expect(rows[0]!.error).toContain(error.message);
    }
  });

  it("counts a failure without status once the host answers another row in the same tick", async () => {
    const rows = [rowAt("a", "2026-12-01T10:00:00Z"), rowAt("b", "2026-12-01T11:00:00Z")];
    const { ctx } = fake(rows, async (e) => {
      if (e.idempotencyKey === "t:a") throw new Error("host bug for this row");
      return { id: "x", created: true };
    });
    expect(await runFinanceOutbox(ctx, options("probe-ok"))).toMatchObject({ sent: 1, failed: 1, hostDown: false });
    expect(rows.map((r) => [r.synced, r.attempts])).toEqual([[false, 1], [true, 0]]);
  });

  it("a long host outage parks nothing; only the oldest row is counted, once per 60 down ticks", async () => {
    const rows = [rowAt("a", "2026-12-01T10:00:00Z"), rowAt("b", "2026-12-01T11:00:00Z")];
    const { ctx } = fake(rows, async () => {
      throw new Error("ECONNREFUSED");
    });
    for (let t = 1; t < FINANCE_OUTBOX_DOWN_TICKS; t += 1) await runFinanceOutbox(ctx, options("long-outage"));
    expect(rows.map((r) => r.attempts)).toEqual([0, 0]);
    await runFinanceOutbox(ctx, options("long-outage"));
    expect(rows.map((r) => r.attempts)).toEqual([1, 0]);
  });

  it("two rows that always fail without status at the head still park in the end, and the good row behind them is sent", async () => {
    const rows = [rowAt("a", "2026-12-01T10:00:00Z"), rowAt("b", "2026-12-01T11:00:00Z"), rowAt("good", "2026-12-02T00:00:00Z")];
    const { ctx } = fake(rows, async (e) => {
      if (e.idempotencyKey !== "t:good") throw new Error("no status");
      return { id: "x", created: true };
    });
    let ticks = 0;
    while (!rows[2]!.synced && ticks < 1000) {
      await runFinanceOutbox(ctx, options("two-poison"));
      ticks += 1;
    }
    expect(rows[2]!.synced).toBe(true);
    expect(ticks).toBe(FINANCE_OUTBOX_DOWN_TICKS * FINANCE_OUTBOX_MAX_ATTEMPTS + 1);
    expect(rows[0]!.attempts).toBe(FINANCE_OUTBOX_MAX_ATTEMPTS);
  });

  it("an answer from the host resets the down-tick count", async () => {
    let down = true;
    const rows = [rowAt("a", "2026-12-01T10:00:00Z"), rowAt("b", "2026-12-01T11:00:00Z")];
    const { ctx } = fake(rows, async (e) => {
      if (down || e.idempotencyKey === "t:a") throw new Error("no status");
      return { id: "x", created: true };
    });
    for (let t = 1; t < FINANCE_OUTBOX_DOWN_TICKS; t += 1) await runFinanceOutbox(ctx, options("reset"));
    down = false;
    await runFinanceOutbox(ctx, options("reset")); // b is sent: the host is up, a is counted once
    expect(rows.map((r) => [r.synced, r.attempts])).toEqual([[false, 1], [true, 0]]);
    rows.push(rowAt("c", "2026-12-01T12:00:00Z"));
    down = true;
    await runFinanceOutbox(ctx, options("reset")); // down again: tick 1 of a new count, nothing counted
    expect(rows.map((r) => r.attempts)).toEqual([1, 0, 0]);
  });

  it("counts a row whose event cannot be built and goes on", async () => {
    const rows = [rowAt("a", "2026-12-01T10:00:00Z"), rowAt("b", "2026-12-01T11:00:00Z")];
    const { ctx } = fake(rows, async () => ({ id: "x", created: true }));
    const base = options("build");
    await runFinanceOutbox(ctx, { ...base, toEvent: (row: Row) => (row.id === "a" ? (() => { throw new Error("bad row"); })() : base.toEvent(row)) });
    expect(rows.map((r) => [r.synced, r.attempts])).toEqual([[false, 1], [true, 0]]);
  });

  it("skips a host with no finance client without counting an attempt", async () => {
    const rows = [rowAt("a", "2026-12-01T10:00:00Z")];
    const { ctx } = fake(rows, async () => ({ id: "x", created: true }));
    (ctx as unknown as { finance: unknown }).finance = undefined;
    expect(await runFinanceOutbox(ctx, options("nofinance"))).toMatchObject({ skipped: true, sent: 0 });
    expect(rows[0]).toMatchObject({ synced: false, attempts: 0 });
  });

  it("marks a 409 row sent, warns, and never retries it", async () => {
    const recordEvent = vi.fn(async () => {
      throw conflict();
    });
    const rows = [rowAt("a", "2026-12-01T10:00:00Z")];
    const { ctx } = fake(rows, recordEvent);
    expect(await runFinanceOutbox(ctx, options("conflict"))).toMatchObject({ sent: 0, conflicts: 1, failed: 0 });
    expect(rows[0]).toMatchObject({ synced: true, attempts: 0 });
    expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining("different payload"), expect.objectContaining({ key: "t:a" }));
    await runFinanceOutbox(ctx, options("conflict"));
    expect(recordEvent).toHaveBeenCalledTimes(1);
  });

  it("counts an already-recorded key (created: false) as sent", async () => {
    const rows = [rowAt("a", "2026-12-01T10:00:00Z")];
    const { ctx } = fake(rows, async () => ({ id: "x", created: false }));
    expect(await runFinanceOutbox(ctx, options("replay"))).toMatchObject({ sent: 1 });
    expect(rows[0]!.synced).toBe(true);
  });

  it("produces one event for two overlapping ticks", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const recordEvent = vi.fn(async () => {
      await gate;
      return { id: "x", created: true };
    });
    const rows = [rowAt("a", "2026-12-01T10:00:00Z")];
    const { ctx } = fake(rows, recordEvent);
    const first = runFinanceOutbox(ctx, options("overlap"));
    const second = await runFinanceOutbox(ctx, options("overlap"));
    expect(second.skipped).toBe(true);
    release();
    expect(await first).toMatchObject({ sent: 1, skipped: false });
    expect(recordEvent).toHaveBeenCalledTimes(1);
    // The guard is released: a later tick runs again.
    expect((await runFinanceOutbox(ctx, options("overlap"))).skipped).toBe(false);
  });

  it("skips rows from before the cutover", async () => {
    const recordEvent = vi.fn(async () => ({ id: "x", created: true }));
    const rows = [rowAt("old", "2026-11-30T23:59:59Z"), rowAt("new", "2026-12-01T00:00:00Z")];
    const { ctx, sql } = fake(rows, recordEvent);
    await runFinanceOutbox(ctx, options("cutover"));
    expect(recordEvent).toHaveBeenCalledTimes(1);
    expect(rows.map((r) => r.synced)).toEqual([false, true]);
    expect(sql[0]).toContain("finance_synced_at IS NULL AND created_at >= $1::timestamptz");
  });

  it("compares a custom cutover expression with the cutover", async () => {
    const { ctx, sql } = fake([], async () => ({ id: "x", created: true }));
    await runFinanceOutbox(ctx, { ...options("expr"), alias: "l", cutoverExpr: "r.created_at" });
    expect(sql[0]).toContain("l.finance_synced_at IS NULL AND r.created_at >= $1::timestamptz");
  });

  it("sends at most 50 rows per tick, even when asked for more", async () => {
    const recordEvent = vi.fn(async () => ({ id: "x", created: true }));
    const rows = Array.from({ length: 60 }, (_, i) => rowAt(`r${String(i).padStart(2, "0")}`, `2026-12-02T00:${String(i).padStart(2, "0")}:00Z`));
    const { ctx } = fake(rows, recordEvent);
    await runFinanceOutbox(ctx, { ...options("cap"), limit: 500 });
    expect(FINANCE_OUTBOX_LIMIT).toBe(50);
    expect(recordEvent).toHaveBeenCalledTimes(50);
    expect(rows.filter((r) => r.synced)).toHaveLength(50);
    await runFinanceOutbox(ctx, options("cap"));
    expect(rows.every((r) => r.synced)).toBe(true);
  });

  it("sends nothing and throws when the rows cannot be read, and releases the guard", async () => {
    const { ctx } = fake([], async () => ({ id: "x", created: true }));
    (ctx.db as { query: unknown }).query = async () => {
      throw new Error("db down");
    };
    await expect(runFinanceOutbox(ctx, options("readfail"))).rejects.toThrow("db down");
    const fine = fake([], async () => ({ id: "x", created: true }));
    expect((await runFinanceOutbox(fine.ctx, options("readfail"))).skipped).toBe(false);
  });
});

describe("forEachFinanceCompany", () => {
  const ids = Array.from({ length: 250 }, (_, i) => `co-${String(i).padStart(3, "0")}`);
  const page = async (after: string, limit: number) => ids.filter((id) => id > after).slice(0, limit);

  it("visits every one of more than 100 companies, in order, in one tick", async () => {
    const seen: string[] = [];
    const result = await forEachFinanceCompany({ name: "all", page, visit: async (id) => void seen.push(id) });
    expect(result).toEqual({ visited: 250, complete: true });
    expect(seen).toEqual(ids);
  });

  it("stops at the time budget and the next tick resumes after the last company visited", async () => {
    let clock = 0;
    const seen: string[] = [];
    const visit = async (id: string) => {
      seen.push(id);
      clock += 1;
    };
    const tick = () => forEachFinanceCompany({ name: "budget", page, visit, budgetMs: 100, now: () => clock });
    expect(await tick()).toEqual({ visited: 100, complete: false });
    expect(await tick()).toEqual({ visited: 100, complete: false });
    expect(await tick()).toEqual({ visited: 50, complete: true });
    expect(seen).toEqual(ids);
    // A finished loop starts again at the first company.
    await tick();
    expect(seen[250]).toBe("co-000");
  });

  it("visits at least one company per tick even with no budget left", async () => {
    let clock = 0;
    const seen: string[] = [];
    const result = await forEachFinanceCompany({ name: "zero", page, visit: async (id) => void (seen.push(id), (clock += 1000)), budgetMs: 1, now: () => clock });
    expect(result).toEqual({ visited: 1, complete: false });
    expect(seen).toEqual(["co-000"]);
  });
});

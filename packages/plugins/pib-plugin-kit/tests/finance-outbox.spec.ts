import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import { FINANCE_OUTBOX_LIMIT, runFinanceOutbox, type FinanceOutboxOptions } from "../src/index.js";

type Row = { id: string; created_at: string; synced: boolean };

/** A tiny table: the outbox's SELECT sees unsynced rows from the cutover, oldest first, capped by LIMIT; its UPDATE marks one. */
function fake(rows: Row[], recordEvent: (input: PluginFinanceEventInput) => Promise<{ id: string; created: boolean }>) {
  const sql: string[] = [];
  const ctx = {
    db: {
      query: async (statement: string, params: unknown[]) => {
        sql.push(statement);
        const limit = Number(/LIMIT (\d+)/.exec(statement)![1]);
        return rows
          .filter((r) => !r.synced && Date.parse(r.created_at) >= Date.parse(String(params[0])))
          .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
          .slice(0, limit)
          .map((r) => ({ ...r }));
      },
      execute: async (statement: string, params: unknown[]) => {
        sql.push(statement);
        const row = rows.find((r) => r.id === params[0]);
        if (row) row.synced = true;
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

const rowAt = (id: string, created_at: string): Row => ({ id, created_at, synced: false });
const conflict = () => Object.assign(new Error("different payload"), { data: { httpStatus: 409 } });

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

  it("keeps sending the other rows when one fails", async () => {
    const rows = [rowAt("a", "2026-12-01T10:00:00Z"), rowAt("b", "2026-12-01T11:00:00Z")];
    const { ctx } = fake(rows, async (e) => {
      if (e.idempotencyKey === "t:a") throw new Error("boom");
      return { id: "x", created: true };
    });
    await runFinanceOutbox(ctx, options("partial"));
    expect(rows.map((r) => r.synced)).toEqual([false, true]);
  });

  it("marks a 409 row sent, warns, and never retries it", async () => {
    const recordEvent = vi.fn(async () => {
      throw conflict();
    });
    const rows = [rowAt("a", "2026-12-01T10:00:00Z")];
    const { ctx } = fake(rows, recordEvent);
    expect(await runFinanceOutbox(ctx, options("conflict"))).toMatchObject({ sent: 0, conflicts: 1, failed: 0 });
    expect(rows[0]!.synced).toBe(true);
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

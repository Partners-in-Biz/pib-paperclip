/**
 * The spend ledger and the pilot counter (W2-16, PAR-21563; PAR-21470 17.12 item 10) on a real Postgres through the host's
 * SQL rules: the 0.18.0 inserts on the 005 schema, reserve as two statements, caps of 5 units, settle at most the reserve,
 * a process killed between the two reserve statements, the sweeper, two workers, the manual entry and every fail-closed read.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE as NS } from "../src/namespace.js";
import { grossZarCents, readPilotCap, recordManualSpend, releaseSpend, reserveSpend, setSpendCap, settleSpend, SpendError, sweepSpend, type Price } from "../src/spend.js";
import { spendCapRefusal } from "../src/worker.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
let pg: PgHarness;
const CO = "co-1";
const OTHER = "co-2";
const UNIT: Price = { currency: "ZAR", amountMinor: 100 };

beforeAll(async () => {
  if (!available) return;
  pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  await pg.client.query(`INSERT INTO ${NS}.icps (id, company_id, name, created_by) VALUES ('icp-1', $1, 'I', 'test') ON CONFLICT DO NOTHING`, [CO]);
});

const counter = async (companyId = CO) => (await pg.client.query(`SELECT cap_cents, spent_cents, open_ids FROM ${NS}.spend_caps WHERE company_id = $1`, [companyId])).rows[0] as { cap_cents: number; spent_cents: number; open_ids: string[] } | undefined;
const ledger = async () => (await pg.client.query(`SELECT id, kind, status, reason, reserved_cents, settled_cents, run_id FROM ${NS}.spend_ledger ORDER BY created_at, id`)).rows as Array<{ id: string; kind: string; status: string; reason: string | null; reserved_cents: number; settled_cents: number | null; run_id: string | null }>;
const statuses = async () => (await ledger()).reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
const backdate = (id: string, minutes: number) => pg.client.query(`UPDATE ${NS}.spend_ledger SET created_at = now() - ($2::int * interval '1 minute') WHERE id = $1`, [id, minutes]);
const run = async (capCents: number | null) => {
  const id = randomUUID();
  await pg.client.query(`INSERT INTO ${NS}.source_runs (id, company_id, icp_id, adapter, cap_cents) VALUES ($1, $2, 'icp-1', 'provider:fake', $3)`, [id, CO, capCents]);
  return id;
};
const reserve = (over: Partial<Parameters<typeof reserveSpend>[2]> = {}, ctx: PluginContext = pg.ctx) => reserveSpend(ctx, CO, { sourceKey: "native:cipc", price: UNIT, actor: "job:test", ...over });
/** A ctx whose reads matching `match` fail, as when the database read throws at that call site. */
const throwing = (match: RegExp): PluginContext => ({ ...pg.ctx, db: { ...pg.ctx.db, query: async (sql: string, params?: unknown[]) => { if (match.test(sql)) throw new Error("forced read failure"); return pg.ctx.db.query(sql, params); } } }) as unknown as PluginContext;

describe("grossZarCents: gross ZAR cents; USD at the day's rate plus 10%", () => {
  it("takes ZAR as gross and converts USD rounded up", () => {
    expect(grossZarCents({ currency: "ZAR", amountMinor: 27_900 })).toBe(27_900);
    // Prospeo US$49 at R17.67: 4900 x 17.67 x 1.1 = 95,241.3 cents, rounded up.
    expect(grossZarCents({ currency: "USD", amountMinor: 4_900, zarPerUsd: 17.67, fxDate: "2026-12-21" })).toBe(95_242);
    expect(grossZarCents({ currency: "USD", amountMinor: 100, zarPerUsd: 18.5, fxDate: "2026-12-21" })).toBe(2_035);
  });
  it("refuses a USD price with no rate or date, a bad currency and part cents", () => {
    expect(() => grossZarCents({ currency: "USD", amountMinor: 100, zarPerUsd: 0, fxDate: "2026-12-21" })).toThrow(SpendError);
    expect(() => grossZarCents({ currency: "USD", amountMinor: 100, zarPerUsd: 18, fxDate: "today" })).toThrow(SpendError);
    expect(() => grossZarCents({ currency: "EUR", amountMinor: 100 } as never)).toThrow(SpendError);
    expect(() => grossZarCents({ currency: "ZAR", amountMinor: 1.5 })).toThrow(SpendError);
  });
});

describe("spendCapRefusal: the company owner only; the role read fails closed", () => {
  const ctxWith = (list: () => Promise<unknown[]>) => ({ access: { members: { list } } }) as unknown as PluginContext;
  const member = (role: string) => [{ principalType: "user", principalId: "u1", status: "active", membershipRole: role }];
  const as = (actor: Record<string, unknown>) => ({ companyId: CO, actor }) as unknown as PluginPerformActionContext;
  it("allows the owner and refuses an admin, an agent and a missing actor", async () => {
    expect(await spendCapRefusal(ctxWith(async () => member("owner")), as({ type: "user", userId: "u1" }))).toBeNull();
    expect(await spendCapRefusal(ctxWith(async () => member("admin")), as({ type: "user", userId: "u1" }))).toMatch(/Only the company owner/);
    expect(await spendCapRefusal(ctxWith(async () => member("owner")), as({ type: "agent", agentId: "a1" }))).toMatch(/Only the company owner/);
    expect(await spendCapRefusal(ctxWith(async () => member("owner")), as({ type: "user", userId: "u1", agentId: "a1" }))).toMatch(/Only the company owner/);
  });
  it("the read throws, so refused", async () => {
    expect(await spendCapRefusal(ctxWith(async () => { throw new Error("members down"); }), as({ type: "user", userId: "u1" }))).toMatch(/could not be read/);
  });
});

describe.skipIf(!available)("migration 005 and the spend ledger on a real database", () => {
  it("the 0.18.0 run inserts run unchanged on the 005 schema (cost 0, no run cap)", async () => {
    // Verbatim from 0.18.0: run-source.ts (direct and queued run) and attach-domain.ts (site run).
    const a = randomUUID(), b = randomUUID(), c = randomUUID();
    await pg.ctx.db.execute(
      `INSERT INTO ${NS}.source_runs (id, company_id, icp_id, adapter, query, status, requested, error, created_by, started_at, finished_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, now(), $10)`,
      [a, CO, "icp-1", "csv", "{}", "running", 5, null, "user-1", null],
    );
    await pg.ctx.db.execute(
      `INSERT INTO ${NS}.source_runs (id, company_id, icp_id, adapter, query, status, requested, error, created_by, finished_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)`,
      [b, CO, "icp-1", "native:companies-house", "{}", "queued", 5, null, "user-1", null],
    );
    await pg.ctx.db.execute(`INSERT INTO ${NS}.source_runs (id, company_id, icp_id, adapter, query, status, requested, created_by) VALUES ($1, $2, $3, $4, $5::jsonb, 'queued', $6, $7)`, [c, CO, "icp-1", "native:site", "{}", 1, "agent:a"]);
    const rows = (await pg.client.query(`SELECT cost_cents, cap_cents FROM ${NS}.source_runs WHERE id = ANY($1::text[])`, [[a, b, c]])).rows;
    expect(rows).toEqual([{ cost_cents: 0, cap_cents: null }, { cost_cents: 0, cap_cents: null }, { cost_cents: 0, cap_cents: null }]);
  });

  it("seeded 0: with no counter row every reserve is refused and logged refused; nothing creates a cap", async () => {
    expect(await readPilotCap(pg.ctx, CO)).toEqual({ capCents: 0, spentCents: 0, setBy: null, setAt: null });
    const r = await reserve();
    expect(r).toMatchObject({ ok: false, reason: "pilot_cap", reservedCents: 100 });
    expect(await ledger()).toEqual([expect.objectContaining({ id: r.ledgerId, status: "refused", reason: "pilot_cap", settled_cents: null })]);
    expect(await counter()).toBeUndefined();
    await setSpendCap(pg.ctx, CO, "user:o", { capCents: 0 });
    expect(await reserve()).toMatchObject({ ok: false, reason: "pilot_cap" });
  });

  it("a run at a pilot cap of 5 units logs exactly 5; the 6th and 7th are refused before any call", async () => {
    await setSpendCap(pg.ctx, CO, "user:o", { capCents: 500 });
    let calls = 0;
    for (let i = 0; i < 7; i++) {
      const r = await reserve();
      if (!r.ok) continue;
      calls++;
      await settleSpend(pg.ctx, CO, r.ledgerId, 100);
    }
    expect(calls).toBe(5);
    expect(await statuses()).toEqual({ settled: 5, refused: 2 });
    expect(await counter()).toMatchObject({ cap_cents: 500, spent_cents: 500, open_ids: [] });
  });

  it("a run cap of 5 units: the 6th is refused as run_cap before the counter, and the run carries its cost", async () => {
    await setSpendCap(pg.ctx, CO, "user:o", { capCents: 100_000 });
    const runId = await run(500);
    let calls = 0;
    for (let i = 0; i < 6; i++) {
      const r = await reserve({ runId });
      if (!r.ok) {
        expect(r.reason).toBe("run_cap");
        continue;
      }
      calls++;
      await settleSpend(pg.ctx, CO, r.ledgerId, 100);
    }
    expect(calls).toBe(5);
    expect((await ledger()).filter((r) => r.run_id === runId).map((r) => r.status)).toEqual(["settled", "settled", "settled", "settled", "settled", "refused"]);
    expect((await pg.client.query(`SELECT cost_cents FROM ${NS}.source_runs WHERE id = $1`, [runId])).rows[0]).toEqual({ cost_cents: 500 });
    expect(await counter()).toMatchObject({ spent_cents: 500 });
  });

  it("settle is at most the reserve; a second settle is refused; release gives the reserve back", async () => {
    await setSpendCap(pg.ctx, CO, "user:o", { capCents: 1_000 });
    const a = await reserve();
    expect(a.ok).toBe(true);
    expect(await settleSpend(pg.ctx, CO, a.ledgerId, 250)).toEqual({ settled: true, clipped: true });
    expect(await counter()).toMatchObject({ spent_cents: 100, open_ids: [] });
    await expect(settleSpend(pg.ctx, CO, a.ledgerId, 50)).rejects.toThrow(SpendError);
    const b = await reserve();
    await settleSpend(pg.ctx, CO, b.ledgerId, 40);
    expect(await counter()).toMatchObject({ spent_cents: 140 });
    const c = await reserve();
    expect(await counter()).toMatchObject({ spent_cents: 240, open_ids: [c.ledgerId] });
    // Another company cannot settle or release it.
    await expect(settleSpend(pg.ctx, OTHER, c.ledgerId, 1)).rejects.toThrow(SpendError);
    expect(await releaseSpend(pg.ctx, OTHER, c.ledgerId)).toEqual({ released: false });
    expect(await releaseSpend(pg.ctx, CO, c.ledgerId)).toEqual({ released: true });
    expect(await releaseSpend(pg.ctx, CO, c.ledgerId)).toEqual({ released: false });
    expect(await counter()).toMatchObject({ spent_cents: 140, open_ids: [] });
    expect((await ledger()).map((r) => [r.status, r.settled_cents])).toEqual([["settled", 100], ["settled", 40], ["released", null]]);
  });

  it("two workers on their own connections: 20 reserves at a cap of 5 units accept exactly 5", async () => {
    await setSpendCap(pg.ctx, CO, "user:o", { capCents: 500 });
    const w1 = await pg.openWorker();
    const w2 = await pg.openWorker();
    try {
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => reserve({}, i % 2 ? w1.ctx : w2.ctx)));
      expect(results.filter((r) => r.ok)).toHaveLength(5);
      expect(await statuses()).toEqual({ reserved: 5, refused: 15 });
      expect(await counter()).toMatchObject({ spent_cents: 500 });
    } finally {
      await w1.close();
      await w2.close();
    }
  });

  /** A worker whose process dies (its backend is terminated) just before the counter UPDATE, or before it settles. */
  async function dyingWorker(dieAt: RegExp) {
    const w = await pg.openWorker();
    const pid = ((await w.ctx.db.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)) as Array<{ pid: number }>)[0]!.pid;
    const ctx = {
      ...w.ctx,
      db: {
        ...w.ctx.db,
        execute: async (sql: string, params?: unknown[]) => {
          if (dieAt.test(sql)) await pg.client.query(`SELECT pg_terminate_backend($1)`, [pid]);
          return w.ctx.db.execute(sql, params);
        },
      },
    } as unknown as PluginContext;
    return { ctx, close: () => w.close().catch(() => undefined) };
  }

  it("killed between (a) and (b): the row stays reserved, the counter never took it, and the sweep releases it without lowering the counter", async () => {
    await setSpendCap(pg.ctx, CO, "user:o", { capCents: 500 });
    const kept = await reserve();
    const w = await dyingWorker(/UPDATE \S+\.spend_caps SET spent_cents = spent_cents \+/);
    await expect(reserve({}, w.ctx)).rejects.toThrow();
    await w.close();
    const dead = (await ledger()).find((r) => r.id !== kept.ledgerId)!;
    expect(dead).toMatchObject({ status: "reserved" });
    expect(await counter()).toMatchObject({ spent_cents: 100, open_ids: [kept.ledgerId] });
    // Not yet 15 minutes old: kept.
    expect(await sweepSpend(pg.ctx)).toEqual({ swept: 0, counted: 0 });
    await backdate(dead.id, 16);
    expect(await sweepSpend(pg.ctx)).toEqual({ swept: 1, counted: 0 });
    expect((await ledger()).find((r) => r.id === dead.id)).toMatchObject({ status: "released", reason: "swept" });
    expect(await counter()).toMatchObject({ spent_cents: 100, open_ids: [kept.ledgerId] });
  });

  it("killed after (b) before it settles: the sweep releases the row and the counter gives the reserve back once", async () => {
    await setSpendCap(pg.ctx, CO, "user:o", { capCents: 500 });
    const w = await dyingWorker(/UPDATE \S+\.spend_ledger SET status = 'settled'/);
    const r = await reserve({}, w.ctx);
    expect(r.ok).toBe(true);
    await expect(settleSpend(w.ctx, CO, r.ledgerId, 100)).rejects.toThrow();
    await w.close();
    expect(await counter()).toMatchObject({ spent_cents: 100, open_ids: [r.ledgerId] });
    await backdate(r.ledgerId, 16);
    expect(await sweepSpend(pg.ctx)).toEqual({ swept: 1, counted: 1 });
    expect(await sweepSpend(pg.ctx)).toEqual({ swept: 0, counted: 0 });
    expect(await counter()).toMatchObject({ spent_cents: 0, open_ids: [] });
  });

  it("a settle that died between its row and the counter is brought in line by the sweep", async () => {
    await setSpendCap(pg.ctx, CO, "user:o", { capCents: 500 });
    const r = await reserve({ price: { currency: "ZAR", amountMinor: 300 } });
    await pg.client.query(`UPDATE ${NS}.spend_ledger SET status = 'settled', settled_cents = 120 WHERE id = $1`, [r.ledgerId]);
    expect(await counter()).toMatchObject({ spent_cents: 300 });
    expect(await sweepSpend(pg.ctx)).toEqual({ swept: 0, counted: 1 });
    expect(await counter()).toMatchObject({ spent_cents: 120, open_ids: [] });
  });

  it("a manual entry (a CIPC purchase) counts at once, also above the cap, and is checked", async () => {
    const done = await recordManualSpend(pg.ctx, CO, "user:o", { sourceKey: "native:cipc", amountMinor: 3_000, note: "CIPC disclosure extract, order 123" });
    expect(done).toMatchObject({ cents: 3_000, pilot: { capCents: 0, spentCents: 3_000 } });
    const usd = await recordManualSpend(pg.ctx, CO, "user:o", { sourceKey: "provider:prospeo", currency: "USD", amountMinor: 100, zarPerUsd: 18.5, fxDate: "2026-12-21", note: "trial credit" });
    expect(usd.cents).toBe(2_035);
    expect((await ledger()).map((r) => [r.kind, r.status, r.settled_cents])).toEqual([["manual", "settled", 3_000], ["manual", "settled", 2_035]]);
    expect(await counter()).toMatchObject({ cap_cents: 0, spent_cents: 5_035, open_ids: [] });
    for (const bad of [{ sourceKey: "native:cipc", amountMinor: 3_000 }, { sourceKey: "Bad Key", amountMinor: 1, note: "x" }, { sourceKey: "native:cipc", amountMinor: 0, note: "x" }, { sourceKey: "native:cipc", amountMinor: 99.5, note: "x" }, { sourceKey: "native:cipc", currency: "USD", amountMinor: 1, note: "x" }]) {
      await expect(recordManualSpend(pg.ctx, CO, "user:o", bad)).rejects.toThrow(SpendError);
    }
    expect(await ledger()).toHaveLength(2);
    // The cap can be set below what is spent: every later reserve is refused.
    await setSpendCap(pg.ctx, CO, "user:o", { capCents: 5_000 });
    expect(await reserve()).toMatchObject({ ok: false, reason: "pilot_cap" });
  });

  it("set-spend-cap stores the actor and refuses a bad value", async () => {
    expect(await setSpendCap(pg.ctx, CO, "user:o", { capCents: 95_000 })).toMatchObject({ capCents: 95_000, spentCents: 0, setBy: "user:o" });
    for (const capCents of [-1, 1.5, "95000", 10_000_001, null]) await expect(setSpendCap(pg.ctx, CO, "user:o", { capCents })).rejects.toThrow(SpendError);
    expect(await readPilotCap(pg.ctx, OTHER)).toMatchObject({ capCents: 0 });
  });

  it("every fail-closed read: the run cap read, the counter read and the sweep read throw, so nothing is reserved or released", async () => {
    await setSpendCap(pg.ctx, CO, "user:o", { capCents: 500 });
    const runId = await run(500);
    await expect(reserveSpend(throwing(/FROM \S+\.source_runs r/), CO, { sourceKey: "native:cipc", price: UNIT, actor: "job:test", runId })).rejects.toThrow(/run cap could not be read/);
    await expect(reserve({ runId: "no-such-run" })).rejects.toThrow(/not found/);
    expect(await ledger()).toEqual([]);
    await expect(readPilotCap(throwing(/spend_caps/), CO)).rejects.toThrow(/spend cap could not be read/);
    const r = await reserve();
    await pg.client.query(`UPDATE ${NS}.spend_ledger SET status = 'released' WHERE id = $1`, [r.ledgerId]);
    await expect(sweepSpend(throwing(/JOIN \S+\.spend_ledger/))).rejects.toThrow(/could not be read/);
    expect(await counter()).toMatchObject({ spent_cents: 100, open_ids: [r.ledgerId] });
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import plugin from "../src/worker.js";
import { NAMESPACE } from "../src/namespace.js";
import { startHostDb } from "./helpers/host-db.js";
import { embeddedAvailable } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const available = await embeddedAvailable();
let db: Awaited<ReturnType<typeof startHostDb>>;

// Drives the worker's own setup, then the handler it registered for the sync-finance job (PAR-16296).
describe.skipIf(!available)("sync-finance job wiring", () => {
  beforeAll(async () => {
    db = await startHostDb();
  }, 180_000);
  afterAll(async () => {
    await db?.stop();
  });
  beforeEach(async () => {
    await db.db.execute(`DELETE FROM ${NAMESPACE}.tel_calls WHERE company_id IS NOT NULL`, []);
    await db.db.execute(`UPDATE ${NAMESPACE}.finance_emit_state SET cutover = '2026-12-01T00:00:00Z' WHERE id = 1`, []);
  });

  it("registers sync-finance in setup and its handler sends a pending call", async () => {
    const jobs = new Map<string, () => Promise<unknown>>();
    const sent: PluginFinanceEventInput[] = [];
    const noop = vi.fn();
    const ctx = new Proxy(
      {
        db: { ...db.db, namespace: NAMESPACE },
        logger: { info: noop, warn: noop, error: noop, debug: noop },
        config: { get: async () => ({}) },
        state: { get: async () => undefined, set: async () => undefined },
        jobs: { register: (key: string, fn: () => Promise<unknown>) => void jobs.set(key, fn) },
        finance: { recordEvent: async (e: PluginFinanceEventInput) => (sent.push(e), { id: "x", created: true }) },
      },
      { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : new Proxy(() => undefined, { get: () => noop, apply: () => undefined })) },
    ) as unknown as PluginContext;

    await plugin.definition.setup(ctx);
    expect([...jobs.keys()]).toContain("sync-finance");

    await db.db.execute(
      `INSERT INTO ${NAMESPACE}.tel_calls (company_id, user_id, direction, from_e164, to_e164, call_sid, status, ended_at, duration_s, created_at)
       VALUES ($1, 'unknown', 'inbound', '+27110000000', '+27820000000', 'CAwire', 'completed', '2026-12-02T10:05:00Z', 60, '2026-12-02T10:00:00Z')`,
      [CO],
    );
    await jobs.get("sync-finance")!();
    expect(sent.map((e) => e.idempotencyKey)).toEqual(["tel:call:CAwire"]);
    expect(sent[0]).toMatchObject({ responsibleUserId: null, estimated: true });
  });
});

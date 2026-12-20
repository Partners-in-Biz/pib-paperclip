import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEvent, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import plugin from "../src/worker.js";
import { NAMESPACE } from "../src/namespace.js";
import { startHostDb } from "./helpers/host-db.js";
import { embeddedAvailable } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const available = await embeddedAvailable();
let db: Awaited<ReturnType<typeof startHostDb>>;

// PAR-21593: the worker's own registered `client.projects.updated` watch fills the link copy; sync-finance reads it.
describe.skipIf(!available)("telephony finance events carry the contact's client project", () => {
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

  it("sets projectId for one linked project; two links, no link and no contact leave it unset", async () => {
    const jobs = new Map<string, () => Promise<unknown>>();
    const handlers = new Map<string, (e: PluginEvent) => Promise<void>>();
    const sent: PluginFinanceEventInput[] = [];
    const store = new Map<string, unknown>();
    const noop = vi.fn();
    const ctx = new Proxy(
      {
        db: { ...db.db, namespace: NAMESPACE },
        logger: { info: noop, warn: noop, error: noop, debug: noop },
        config: { get: async () => ({}) },
        state: { get: async (k: { stateKey: string }) => store.get(k.stateKey), set: async (k: { stateKey: string }, v: unknown) => void store.set(k.stateKey, v) },
        events: { on: (name: string, fn: (e: PluginEvent) => Promise<void>) => void handlers.set(name, fn) },
        jobs: { register: (key: string, fn: () => Promise<unknown>) => void jobs.set(key, fn) },
        finance: { recordEvent: async (e: PluginFinanceEventInput) => (sent.push(e), { id: "x", created: true }) },
      },
      { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : new Proxy(() => undefined, { get: () => noop, apply: () => undefined })) },
    ) as unknown as PluginContext;

    await plugin.definition.setup(ctx);
    const watch = [...handlers.entries()].find(([name]) => name.endsWith(".client.projects.updated"));
    expect(watch).toBeDefined();
    const emit = (contact: string, projectIds: string[]) =>
      watch![1]({ companyId: CO, payload: { clientKind: "contact", clientRef: contact, projects: projectIds.map((projectId) => ({ projectId, kind: null })), updatedAt: "2026-12-20T10:00:00Z" } } as unknown as PluginEvent);
    await emit("c-one", ["p-1"]);
    await emit("c-two", ["p-1", "p-2"]);

    const insert = (sid: string, contact: string | null) =>
      db.db.execute(
        `INSERT INTO ${NAMESPACE}.tel_calls (company_id, user_id, direction, from_e164, to_e164, call_sid, status, ended_at, duration_s, created_at, contact_id)
         VALUES ($1, 'u1', 'outbound', '+271****0000', '+278****0000', $2, 'completed', '2026-12-02T10:05:00Z', 60, '2026-12-02T10:00:00Z', $3)`,
        [CO, sid, contact],
      );
    await insert("CAone", "c-one");
    await insert("CAtwo", "c-two");
    await insert("CAnone", "c-unlinked");
    await insert("CAnocontact", null);
    await jobs.get("sync-finance")!();

    const byKey = new Map(sent.map((e) => [e.idempotencyKey, e]));
    expect([...byKey.keys()].sort()).toEqual(["tel:call:CAnocontact", "tel:call:CAnone", "tel:call:CAone", "tel:call:CAtwo"]);
    expect(byKey.get("tel:call:CAone")!.projectId).toBe("p-1");
    for (const k of ["CAtwo", "CAnone", "CAnocontact"]) expect(byKey.get(`tel:call:${k}`)!.projectId ?? null).toBeNull();
  });

  it("holds a call back while its contact's link read fails, then sends it with the project", async () => {
    const jobs = new Map<string, () => Promise<unknown>>();
    const handlers = new Map<string, (e: PluginEvent) => Promise<void>>();
    const sent: PluginFinanceEventInput[] = [];
    const store = new Map<string, unknown>();
    let failReads = false;
    const noop = vi.fn();
    const ctx = new Proxy(
      {
        db: { ...db.db, namespace: NAMESPACE },
        logger: { info: noop, warn: noop, error: noop, debug: noop },
        config: { get: async () => ({}) },
        state: {
          get: async (k: { stateKey: string }) => {
            if (failReads) throw new Error("state down");
            return store.get(k.stateKey);
          },
          set: async (k: { stateKey: string }, v: unknown) => void store.set(k.stateKey, v),
        },
        events: { on: (name: string, fn: (e: PluginEvent) => Promise<void>) => void handlers.set(name, fn) },
        jobs: { register: (key: string, fn: () => Promise<unknown>) => void jobs.set(key, fn) },
        finance: { recordEvent: async (e: PluginFinanceEventInput) => (sent.push(e), { id: "x", created: true }) },
      },
      { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : new Proxy(() => undefined, { get: () => noop, apply: () => undefined })) },
    ) as unknown as PluginContext;

    await plugin.definition.setup(ctx);
    const watch = [...handlers.entries()].find(([name]) => name.endsWith(".client.projects.updated"))!;
    await watch[1]({ companyId: CO, payload: { clientKind: "contact", clientRef: "c-late", projects: [{ projectId: "p-9", kind: null }], updatedAt: "2026-12-20T10:00:00Z" } } as unknown as PluginEvent);
    await db.db.execute(
      `INSERT INTO ${NAMESPACE}.tel_calls (company_id, user_id, direction, from_e164, to_e164, call_sid, status, ended_at, duration_s, created_at, contact_id)
       VALUES ($1, 'u1', 'outbound', '+271****0000', '+278****0000', 'CAlate', 'completed', '2026-12-02T10:05:00Z', 60, '2026-12-02T10:00:00Z', 'c-late')`,
      [CO],
    );
    failReads = true;
    await jobs.get("sync-finance")!();
    expect(sent).toEqual([]);
    failReads = false;
    await jobs.get("sync-finance")!();
    expect(sent.map((e) => [e.idempotencyKey, e.projectId])).toEqual([["tel:call:CAlate", "p-9"]]);
  });
});

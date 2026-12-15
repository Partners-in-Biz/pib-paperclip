/**
 * Member Economics' project-to-client link reader (PAR-20143, plan Q18). A fake state and a fake
 * crm_companies table stand in for the host: no Postgres needed.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { CLIENT_PROJECT_EVENTS, CRM_PLUGIN_ID, registerClientProjectWatch, rememberClientProjects } from "@partnersinbiz/pib-plugin-kit";
import { LINK_LIMITS } from "../src/client-cost.js";
import type { Env } from "../src/env.js";
import { onClientProjectsUpdated, readMemberEconomicsLinks } from "../src/member-economics-links.js";

const CO = "co-1";
const HOUR = 60 * 60_000;
const SAVED = { ...LINK_LIMITS };

function world(rows: Array<{ id: string }>) {
  const store = new Map<string, unknown>();
  const failing = new Set<string>();
  let reads = 0;
  const handlers: Array<{ name: string; fn: (e: unknown) => Promise<void> }> = [];
  const clock = { t: Date.parse("2026-12-15T10:00:00.000Z") };
  const keyOf = (k: { scopeId: string; stateKey: string }) => `${k.scopeId}|${k.stateKey}`;
  const ctx = {
    db: { query: async () => rows },
    state: {
      get: async (k: { scopeId: string; stateKey: string }) => {
        reads++;
        if ([...failing].some((f) => k.stateKey === `client-projects:company:${f}`)) throw new Error("state down");
        return store.get(keyOf(k)) ?? null;
      },
      set: async (k: { scopeId: string; stateKey: string }, v: unknown) => void store.set(keyOf(k), v),
    },
    events: { on: (name: string, fn: (e: unknown) => Promise<void>) => void handlers.push({ name, fn }) },
    logger: { info: () => undefined },
  };
  const env = { ctx, now: () => new Date(clock.t) } as unknown as Env;
  registerClientProjectWatch(ctx as never, { onUpdated: (companyId, payload) => onClientProjectsUpdated(env, companyId, payload) });
  const link = (id: string, projectIds: string[], at = "2026-12-15T09:00:00.000Z") =>
    rememberClientProjects(ctx as never, CO, { clientKind: "company", clientRef: id, projectIds, updatedAt: at });
  const fire = (clientRef: string, projectIds: string[], kind = "company") =>
    Promise.all(handlers.filter((h) => h.name === `plugin.${CRM_PLUGIN_ID}.${CLIENT_PROJECT_EVENTS.updated}`).map((h) => h.fn({ companyId: CO, payload: { clientKind: kind, clientRef, projectIds, updatedAt: "2026-12-15T09:30:00.000Z" } })));
  return { env, clock, link, fire, failing, reads: () => reads, rows };
}

beforeEach(() => {
  Object.assign(LINK_LIMITS, SAVED);
});

describe("member economics link reader", () => {
  it("reads every client's projects into one map", async () => {
    const w = world([{ id: "a" }, { id: "b" }]);
    await w.link("a", ["p1", "p2"]);
    await w.link("b", ["p3"]);
    const r = await readMemberEconomicsLinks(w.env, CO);
    expect(Object.fromEntries(r.map)).toEqual({ p1: "company:a", p2: "company:a", p3: "company:b" });
    expect(r).toMatchObject({ pending: false, stale: false });
  });

  it("is pending while the time budget runs out, then the retry finishes the rest", async () => {
    LINK_LIMITS.batch = 1;
    LINK_LIMITS.budgetMs = -1; // out of budget after the first batch
    const w = world([{ id: "a" }, { id: "b" }, { id: "c" }]);
    for (const id of ["a", "b", "c"]) await w.link(id, [`p-${id}`]);
    const first = await readMemberEconomicsLinks(w.env, CO);
    expect(first.pending).toBe(true);
    expect([...first.map.keys()]).toEqual(["p-a"]);
    LINK_LIMITS.budgetMs = 5_000;
    const second = await readMemberEconomicsLinks(w.env, CO);
    expect(second).toMatchObject({ pending: false, stale: false });
    expect([...second.map.keys()].sort()).toEqual(["p-a", "p-b", "p-c"]);
  });

  it("keeps an empty list for 1 h and drops it on the client's event", async () => {
    const w = world([{ id: "a" }]);
    expect((await readMemberEconomicsLinks(w.env, CO)).map.size).toBe(0);
    await w.link("a", ["p1"]);
    w.clock.t += 59 * 60_000; // inside the hour: the empty list stands (no 60 s empty TTL)
    expect((await readMemberEconomicsLinks(w.env, CO)).map.size).toBe(0);
    await w.fire("a", ["p1"], "contact"); // a contact event is not this client
    expect((await readMemberEconomicsLinks(w.env, CO)).map.size).toBe(0);
    await w.fire("a", ["p1"]);
    expect([...(await readMemberEconomicsLinks(w.env, CO)).map.keys()]).toEqual(["p1"]);
  });

  it("re-reads after the hour", async () => {
    const w = world([{ id: "a" }]);
    expect((await readMemberEconomicsLinks(w.env, CO)).map.size).toBe(0);
    await w.link("a", ["p1"]);
    w.clock.t += HOUR + 1;
    expect([...(await readMemberEconomicsLinks(w.env, CO)).map.keys()]).toEqual(["p1"]);
  });

  it("a read error keeps the last good list (stale) and never turns into no links", async () => {
    const w = world([{ id: "a" }, { id: "b" }]);
    await w.link("a", ["p1"]);
    await w.link("b", ["p2"]);
    await readMemberEconomicsLinks(w.env, CO);
    w.clock.t += HOUR + 1;
    w.failing.add("a");
    const r = await readMemberEconomicsLinks(w.env, CO);
    expect(r.map.get("p1")).toBe("company:a");
    expect(r.map.get("p2")).toBe("company:b");
    expect(r).toMatchObject({ stale: true, pending: false });
    w.failing.delete("a");
    expect(await readMemberEconomicsLinks(w.env, CO)).toMatchObject({ stale: false, pending: false });
  });

  it("a read error on a cold cache stays pending, not empty", async () => {
    const w = world([{ id: "a" }, { id: "b" }]);
    await w.link("a", ["p1"]);
    await w.link("b", ["p2"]);
    w.failing.add("b");
    const r = await readMemberEconomicsLinks(w.env, CO);
    expect(r.pending).toBe(true);
    expect([...r.map.keys()]).toEqual(["p1"]);
    w.failing.clear();
    const again = await readMemberEconomicsLinks(w.env, CO);
    expect(again.pending).toBe(false);
    expect(again.map.get("p2")).toBe("company:b");
  });

  it("reads all 600 clients (no 500 cap)", async () => {
    const rows = Array.from({ length: 600 }, (_, i) => ({ id: `c${String(i).padStart(3, "0")}` }));
    const w = world(rows);
    for (const { id } of rows) await w.link(id, [`p-${id}`]);
    const r = await readMemberEconomicsLinks(w.env, CO);
    expect(r.map.size).toBe(600);
    expect(r.map.get("p-c599")).toBe("company:c599");
    expect(r).toMatchObject({ pending: false, stale: false });
  });

  it("leaves canary clients out of the map", async () => {
    const w = world([{ id: "a" }, { id: "canary-x1a2b" }]);
    await w.link("a", ["p1"]);
    await w.link("canary-x1a2b", ["p-canary"]);
    const before = w.reads();
    const r = await readMemberEconomicsLinks(w.env, CO);
    expect([...r.map.keys()]).toEqual(["p1"]);
    expect(w.reads() - before).toBe(1); // the canary's state is never read
  });
});

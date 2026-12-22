/**
 * The vendor slot (G3, G5; W2-18, PAR-21564) on a real Postgres through the host's SQL rules: the fake vendor goes through
 * `run-source` to stored, normalised candidates with `source_kind: vendor`; an unknown, disabled or cap-0 vendor is refused;
 * `off` and `fixtures` never reach the vendor's network door; every call reserves through `spend.ts`; every fail-closed
 * read has a case where it throws, at each call site. The person-only write is tested on the real route in
 * `server/src/__tests__/prospecting-adapter-setting-real-route.test.ts`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE as NS } from "../../src/namespace.js";
import { RUN_ADAPTERS, runSource, type RunSummary } from "../../src/run-source.js";
import { PROSPECTING_TOOLS } from "../../src/tools.js";
import { setNativeDiscovery } from "../../src/native-discovery.js";
import { setSpendCap } from "../../src/spend.js";
import { clearVendorsForTests, listVendorKeys, registerVendor, VendorError, type VendorTransport } from "../../src/vendors/registry.js";
import { readAdapterSetting, setAdapterSetting } from "../../src/vendors/settings.js";
import { embeddedAvailable, startPg, type PgHarness } from "../helpers/pg.js";
import { createFakeVendor, FAKE_KEY, FAKE_UNIT_CENTS, type FakeVendorOptions } from "./fake.js";

// Before anything registers: the shipped registry is empty (D13, slot only).
const shippedVendors = listVendorKeys();

const available = await embeddedAvailable();
let pg: PgHarness;
const CO = "co-1";
const OTHER = "co-2";
let icpId = "";
let calls = 0;
const transport: VendorTransport = async () => {
  calls++;
  return { status: 200, text: async () => JSON.stringify({ rows: 50 }) };
};

const install = (options: FakeVendorOptions = {}) => {
  clearVendorsForTests();
  registerVendor(createFakeVendor(options));
};
beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  clearVendorsForTests();
  if (available) await pg?.stop();
});
beforeEach(async () => {
  calls = 0;
  install();
  if (!available) return;
  await pg.reset();
  icpId = "icp-1";
  await pg.client.query(`INSERT INTO ${NS}.icps (id, company_id, name, keywords, markets, created_by) VALUES ('icp-1', $1, 'I', '["dentist"]'::jsonb, '["GB"]'::jsonb, 'test')`, [CO]);
});
afterEach(() => vi.restoreAllMocks());

const person = "user:person-1";
const setNative = (mode: "off" | "fixtures" | "live", company = CO) => setNativeDiscovery(pg.ctx, company, person, { mode });
const setVendor = (enabled: boolean, capCents?: number, ctx: PluginContext = pg.ctx) => setAdapterSetting(ctx, CO, person, { adapterKey: FAKE_KEY, enabled, capCents });
/** A company with the vendor on, a run cap of R10, native discovery live and a pilot cap of R100. */
const ready = async () => {
  await setNative("live");
  await setVendor(true, 1_000);
  await setSpendCap(pg.ctx, CO, person, { capCents: 10_000 });
};
const go = (limit = 3, ctx: PluginContext = pg.ctx, adapter = FAKE_KEY as string): Promise<RunSummary> => runSource(ctx, CO, "agent:a1", { icpId, adapter, limit }, { vendorTransport: transport });
const rows = async (sql: string) => (await pg.client.query(sql)).rows as Array<Record<string, unknown>>;
const ledger = () => rows(`SELECT kind, source_key, status, reason, reserved_cents, settled_cents, run_id FROM ${NS}.spend_ledger ORDER BY created_at, id`);
const counter = async () => (await rows(`SELECT cap_cents, spent_cents FROM ${NS}.spend_caps`))[0];
const runRows = () => rows(`SELECT adapter, status, requested, found, error, cap_cents, cost_cents FROM ${NS}.source_runs ORDER BY created_at`);
/** A ctx whose reads matching `match` fail on the nth matching call (default: every call). */
const throwing = (match: RegExp, nth = 1): PluginContext => {
  let seen = 0;
  return { ...pg.ctx, db: { ...pg.ctx.db, query: async (sql: string, params?: unknown[]) => { if (match.test(sql) && ++seen >= nth) throw new Error("forced read failure"); return pg.ctx.db.query(sql, params); } } } as unknown as PluginContext;
};

describe("the slot as shipped", () => {
  it("the production registry is empty and the default stays native: no vendor is runnable, the tool offers none", () => {
    expect(shippedVendors).toEqual([]);
    expect(RUN_ADAPTERS).toEqual(["csv", "agent", "mock"]);
    const runTool = PROSPECTING_TOOLS.find((t) => t.name === "run-source")!;
    const offered = (runTool.parametersSchema as { properties: { adapter: { enum: string[] } } }).properties.adapter.enum;
    expect(offered.some((a) => a.startsWith("provider:"))).toBe(false);
    expect(offered.filter((a) => a.startsWith("native:")).length).toBeGreaterThan(0);
  });
});

describe.skipIf(!available)("refusals: nothing is called, nothing is spent", () => {
  it("an unknown provider:* is refused, and a malformed key is not an adapter at all", async () => {
    await ready();
    const res = await go(3, pg.ctx, "provider:nobody");
    expect(res).toMatchObject({ status: "refused", found: 0, error: expect.stringMatching(/Unknown vendor provider:nobody/) });
    expect(await runRows()).toMatchObject([{ adapter: "provider:nobody", status: "refused" }]);
    await expect(go(3, pg.ctx, "provider:Bad Key!")).rejects.toThrow(/adapter is one of/);
    expect(calls).toBe(0);
    expect(await ledger()).toEqual([]);
  });

  it("a disabled vendor is refused: no setting row, and a row turned off again", async () => {
    await setNative("live");
    await setSpendCap(pg.ctx, CO, person, { capCents: 10_000 });
    expect(await go()).toMatchObject({ status: "refused", error: expect.stringMatching(/is off for this company/) });
    await setVendor(true, 1_000);
    await setVendor(false);
    expect(await go()).toMatchObject({ status: "refused", error: expect.stringMatching(/is off for this company/) });
    // Another company's enabled row does not count.
    await pg.client.query(`INSERT INTO ${NS}.adapter_settings (company_id, adapter_key, enabled, cap_cents, set_by) VALUES ($1, $2, true, 5000, 'user:x')`, [OTHER, FAKE_KEY]);
    expect(await go()).toMatchObject({ status: "refused" });
    expect(calls).toBe(0);
    expect(await ledger()).toEqual([]);
  });

  it("an enabled vendor with a cap of 0 is refused", async () => {
    await setNative("live");
    await setSpendCap(pg.ctx, CO, person, { capCents: 10_000 });
    await setVendor(true);
    expect(await readAdapterSetting(pg.ctx, CO, FAKE_KEY)).toMatchObject({ enabled: true, capCents: 0 });
    expect(await go()).toMatchObject({ status: "refused", error: expect.stringMatching(/cap of 0/) });
    expect(calls).toBe(0);
    expect(await ledger()).toEqual([]);
  });

  it("nativeDiscovery off and fixtures block the vendor's network (G5); no row means off", async () => {
    await setVendor(true, 1_000);
    await setSpendCap(pg.ctx, CO, person, { capCents: 10_000 });
    for (const mode of [null, "off", "fixtures"] as const) {
      if (mode) await setNative(mode);
      expect(await go(), String(mode)).toMatchObject({ status: "refused", error: expect.stringMatching(/Native discovery is (off|fixtures)/) });
    }
    expect(calls).toBe(0);
    expect(await ledger()).toEqual([]);
    expect(await counter()).toMatchObject({ spent_cents: 0 });
  });

  it("the gate is read again on the call itself: a flip to off after the reservation stops the call and gives the money back", async () => {
    await ready();
    install({ beforeFetch: async () => void (await setNative("off")) });
    const res = await go(3);
    expect(res).toMatchObject({ status: "failed", found: 0, error: expect.stringMatching(/Native discovery is off/) });
    expect(calls).toBe(0);
    expect(await ledger()).toMatchObject([{ status: "released", reserved_cents: 3 * FAKE_UNIT_CENTS }]);
    expect(await counter()).toMatchObject({ spent_cents: 0 });
  });

  it("the pilot cap and the run cap refuse before the call, and each leaves a refused ledger row", async () => {
    await setNative("live");
    await setVendor(true, 1_000);
    // No pilot counter row: cap 0.
    expect(await go(3)).toMatchObject({ status: "refused", error: expect.stringMatching(/pilot spend cap/) });
    await setSpendCap(pg.ctx, CO, person, { capCents: 10_000 });
    // 11 rows x R1 = 1100 > the vendor's run cap of 1000.
    expect(await go(11)).toMatchObject({ status: "refused", error: expect.stringMatching(/cap of this run/) });
    expect(calls).toBe(0);
    expect(await ledger()).toMatchObject([{ status: "refused", reason: "pilot_cap" }, { status: "refused", reason: "run_cap" }]);
    expect(await counter()).toMatchObject({ spent_cents: 0 });
  });
});

describe.skipIf(!available)("the conformance run: fake vendor to stored, normalised candidates", () => {
  it("reserves through spend.ts, calls once, settles on the rows returned, and stores source_kind vendor", async () => {
    await ready();
    const res = await go(3);
    expect(res).toMatchObject({ status: "done", adapter: FAKE_KEY, requested: 3, found: 3, error: null });
    expect(calls).toBe(1);
    const stored = await rows(`SELECT email, email_status, status, basis_proposed, provenance FROM ${NS}.candidates ORDER BY email`);
    expect(stored).toHaveLength(3);
    for (const c of stored) {
      expect(c.provenance).toMatchObject({ adapter: FAKE_KEY, source_kind: "vendor", method: "vendor" });
      expect(String((c.provenance as { url: string }).url)).toMatch(/^https:\/\/fake-vendor\.test\//);
      // Normalised: a vendor cannot claim verification or a lawful basis.
      expect(c.email_status).toBe("unknown");
      expect(c.basis_proposed).not.toBe("consent");
    }
    expect(await ledger()).toMatchObject([{ kind: "call", source_key: FAKE_KEY, status: "settled", reserved_cents: 300, settled_cents: 300 }]);
    expect(await counter()).toMatchObject({ cap_cents: 10_000, spent_cents: 300 });
    expect(await runRows()).toMatchObject([{ adapter: FAKE_KEY, status: "done", found: 3, cap_cents: 1_000, cost_cents: 300 }]);
    expect((await ledger())[0]!.run_id).toBe((await rows(`SELECT id FROM ${NS}.source_runs`))[0]!.id);
  });

  it("settles on what came back, not on the reserve", async () => {
    await ready();
    install({ rows: 2 });
    expect(await go(5)).toMatchObject({ status: "done", found: 2 });
    expect(await ledger()).toMatchObject([{ status: "settled", reserved_cents: 500, settled_cents: 200 }]);
    expect(await counter()).toMatchObject({ spent_cents: 200 });
  });

  it("a call that fails after it left is settled at the full reserve; one that never left is released", async () => {
    await ready();
    const failing: VendorTransport = async () => { calls++; throw new Error("socket closed"); };
    expect(await runSource(pg.ctx, CO, "agent:a1", { icpId, adapter: FAKE_KEY, limit: 2 }, { vendorTransport: failing })).toMatchObject({ status: "failed" });
    expect(await ledger()).toMatchObject([{ status: "settled", settled_cents: 200 }]);
    expect(await counter()).toMatchObject({ spent_cents: 200 });
  });

  it("with no transport wired (this release) nothing leaves and the reservation is released", async () => {
    await ready();
    expect(await runSource(pg.ctx, CO, "agent:a1", { icpId, adapter: FAKE_KEY, limit: 2 })).toMatchObject({ status: "failed", error: expect.stringMatching(/No vendor transport/) });
    expect(await ledger()).toMatchObject([{ status: "released" }]);
    expect(await counter()).toMatchObject({ spent_cents: 0 });
  });

  it("the test adapter override cannot stand in for a vendor, and csv, agent and mock still run with no vendor setting", async () => {
    await ready();
    const sneaky = { key: FAKE_KEY, find: async () => { throw new Error("must not run"); } };
    expect(await runSource(pg.ctx, CO, "a", { icpId, adapter: FAKE_KEY, limit: 1 }, { adapter: sneaky as never, vendorTransport: transport })).toMatchObject({ status: "done" });
    expect(await runSource(pg.ctx, CO, "a", { icpId, adapter: "mock", limit: 2 })).toMatchObject({ status: "done", found: 2 });
    expect((await ledger()).filter((l) => l.source_key !== FAKE_KEY)).toEqual([]);
  });
});

describe.skipIf(!available)("every fail-closed read throws: the vendor is not called", () => {
  it.each([
    ["the adapter_settings read (preflight)", /FROM \S+\.adapter_settings/, 1, /could not be read/],
    ["the nativeDiscovery read (preflight)", /FROM \S+\.company_settings/, 1, /nativeDiscovery setting could not be read/],
    ["the run cap read (reserve)", /FROM \S+\.source_runs r WHERE/, 1, /run cap could not be read/],
  ])("%s", async (_name, match, nth, message) => {
    await ready();
    const res = await go(3, throwing(match, nth));
    expect(res.status).toBe("refused");
    expect(res.error).toMatch(message);
    expect(calls).toBe(0);
    expect(await ledger()).toEqual([]);
    expect(await counter()).toMatchObject({ spent_cents: 0 });
  });

  it("the nativeDiscovery read at the vendor's network door (second read): the call is not made and the reservation is released", async () => {
    await ready();
    const res = await go(3, throwing(/FROM \S+\.company_settings/, 2));
    expect(res).toMatchObject({ status: "failed", error: expect.stringMatching(/nativeDiscovery setting could not be read/) });
    expect(calls).toBe(0);
    expect(await ledger()).toMatchObject([{ status: "released" }]);
    expect(await counter()).toMatchObject({ spent_cents: 0 });
  });

  it("the pilot counter write fails: no call, and the unreserved row is not counted", async () => {
    await ready();
    const ctx = { ...pg.ctx, db: { ...pg.ctx.db, execute: async (sql: string, params?: unknown[]) => { if (/UPDATE \S+\.spend_caps/.test(sql)) throw new Error("forced write failure"); return pg.ctx.db.execute(sql, params); } } } as unknown as PluginContext;
    const res = await go(3, ctx);
    expect(res.status).toBe("failed");
    expect(calls).toBe(0);
    expect(await counter()).toMatchObject({ spent_cents: 0 });
  });
});

describe.skipIf(!available)("setAdapterSetting", () => {
  it("stores the actor, keeps the cap when it is left out, and refuses bad input", async () => {
    await setVendor(true, 2_500);
    expect(await setVendor(false)).toMatchObject({ adapterKey: FAKE_KEY, enabled: false, capCents: 2_500, setBy: person });
    await expect(setAdapterSetting(pg.ctx, CO, person, { adapterKey: "apollo", enabled: true })).rejects.toThrow(VendorError);
    await expect(setAdapterSetting(pg.ctx, CO, person, { adapterKey: FAKE_KEY, enabled: "yes" })).rejects.toThrow(/true or false/);
    await expect(setAdapterSetting(pg.ctx, CO, person, { adapterKey: FAKE_KEY, enabled: true, capCents: -1 })).rejects.toThrow(/capCents/);
    await expect(setAdapterSetting(pg.ctx, CO, person, { adapterKey: FAKE_KEY, enabled: true, capCents: 1.5 })).rejects.toThrow(/capCents/);
    await expect(setAdapterSetting(pg.ctx, CO, person, { adapterKey: FAKE_KEY, enabled: true, capCents: 10_000_001 })).rejects.toThrow(/capCents/);
  });

  it("an unregistered vendor cannot be turned on (it can be turned off)", async () => {
    clearVendorsForTests();
    await expect(setVendor(true, 1_000)).rejects.toThrow(/Unknown vendor/);
    expect(await setAdapterSetting(pg.ctx, CO, person, { adapterKey: FAKE_KEY, enabled: false })).toMatchObject({ enabled: false, capCents: 0 });
  });
});

/**
 * The owner settings panel's read (W2-19, PAR-21570) on a real Postgres: one stored value for the spend total and the
 * cap, the age of each terms check, and every read failing on its own, closed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE as NS } from "../src/namespace.js";
import { settingsView } from "../src/settings-view.js";
import { recordManualSpend, setSpendCap } from "../src/spend.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
let pg: PgHarness;
const CO = "co-1";
const RIGHTS = { canEdit: true, canSetCap: true };

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});
beforeEach(async () => {
  if (available) await pg.reset();
});

const throwing = (match: (sql: string, params: unknown[]) => boolean): PluginContext =>
  ({ ...pg.ctx, db: { ...pg.ctx.db, query: async (sql: string, params: unknown[] = []) => { if (match(sql, params)) throw new Error("forced read failure"); return pg.ctx.db.query(sql, params); } } }) as unknown as PluginContext;

(available ? describe : describe.skip)("settingsView", () => {
  it("a new company: off, cap 0, the longest notice window, no vendor turned on", async () => {
    const view = await settingsView(pg.ctx, CO, RIGHTS);
    expect(view).toMatchObject({ canEdit: true, canSetCap: true, nativeDiscovery: { ok: true, value: "off" }, spend: { ok: true, value: { capCents: 0, spentCents: 0 } }, noticeWindowDays: { ok: true, value: view.maxNoticeDays } });
    expect(view.vendors.ok && view.vendors.value.every((v) => !v.enabled && v.capCents === 0)).toBe(true);
    expect(view.policies.ok && view.policies.value.length).toBeGreaterThan(0);
    if (view.policies.ok) {
      for (const p of view.policies.value) expect(p.termsAgeDays === null).toBe(p.termsCheckedOn === null);
    }
  });

  it("the spend total is the counter row's own value, and a stored setting of a missing vendor is still listed", async () => {
    await setSpendCap(pg.ctx, CO, "user:o", { capCents: 95_000 });
    await recordManualSpend(pg.ctx, CO, "user:o", { sourceKey: "native:cipc", amountMinor: 3_000, note: "extract" });
    await pg.client.query(`INSERT INTO ${NS}.adapter_settings (company_id, adapter_key, enabled, cap_cents, set_by) VALUES ($1, 'provider:gone', true, 500, 'user:o')`, [CO]);
    const view = await settingsView(pg.ctx, CO, RIGHTS);
    expect(view.spend).toMatchObject({ ok: true, value: { capCents: 95_000, spentCents: 3_000 } });
    const other = await settingsView(pg.ctx, "co-2", RIGHTS);
    expect(other.spend).toMatchObject({ ok: true, value: { capCents: 0, spentCents: 0 } });
    expect(other.vendors.ok && other.vendors.value.some((v) => v.adapterKey === "provider:gone")).toBe(false);
    expect(view.vendors.ok && view.vendors.value.find((v) => v.adapterKey === "provider:gone")).toEqual({ adapterKey: "provider:gone", name: "provider:gone", installed: false, enabled: true, capCents: 500 });
  });

  it.each([
    ["policies", (sql: string) => sql.includes(".source_policies")],
    ["nativeDiscovery", (sql: string, params: unknown[]) => sql.includes(".company_settings") && String(params[1]).toLowerCase().includes("discovery")],
    ["noticeWindowDays", (sql: string, params: unknown[]) => sql.includes(".company_settings") && String(params[1]).toLowerCase().includes("notice")],
    ["vendors", (sql: string) => sql.includes(".adapter_settings")],
    ["spend", (sql: string) => sql.includes(".spend_caps")],
  ] as const)("a failed read of %s is an error for that part only, never a default", async (name, match) => {
    const view = await settingsView(throwing(match), CO, RIGHTS);
    for (const key of ["policies", "nativeDiscovery", "noticeWindowDays", "vendors", "spend"] as const) {
      expect(view[key], key).toMatchObject(key === name ? { ok: false, error: expect.stringMatching(/could not be read/) } : { ok: true });
      if (key === name) expect(view[key]).not.toHaveProperty("value");
    }
  });
});

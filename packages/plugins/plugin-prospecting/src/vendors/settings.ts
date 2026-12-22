/**
 * Per-company vendor settings (G3, W2-18): `adapter_settings`, one row per company and `provider:*` key. No row is off with
 * a cap of 0. A signed-in person writes them (the worker refuses every agent). `cap_cents` is the most one run of that
 * vendor may spend (it becomes the run's `cap_cents`); the company's pilot counter is checked on top of it.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "../namespace.js";
import { MAX_CAP_CENTS } from "../spend.js";
import { getVendor, isVendorKey, VendorError } from "./registry.js";

export const ADAPTER_SETTING_PERSON_ONLY = "Only a signed-in person can change a vendor setting. An agent cannot.";

export interface AdapterSetting {
  adapterKey: string;
  enabled: boolean;
  capCents: number;
  setBy: string | null;
}

/** One company's setting for one vendor, or null (off). Throws `VendorError` when the read fails: the caller refuses. */
export async function readAdapterSetting(ctx: PluginContext, companyId: string, adapterKey: string): Promise<AdapterSetting | null> {
  let rows: Array<{ enabled: boolean; cap_cents: number; set_by: string }>;
  try {
    rows = await ctx.db.query(`SELECT enabled, cap_cents, set_by FROM ${NAMESPACE}.adapter_settings WHERE company_id = $1 AND adapter_key = $2`, [companyId, adapterKey]);
  } catch (error) {
    throw new VendorError(`The vendor setting could not be read, so no vendor was called: ${error instanceof Error ? error.message : String(error)}`);
  }
  const r = rows[0];
  return r ? { adapterKey, enabled: r.enabled === true, capCents: Number(r.cap_cents), setBy: r.set_by } : null;
}

/** Every stored vendor setting of one company. Throws `VendorError` when the read fails, never a short list. */
export async function listAdapterSettings(ctx: PluginContext, companyId: string): Promise<AdapterSetting[]> {
  let rows: Array<{ adapter_key: string; enabled: boolean; cap_cents: number; set_by: string }>;
  try {
    rows = await ctx.db.query(`SELECT adapter_key, enabled, cap_cents, set_by FROM ${NAMESPACE}.adapter_settings WHERE company_id = $1 ORDER BY adapter_key`, [companyId]);
  } catch (error) {
    throw new VendorError(`The vendor settings could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  return rows.map((r) => ({ adapterKey: r.adapter_key, enabled: r.enabled === true, capCents: Number(r.cap_cents), setBy: r.set_by }));
}

/**
 * Writes one vendor setting (the caller checked that a signed-in person is acting). Turning a vendor ON needs a vendor that
 * is registered; turning one off is allowed for any well-formed key. `capCents` (whole ZAR cents, 0 to R100,000) is kept
 * when left out. Enabled with a cap of 0 is storable and still refused at run time.
 */
export async function setAdapterSetting(ctx: PluginContext, companyId: string, actor: string, input: { adapterKey?: unknown; enabled?: unknown; capCents?: unknown }): Promise<AdapterSetting> {
  if (!isVendorKey(input.adapterKey)) throw new VendorError("adapterKey must be a vendor key such as provider:name.");
  if (typeof input.enabled !== "boolean") throw new VendorError("enabled must be true or false.");
  const capGiven = input.capCents !== undefined && input.capCents !== null;
  if (capGiven && (typeof input.capCents !== "number" || !Number.isInteger(input.capCents) || input.capCents < 0 || input.capCents > MAX_CAP_CENTS)) {
    throw new VendorError(`capCents must be whole ZAR cents from 0 to ${MAX_CAP_CENTS}.`);
  }
  if (input.enabled && !getVendor(input.adapterKey)) throw new VendorError(`Unknown vendor ${input.adapterKey}: nothing is installed under that key, so it cannot be enabled.`);
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.adapter_settings (company_id, adapter_key, enabled, cap_cents, set_by) VALUES ($1, $2, $3, coalesce($4::int, 0), $5)
     ON CONFLICT (company_id, adapter_key) DO UPDATE SET enabled = EXCLUDED.enabled, cap_cents = coalesce($4::int, ${NAMESPACE}.adapter_settings.cap_cents), set_by = EXCLUDED.set_by, set_at = now()`,
    [companyId, input.adapterKey, input.enabled, capGiven ? input.capCents : null, actor],
  );
  const setting = await readAdapterSetting(ctx, companyId, input.adapterKey);
  if (!setting) throw new VendorError("The vendor setting was not saved.");
  return setting;
}

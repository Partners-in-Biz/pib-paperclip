/**
 * The rules of a `provider:*` run (G3 and G5, W2-18). `preflightVendor` decides, before anything is called or reserved, in
 * this order, and every read fails closed (a read that throws is a refusal):
 *   1. the key is a registered vendor (an unknown one is refused);
 *   2. the company's `adapter_settings` row exists, is enabled and has a cap above 0;
 *   3. `nativeDiscovery` is `live` (`off` and `fixtures` never call a vendor, G5).
 * `reserveVendorRun` then reserves `limit` rows of the vendor's unit price through `spend.ts` (pilot counter and the run
 * cap). `vendorSource` wraps the vendor so that its only network door re-reads the gate on every call, and settles the
 * reservation on the rows returned (a call that never left is released; a call that failed after it left is settled at the
 * full reserve, which errs towards over-counting).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { SourceAdapter } from "../adapters/types.js";
import { readNativeDiscovery, type NativeDiscoveryMode } from "../native-discovery.js";
import { grossZarCents, releaseSpend, reserveSpend, settleSpend, SpendError } from "../spend.js";
import { getVendor, VendorError, VendorNotCalledError, type VendorAdapter, type VendorTransport } from "./registry.js";
import { readAdapterSetting } from "./settings.js";

export type VendorPreflight = { ok: true; vendor: VendorAdapter; capCents: number } | { ok: false; refusal: string };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);
const notLive = (mode: NativeDiscoveryMode) => `Native discovery is ${mode} for this company: no vendor was called.`;

export async function preflightVendor(ctx: PluginContext, companyId: string, key: string): Promise<VendorPreflight> {
  const vendor = getVendor(key);
  if (!vendor) return { ok: false, refusal: `Unknown vendor ${key}: nothing is installed under that key; nothing was requested` };
  let setting;
  try {
    setting = await readAdapterSetting(ctx, companyId, key);
  } catch (error) {
    return { ok: false, refusal: `${message(error)}; nothing was requested` };
  }
  if (!setting || !setting.enabled) return { ok: false, refusal: `Vendor ${key} is off for this company: a person has to enable it first; nothing was requested` };
  if (setting.capCents <= 0) return { ok: false, refusal: `Vendor ${key} has a cap of 0 for this company: a person has to set a cap above 0 first; nothing was requested` };
  try {
    const mode = await readNativeDiscovery(ctx, companyId);
    if (mode !== "live") return { ok: false, refusal: `${notLive(mode)} Nothing was requested` };
  } catch (error) {
    return { ok: false, refusal: `${message(error)}; nothing was requested` };
  }
  return { ok: true, vendor, capCents: setting.capCents };
}

export type VendorReservation = { ok: true; ledgerId: string; reservedCents: number } | { ok: false; refusal: string };

/** Reserves before the call. A refusal or a failed read means the vendor is not called. */
export async function reserveVendorRun(ctx: PluginContext, companyId: string, actor: string, runId: string, vendor: VendorAdapter, limit: number): Promise<VendorReservation> {
  try {
    const res = await reserveSpend(ctx, companyId, { sourceKey: vendor.key, price: vendor.unitPrice, units: limit, runId, actor });
    if (res.ok) return { ok: true, ledgerId: res.ledgerId, reservedCents: res.reservedCents };
    return { ok: false, refusal: res.reason === "run_cap" ? `The vendor cap of this run would be passed (${res.reservedCents} cents reserved); nothing was requested` : `The pilot spend cap would be passed (${res.reservedCents} cents reserved); nothing was requested` };
  } catch (error) {
    if (error instanceof SpendError) return { ok: false, refusal: `${error.message}; nothing was requested` };
    throw error;
  }
}

/** The vendor's only way out: every call re-reads the gate (live only) first. A gate that cannot be read refuses. */
export function gatedTransport(ctx: PluginContext, companyId: string, inner: VendorTransport): VendorTransport {
  return async (url, init) => {
    let mode: NativeDiscoveryMode;
    try {
      mode = await readNativeDiscovery(ctx, companyId);
    } catch (error) {
      throw new VendorNotCalledError(message(error));
    }
    if (mode !== "live") throw new VendorNotCalledError(notLive(mode));
    return inner(url, init);
  };
}

/** The default transport: no vendor ships in this release, so nothing can leave. */
export const NO_TRANSPORT: VendorTransport = async () => {
  throw new VendorNotCalledError("No vendor transport is wired in this release.");
};

export function vendorSource(ctx: PluginContext, companyId: string, vendor: VendorAdapter, reservation: { ledgerId: string; reservedCents: number }, transport: VendorTransport): SourceAdapter {
  return {
    key: vendor.key,
    async find(query, limit) {
      let rows;
      try {
        rows = await vendor.find(query, limit, { fetch: gatedTransport(ctx, companyId, transport) });
      } catch (error) {
        if (error instanceof VendorNotCalledError) await releaseSpend(ctx, companyId, reservation.ledgerId);
        else await settleSpend(ctx, companyId, reservation.ledgerId, reservation.reservedCents);
        throw error instanceof VendorError ? error : new VendorError("the vendor failed");
      }
      if (!Array.isArray(rows)) {
        await settleSpend(ctx, companyId, reservation.ledgerId, reservation.reservedCents);
        throw new VendorError("the vendor returned no list");
      }
      await settleSpend(ctx, companyId, reservation.ledgerId, Math.min(reservation.reservedCents, grossZarCents(vendor.unitPrice) * Math.min(rows.length, limit)));
      // The source kind is ours to say, not the vendor's claim (17.11 V2): every vendor row is `vendor`.
      return rows.slice(0, limit).map((row) => (row && typeof row === "object" && row.provenance ? { ...row, provenance: { ...row.provenance, source_kind: "vendor", method: "vendor" } } : row));
    },
  };
}

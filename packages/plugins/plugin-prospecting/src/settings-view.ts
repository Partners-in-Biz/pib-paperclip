/**
 * The data of the owner settings panel (W2-19, PAR-21570): one read for the Campaigns Preferences tab. It writes nothing;
 * every write stays with its own person-only action. Each part is read on its own and fails closed: a part that cannot be
 * read is `{ ok: false }`, never a default (no "off", no cap of 0, no empty list).
 *
 * The spend total and the cap are the two columns of the one pilot counter row (`readPilotCap`), never a sum of the ledger.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { readNativeDiscovery, type NativeDiscoveryMode } from "./native-discovery.js";
import { readNoticeWindowDays } from "./notice-window.js";
import { listSourcePolicies, TERMS_MAX_AGE_DAYS, type EffectivePolicy } from "./policy.js";
import { RETENTION_DAYS } from "./retention.js";
import { readPilotCap, type PilotCap } from "./spend.js";
import { getVendor, listVendorKeys } from "./vendors/registry.js";
import { listAdapterSettings } from "./vendors/settings.js";

export type Part<T> = { ok: true; value: T } | { ok: false; error: string };

export interface VendorView {
  adapterKey: string;
  name: string;
  /** False for a stored setting whose adapter is not installed: it can only be turned off. */
  installed: boolean;
  enabled: boolean;
  capCents: number;
}

export interface SettingsView {
  /** A signed-in person. An agent sees the panel read only; every write action refuses it as well. */
  canEdit: boolean;
  /** The company owner (the spend cap). */
  canSetCap: boolean;
  termsMaxAgeDays: number;
  maxNoticeDays: number;
  policies: Part<EffectivePolicy[]>;
  nativeDiscovery: Part<NativeDiscoveryMode>;
  noticeWindowDays: Part<number>;
  vendors: Part<VendorView[]>;
  spend: Part<PilotCap>;
}

async function part<T>(ctx: PluginContext, companyId: string, name: string, read: () => Promise<T>): Promise<Part<T>> {
  try {
    return { ok: true, value: await read() };
  } catch (error) {
    ctx.logger.warn("Prospecting settings view: a part could not be read", { companyId, part: name, error: error instanceof Error ? error.message : String(error) });
    return { ok: false, error: "This could not be read just now. Reload the page." };
  }
}

async function vendorViews(ctx: PluginContext, companyId: string): Promise<VendorView[]> {
  const stored = await listAdapterSettings(ctx, companyId);
  const keys = [...new Set([...listVendorKeys(), ...stored.map((s) => s.adapterKey)])].sort();
  return keys.map((adapterKey) => {
    const vendor = getVendor(adapterKey);
    const setting = stored.find((s) => s.adapterKey === adapterKey);
    return { adapterKey, name: vendor?.displayName ?? adapterKey, installed: vendor !== undefined, enabled: setting?.enabled ?? false, capCents: setting?.capCents ?? 0 };
  });
}

export async function settingsView(ctx: PluginContext, companyId: string, rights: { canEdit: boolean; canSetCap: boolean }): Promise<SettingsView> {
  const [policies, nativeDiscovery, noticeWindowDays, vendors, spend] = await Promise.all([
    part(ctx, companyId, "policies", () => listSourcePolicies(ctx, companyId)),
    part(ctx, companyId, "nativeDiscovery", () => readNativeDiscovery(ctx, companyId)),
    part(ctx, companyId, "noticeWindowDays", () => readNoticeWindowDays(ctx, companyId)),
    part(ctx, companyId, "vendors", () => vendorViews(ctx, companyId)),
    part(ctx, companyId, "spend", () => readPilotCap(ctx, companyId)),
  ]);
  return { ...rights, termsMaxAgeDays: TERMS_MAX_AGE_DAYS, maxNoticeDays: RETENTION_DAYS, policies, nativeDiscovery, noticeWindowDays, vendors, spend };
}

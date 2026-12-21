/**
 * The per-company `nativeDiscovery` gate (G5, W2-07, PAR-21558; plan PAR-21470 17.11 V8). Prospecting's own gate, the same
 * pattern as the Mailbox dry-run switch of W1-26, not a read of it (a plugin cannot read another plugin's state).
 *
 * - `off` (the default, also when no row exists): the fetcher makes no call, and queued native runs are marked `refused`.
 * - `fixtures`: the fetcher answers from recorded fixtures (`fixtures.ts`) and makes no network call, in every environment.
 * - `live`: the fetcher calls the network through `ctx.http.fetch`, still behind the source policy, robots and the host rate.
 *
 * Stored in `company_settings` (migration 003) under the key `nativeDiscovery`. Only a signed-in person sets it (the worker
 * refuses every agent). A read that fails throws `NativeDiscoveryError`, so the caller refuses: never a silent `live`.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "./namespace.js";

export const NATIVE_DISCOVERY_KEY = "nativeDiscovery";
export const NATIVE_DISCOVERY_MODES = ["off", "fixtures", "live"] as const;
export type NativeDiscoveryMode = (typeof NATIVE_DISCOVERY_MODES)[number];
export const NATIVE_DISCOVERY_PERSON_ONLY = "Only a signed-in person can change native discovery. An agent cannot.";
export const GATE_OFF_REASON = "Native discovery is off for this company: no source was called.";

/** The gate could not be read, or a write was refused. Nothing was fetched or written. */
export class NativeDiscoveryError extends Error {}

const isMode = (value: unknown): value is NativeDiscoveryMode => typeof value === "string" && (NATIVE_DISCOVERY_MODES as readonly string[]).includes(value);

/** The company's mode. No row is `off`. A stored value that is not a mode is `off`. Throws when the read fails. */
export async function readNativeDiscovery(ctx: PluginContext, companyId: string): Promise<NativeDiscoveryMode> {
  let rows: Array<{ value: unknown }>;
  try {
    rows = await ctx.db.query<{ value: unknown }>(`SELECT value FROM ${NAMESPACE}.company_settings WHERE company_id = $1 AND key = $2`, [companyId, NATIVE_DISCOVERY_KEY]);
  } catch (error) {
    throw new NativeDiscoveryError(`The nativeDiscovery setting could not be read, so nothing is fetched: ${error instanceof Error ? error.message : String(error)}`);
  }
  const value = rows[0]?.value;
  return isMode(value) ? value : "off";
}

/** Marks one native run `refused` (queued or running), or every queued native run of the company when no run id is given. */
export async function refuseNativeRuns(ctx: PluginContext, companyId: string, reason: string, runId?: string): Promise<number> {
  const { rowCount } = runId
    ? await ctx.db.execute(
        `UPDATE ${NAMESPACE}.source_runs SET status = 'refused', error = $3, finished_at = now(), lease_until = NULL WHERE company_id = $1 AND id = $2 AND adapter LIKE 'native:%' AND status IN ('queued', 'running')`,
        [companyId, runId, reason],
      )
    : await ctx.db.execute(
        `UPDATE ${NAMESPACE}.source_runs SET status = 'refused', error = $2, finished_at = now(), lease_until = NULL WHERE company_id = $1 AND adapter LIKE 'native:%' AND status = 'queued'`,
        [companyId, reason],
      );
  return rowCount ?? 0;
}

/**
 * Sets the company's mode (a signed-in person only; the worker checks that). `set_by` is the actor. Switching to `off` also
 * marks every queued native run of the company `refused`.
 */
export async function setNativeDiscovery(ctx: PluginContext, companyId: string, actor: string, input: { mode?: unknown }): Promise<{ mode: NativeDiscoveryMode; refusedRuns: number }> {
  if (!isMode(input.mode)) throw new NativeDiscoveryError("mode must be off, fixtures or live.");
  const mode = input.mode;
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.company_settings (company_id, key, value, set_by) VALUES ($1, $2, $3::jsonb, $4)
     ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value, set_by = EXCLUDED.set_by, set_at = now()`,
    [companyId, NATIVE_DISCOVERY_KEY, JSON.stringify(mode), actor],
  );
  const refusedRuns = mode === "off" ? await refuseNativeRuns(ctx, companyId, GATE_OFF_REASON) : 0;
  return { mode, refusedRuns };
}

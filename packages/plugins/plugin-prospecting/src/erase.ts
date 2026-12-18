/**
 * Erasure receiver (stub, W1-11; W1-24 completes it with person-data export and the purge job).
 *
 * On `contact.erase.requested` from the CRM, every candidate with the subject's email is deleted and an email tombstone
 * (sha256 hash only) is kept, so the person is never sourced again. The suppression copy is kept and reported as
 * retained: it is what stops mail to that address. The CRM projection rows go with the CRM's own `contact.deleted`.
 *
 * Prospecting is not in the kit's `ERASURE_PARTICIPANTS`: the CRM's ledger would then wait on a plugin that may be
 * uninstalled. It answers every request it hears all the same.
 */
import { createHash } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { registerEraseReceiver, suppressionEmail, type ContactEraseRequested, type EraseOutcome } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE, PLUGIN_ID } from "./namespace.js";

/** The tombstone hash of an email or a domain: sha256 hex of the trimmed lower-case value. */
export function tombstoneHash(value: string): string {
  return createHash("sha256").update(value.trim().toLowerCase()).digest("hex");
}

export async function eraseCandidates(ctx: PluginContext, companyId: string, request: ContactEraseRequested): Promise<EraseOutcome> {
  const raw = typeof request.subject?.email === "string" ? request.subject.email : "";
  const email = raw ? suppressionEmail(raw) : "";
  if (!email) return { counts: { candidates: 0 } };
  const { rowCount } = await ctx.db.execute(`DELETE FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND lower(email) = $2`, [companyId, email]);
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'email', $2, 'erased') ON CONFLICT (company_id, kind, hash) DO NOTHING`,
    [companyId, tombstoneHash(email)],
  );
  const kept = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${NAMESPACE}.suppressed_addresses WHERE company_id = $1 AND email = $2`, [companyId, email]);
  return {
    counts: { candidates: rowCount },
    retained: (kept[0]?.n ?? 0) > 0 ? [{ what: "suppression", why: "The opt-out or bounce is kept so this address is never emailed or sourced again." }] : [],
  };
}

export function registerProspectingErasure(ctx: PluginContext): void {
  registerEraseReceiver(ctx, { plugin: PLUGIN_ID, erase: (request, companyId) => eraseCandidates(ctx, companyId, request) });
}

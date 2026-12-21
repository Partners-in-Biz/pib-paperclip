/**
 * Erasure receiver (W1-11; the purge job and the exports are in `retention.ts`, W1-24).
 *
 * On `contact.erase.requested` from the CRM, every candidate with the subject's email, or holding it in any column (provenance included), is deleted and an email tombstone
 * (sha256 hash only) is kept, so the person is never sourced again. The suppression copy is kept and reported as
 * retained: it is what stops mail to that address. The CRM projection rows go with the CRM's own `contact.deleted`.
 *
 * Prospecting is not in the kit's `ERASURE_PARTICIPANTS`: the CRM's ledger would then wait on a plugin that may be
 * uninstalled. It answers every request it hears all the same.
 */
import { createHash } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { registerEraseReceiver, suppressionEmail, type ContactEraseRequested, type EraseOutcome } from "@partnersinbiz/pib-plugin-kit";
import { emailHost, FREE_MAIL } from "./client-match.js";
import { NAMESPACE, PLUGIN_ID } from "./namespace.js";

/** The tombstone hash of an email or a domain: sha256 hex of the trimmed lower-case value. */
export function tombstoneHash(value: string): string {
  return createHash("sha256").update(value.trim().toLowerCase()).digest("hex");
}

/**
 * The `person` tombstone of a row with no email (migration 003, 17.12 item 3): sha256 hex of the lower-case name, a tab
 * and the lower-case domain. Null when either part is missing.
 */
export function personHash(name: string | null | undefined, domain: string | null | undefined): string | null {
  const n = typeof name === "string" ? name.trim().replace(/\s+/g, " ").toLowerCase() : "";
  const d = typeof domain === "string" ? domain.trim().toLowerCase() : "";
  return n && d ? createHash("sha256").update(`${n}\t${d}`).digest("hex") : null;
}

/** The tombstone a pool row leaves when it goes: its email hash, or with no email its person hash. Null when it has neither. */
export function rowTombstone(row: { email: string | null; person_name?: string | null; org_domain?: string | null }): { kind: "email" | "person"; hash: string } | null {
  if (row.email) return { kind: "email", hash: tombstoneHash(row.email) };
  const hash = personHash(row.person_name, row.org_domain);
  return hash ? { kind: "person", hash } : null;
}

/** The subject's name, when a request carries one (not in the kit type yet; read defensively). */
export function subjectName(subject: unknown): string | null {
  const name = subject && typeof subject === "object" ? (subject as Record<string, unknown>).name : null;
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 200) : null;
}

/**
 * A POSIX regex that matches the address only as a whole token: the characters either side are not address characters
 * (a full stop that ends a sentence is allowed after it). The address is escaped first. Pure.
 */
export function addressTokenPattern(email: string): string {
  const escaped = email.replace(/[\\^$.*+?()[\]{}|-]/g, "\\$&");
  return `(^|[^a-z0-9._%+-])${escaped}($|[^a-z0-9._%+-]|[.]($|[^a-z0-9_%+-]))`;
}

/**
 * Null-email rows (migration 003, 17.12 item 3) are found by the email's domain: every row with no email at that domain
 * goes (they are unpromoted pool rows, so deleting a colleague's row only means it may be found again). A free-mail
 * domain names no company, so it matches none. With a name in the request, that person also gets a `person` tombstone.
 */
export async function eraseCandidates(ctx: PluginContext, companyId: string, request: ContactEraseRequested): Promise<EraseOutcome> {
  const raw = typeof request.subject?.email === "string" ? request.subject.email : "";
  const email = raw ? suppressionEmail(raw) : "";
  if (!email) return { counts: { candidates: 0 } };
  // The address as a whole token anywhere in the row (provenance included): `j@x.test` must not take `raj@x.test` with it.
  const { rowCount: byEmail } = await ctx.db.execute(`DELETE FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND (lower(email) = $2 OR lower(candidates::text) ~ $3)`, [companyId, email, addressTokenPattern(email)]);
  const domain = emailHost(email);
  let byDomain = 0;
  if (domain && !FREE_MAIL.has(domain)) {
    byDomain = (await ctx.db.execute(`DELETE FROM ${NAMESPACE}.candidates WHERE company_id = $1 AND email IS NULL AND org_domain = $2`, [companyId, domain])).rowCount;
  }
  const rowCount = byEmail + byDomain;
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'email', $2, 'erased') ON CONFLICT (company_id, kind, hash) DO NOTHING`,
    [companyId, tombstoneHash(email)],
  );
  const person = domain ? personHash(subjectName(request.subject), domain) : null;
  if (person) {
    await ctx.db.execute(
      `INSERT INTO ${NAMESPACE}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'person', $2, 'erased') ON CONFLICT (company_id, kind, hash) DO NOTHING`,
      [companyId, person],
    );
  }
  const kept = await ctx.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${NAMESPACE}.suppressed_addresses WHERE company_id = $1 AND email = $2`, [companyId, email]);
  return {
    counts: { candidates: rowCount },
    retained: (kept[0]?.n ?? 0) > 0 ? [{ what: "suppression", why: "The opt-out or bounce is kept so this address is never emailed or sourced again." }] : [],
  };
}

export function registerProspectingErasure(ctx: PluginContext): void {
  registerEraseReceiver(ctx, { plugin: PLUGIN_ID, erase: (request, companyId) => eraseCandidates(ctx, companyId, request) });
}

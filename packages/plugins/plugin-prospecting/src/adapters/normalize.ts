/**
 * The one door every adapter row goes through before it is stored (S7, B4). An adapter's output is untrusted: its text is
 * kept as inert data (control characters and invisible direction marks dropped, length capped, HTML left as plain text and
 * never interpreted), and its claims (country, entity type, basis) are only claims.
 *
 * - A row without an http(s) provenance URL is refused: we must be able to say where a person came from (POPIA).
 * - `basis_proposed` is always `none` here. An adapter cannot propose a basis, and it can never be `consent` (B4): the
 *   legal gate (W1-06) takes consent only from a Campaigns consent row with evidence. The filter chain (W1-18) may propose
 *   a basis from the rules; nothing an adapter says is read.
 * - An address that would need cleaning is refused, not repaired: dropping a character could make it someone else's.
 * - No email at all (migration 003, D12): only a `native:*` row, and only with a person name and a valid org domain (the
 *   `candidates_person_key` CHECK). The pool holds names and company data, never a guessed address. Every other
 *   adapter still needs an address.
 * - Provenance keeps `source_kind`, `method` and `collected_at` when the row gives them (17.11 V2), as short tokens and
 *   an ISO time; anything else in the row's provenance is dropped.
 */
import { isNativeAdapter, type AdapterKey } from "./types.js";

export const MAX_EMAIL = 254;
export const MAX_URL = 2000;
export const FIELD_MAX = { personName: 200, title: 200, orgName: 200, orgDomain: 253, orgSize: 50, industry: 200 } as const;

/**
 * Controls (Cc), every format character (Cf: zero-width, bidi marks and overrides, soft hyphen, BOM, the invisible
 * "tag" block U+E0000-E007F, U+061C), line and paragraph separators (Zl, Zp), and variation selectors (U+180B-180F,
 * U+FE00-FE0F, U+E0100-E01EF), which can carry hidden data. Visible text is left alone.
 */
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u180b-\u180f\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;
const HAS_CONTROL = new RegExp(CONTROL.source, "u");
const EMAIL = /^[A-Za-z0-9.!#$%&*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const TOKEN = /^[a-z][a-z0-9_-]{0,39}$/;
const COUNTRY = /^[A-Z]{2}$/;
const ENTITY_TYPE = ["company", "sole_trader", "unknown"] as const;

export type SkipReason = "invalid_row" | "invalid_email" | "no_person_key" | "no_provenance_url" | "duplicate";

export interface Provenance { adapter: AdapterKey; url: string; retrievedAt: string; source_kind?: string; method?: string; collected_at?: string }

export interface NormalizedCandidate {
  personName: string | null;
  title: string | null;
  /** Null only for a `native:*` row with a person name and an org domain. */
  email: string | null;
  emailStatus: "unknown";
  orgName: string | null;
  orgDomain: string | null;
  orgSize: string | null;
  industry: string | null;
  country: string | null;
  entityType: (typeof ENTITY_TYPE)[number];
  basisProposed: "none";
  provenance: Provenance;
}

/** Text as data: controls out (a run of them becomes one space), whitespace collapsed, capped. Never throws. */
export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  // Cut by code point so the cap never leaves half an emoji (a lone surrogate).
  const v = Array.from(value.replace(CONTROL, " ").replace(/\s+/g, " ").trim()).slice(0, max).join("").trim();
  return v || null;
}

function cleanEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!v || v.length > MAX_EMAIL || HAS_CONTROL.test(v) || !EMAIL.test(v)) return null;
  return v.toLowerCase();
}

function cleanUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!v || v.length > MAX_URL || HAS_CONTROL.test(v) || /\s/.test(v)) return null;
  try {
    const url = new URL(v);
    // No credentials in the address: it is shown to the person later ("where we found you").
    if (url.username || url.password) return null;
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname ? url.toString().slice(0, MAX_URL) : null;
  } catch {
    return null;
  }
}

const token = (value: unknown): string | undefined => {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return TOKEN.test(v) ? v : undefined;
};

const isoTime = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length > 40) return undefined;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
};

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T => {
  const v = typeof value === "string" ? value.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
  return (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
};

/** `row` is whatever the adapter returned. The adapter key and the time come from the run, not from the row. */
export function normalizeCandidate(row: unknown, adapter: AdapterKey, retrievedAt: string): { candidate: NormalizedCandidate } | { skip: SkipReason } {
  if (!row || typeof row !== "object" || Array.isArray(row)) return { skip: "invalid_row" };
  const r = row as Record<string, unknown>;
  const personName = cleanText(r.personName, FIELD_MAX.personName);
  const orgDomain = cleanText(typeof r.orgDomain === "string" ? r.orgDomain.toLowerCase() : null, FIELD_MAX.orgDomain);
  const noEmail = r.email === null || r.email === undefined || (typeof r.email === "string" && r.email.trim() === "");
  const email = noEmail ? null : cleanEmail(r.email);
  if (!email) {
    // A given address that fails the check is refused, never dropped to null: that would hide a bad row as a native one.
    if (!noEmail || !isNativeAdapter(adapter)) return { skip: "invalid_email" };
    if (!personName || !orgDomain || !DOMAIN.test(orgDomain)) return { skip: "no_person_key" };
  }
  const prov = r.provenance && typeof r.provenance === "object" ? (r.provenance as Record<string, unknown>) : {};
  const url = cleanUrl(prov.url);
  if (!url) return { skip: "no_provenance_url" };
  const provenance: Provenance = { adapter, url, retrievedAt };
  const sourceKind = token(prov.source_kind ?? prov.sourceKind);
  const method = token(prov.method);
  const collectedAt = isoTime(prov.collected_at ?? prov.collectedAt);
  if (sourceKind) provenance.source_kind = sourceKind;
  if (method) provenance.method = method;
  if (collectedAt) provenance.collected_at = collectedAt;
  const country = typeof r.country === "string" ? r.country.trim().toUpperCase() : "";
  return {
    candidate: {
      personName,
      title: cleanText(r.title, FIELD_MAX.title),
      email,
      // Verification is ours to do (the verifier step), not a claim a source can make: stored as unknown.
      emailStatus: "unknown",
      orgName: cleanText(r.orgName, FIELD_MAX.orgName),
      orgDomain,
      orgSize: cleanText(r.orgSize, FIELD_MAX.orgSize),
      industry: cleanText(r.industry, FIELD_MAX.industry),
      country: COUNTRY.test(country) ? country : null,
      entityType: pick(r.entityType, ENTITY_TYPE, "unknown"),
      basisProposed: "none",
      provenance,
    },
  };
}

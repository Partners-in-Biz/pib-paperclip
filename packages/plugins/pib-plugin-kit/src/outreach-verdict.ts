/**
 * The legal verdict for one cold email contact (plan PAR-20807 rev 3, section 7; W1-06; B4, S8).
 *
 * Pure: no database, no clock. Campaigns (`outreach-rules.ts`) reads the rows and calls this; Prospecting (W1-18) calls it
 * with the same inputs, so both answer the same way.
 *
 * Trust rules:
 * - CONSENT STORE (S8): the one consent store the gate trusts is Campaigns `channel_consents`. The caller passes the row it
 *   found there as `consent`. CRM `consent_records` is NOT read by this verdict and nothing here syncs into it.
 * - `consent` counts only from such a row: channel `email`, `granted`, basis `consent`, source `form` or `reply`, evidence
 *   present (B4). A claimed `lawful_basis=consent`, or a row from `import`/`manual`/`api`, is a claim, not consent.
 * - Country, entity type and basis from adapters and CRM `custom.*` are claims an agent can write. Any ZA signal (a `.za`
 *   address or company domain, a +27 phone, company country ZA) forces ZA rules whatever country was declared (B4).
 * - A claimed `legitimate_interest` is accepted only where the regime does not need consent, and never in a blocked country.
 * - The customer route (POPIA s69(3)) is a legal verdict only: it never opens a blocked country, and client exclusion
 *   (W1-23) is a separate rule in Campaigns.
 */

export const OUTREACH_REGIMES = ["consent_required", "corporate_only", "opt_out", "blocked"] as const;
export type OutreachRegime = (typeof OUTREACH_REGIMES)[number];

/** Why a contact does not pass. `no_basis`: the regime needs a basis and none is recorded. */
export type OutreachReason = "no_basis" | "country_blocked" | "unknown_country" | "needs_consent";

/** The basis that let a contact through. */
export type OutreachBasis = "consent" | "existing_customer" | "legitimate_interest";

export type OutreachEntityType = "company" | "sole_trader" | "unknown";

/** A row of Campaigns `channel_consents`, as read by the caller for this address and sender. */
export interface EmailConsentRow {
  channel: string;
  granted: boolean;
  basis: string | null;
  source: string | null;
  evidence: string | null;
}

export interface OutreachVerdictInput {
  /** The country the contact is declared in (a claim). */
  country: string | null;
  /** `company`, `sole_trader` or `unknown` (a claim). Anything else counts as unknown. */
  entityType: string | null;
  /** The `lawful_basis` the contact claims (a claim). Only `legitimate_interest` is read, and never as consent. */
  claimedBasis: string | null;
  /** The contact's email addresses and phones, for the ZA signal. */
  emails: readonly string[];
  phones: readonly string[];
  /** Domain and country of the CRM company the contact works at, when known. */
  companyDomain?: string | null;
  companyCountry?: string | null;
  /** The Campaigns `channel_consents` row for this address and sender, or null. The only source of consent. */
  consent: EmailConsentRow | null;
  /** The contact is an existing customer (lifecycle `customer`). The s69(3) route; a legal verdict only. */
  existingCustomer: boolean;
  /** The owner's rows from `outreach_rules`, by country; they override the defaults. */
  overrides?: Readonly<Record<string, OutreachRegime>>;
}

export interface OutreachVerdict {
  allowed: boolean;
  /** Null when allowed. */
  reason: OutreachReason | null;
  /** The basis that let the contact through; null when refused. */
  basis: OutreachBasis | null;
  /** The country the rules were taken from (ZA when a ZA signal won), null when unknown. */
  country: string | null;
  regime: OutreachRegime;
  /** A ZA signal replaced a different declared country, or filled in a missing one. */
  zaOverride: boolean;
}

/** Code defaults. The table `outreach_rules` holds only the owner's overrides (note 6). */
export const DEFAULT_REGIME_BY_COUNTRY: Readonly<Record<string, OutreachRegime>> = Object.freeze({
  ZA: "consent_required",
  GB: "corporate_only",
  US: "opt_out",
  DE: "blocked",
  AT: "blocked",
  CH: "blocked",
});

// Every other EU country, and every country with no rule, is blocked until the owner adds a row (unknown = blocked).

/** Never loosened by an owner row: electronic marketing needs prior express consent, B2B included (UWG s7(2) no. 2). */
export const HARD_BLOCKED_COUNTRIES: ReadonlySet<string> = new Set(["DE", "AT", "CH"]);

const REGIME_STRICTNESS: Record<OutreachRegime, number> = { blocked: 3, consent_required: 2, corporate_only: 1, opt_out: 0 };

/** True when `to` lets more people be emailed than `from` (a loosening: only the owner's yes on a Cockpit card applies it, S5). */
export function isLooserRegime(from: OutreachRegime, to: OutreachRegime): boolean {
  return REGIME_STRICTNESS[to] < REGIME_STRICTNESS[from];
}

/**
 * Campaigns -> Cockpit: an owner asked to loosen an outreach rule or the email gate (W1-10, S5). The change waits as a
 * `pending` row in Campaigns `outreach_audit`; the Cockpit opens one owner card per `auditId` with the effect
 * `OUTREACH_LOOSEN_EFFECT`, and only a yes applies it. Values are enums and a country code, so the card is built from
 * them, never from free text.
 */
export const OUTREACH_LOOSEN_EVENT = "outreach.loosen.requested";
/** The ask effect Campaigns registers. Internal: an agent's `ask-owner` may not name it. */
export const OUTREACH_LOOSEN_EFFECT = "campaigns.outreach-loosen";
export const OUTREACH_AUDIT_ID = /^oa_[a-f0-9]{24}$/;
export const EMAIL_GATE_VALUES = ["off", "warn", "enforce"] as const;

export type OutreachLoosenRequest =
  | { companyId: string; auditId: string; kind: "rule"; country: string; from: OutreachRegime; to: OutreachRegime; requestedByUserId: string; requestedAt: string }
  | { companyId: string; auditId: string; kind: "gate"; from: (typeof EMAIL_GATE_VALUES)[number]; to: (typeof EMAIL_GATE_VALUES)[number]; requestedByUserId: string; requestedAt: string };

/** The payload as a request, or null when any field is missing or not one of the allowed values. */
export function parseOutreachLoosenRequest(payload: unknown): OutreachLoosenRequest | null {
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  if (!p || typeof p.companyId !== "string" || !p.companyId || typeof p.auditId !== "string" || !OUTREACH_AUDIT_ID.test(p.auditId)) return null;
  if (typeof p.requestedByUserId !== "string" || !p.requestedByUserId || typeof p.requestedAt !== "string") return null;
  const base = { companyId: p.companyId, auditId: p.auditId, requestedByUserId: p.requestedByUserId, requestedAt: p.requestedAt };
  const regimes = OUTREACH_REGIMES as readonly unknown[];
  const gates = EMAIL_GATE_VALUES as readonly unknown[];
  if (p.kind === "rule" && typeof p.country === "string" && /^[A-Z]{2}$/.test(p.country) && regimes.includes(p.from) && regimes.includes(p.to)) {
    return { ...base, kind: "rule", country: p.country, from: p.from as OutreachRegime, to: p.to as OutreachRegime };
  }
  if (p.kind === "gate" && gates.includes(p.from) && gates.includes(p.to)) {
    return { ...base, kind: "gate", from: p.from as (typeof EMAIL_GATE_VALUES)[number], to: p.to as (typeof EMAIL_GATE_VALUES)[number] };
  }
  return null;
}

/** The regime for a country: owner row, else the code default, else blocked (EU and every country with no rule). */
export function regimeFor(country: string | null, overrides?: Readonly<Record<string, OutreachRegime>>): OutreachRegime {
  if (!country) return "blocked";
  const c = country.toUpperCase();
  const base = DEFAULT_REGIME_BY_COUNTRY[c] ?? "blocked";
  const owner = overrides?.[c];
  if (!owner || !(OUTREACH_REGIMES as readonly string[]).includes(owner)) return base;
  // An owner row can never open DE/AT/CH; it may tighten them (to blocked, which they already are).
  if (HARD_BLOCKED_COUNTRIES.has(c) && REGIME_STRICTNESS[owner] < REGIME_STRICTNESS[base]) return base;
  return owner;
}

const normCountry = (value: string | null | undefined): string | null => {
  const v = (value ?? "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(v) ? v : null;
};

const isZaDomain = (domain: string | null | undefined): boolean => {
  const d = (domain ?? "").trim().toLowerCase().replace(/\.+$/, "");
  return d === "za" || d.endsWith(".za");
};

const emailDomain = (email: string): string => {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1) : "";
};

const isZaPhone = (phone: string): boolean => {
  const p = phone.trim().replace(/[\s().-]/g, "");
  return p.startsWith("+27") || p.startsWith("0027");
};

/** Any sign that this contact is in South Africa, whatever country was declared. */
export function hasZaSignal(input: Pick<OutreachVerdictInput, "emails" | "phones" | "companyDomain" | "companyCountry">): boolean {
  return (
    input.emails.some((email) => isZaDomain(emailDomain(email))) ||
    isZaDomain(input.companyDomain) ||
    input.phones.some(isZaPhone) ||
    normCountry(input.companyCountry) === "ZA"
  );
}

/** Consent, and only consent from the store: a granted email row from a form or a reply, with evidence (B4). */
export function isValidEmailConsent(row: EmailConsentRow | null | undefined): boolean {
  if (!row) return false;
  return (
    row.channel === "email" &&
    row.granted === true &&
    row.basis === "consent" &&
    (row.source === "form" || row.source === "reply") &&
    typeof row.evidence === "string" &&
    row.evidence.trim().length > 0
  );
}

const entityOf = (value: string | null): OutreachEntityType => {
  const v = (value ?? "").trim().toLowerCase();
  return v === "company" || v === "sole_trader" ? v : "unknown";
};

export function outreachVerdict(input: OutreachVerdictInput): OutreachVerdict {
  const declared = normCountry(input.country);
  const za = hasZaSignal(input);
  const country = za ? "ZA" : declared;
  const zaOverride = za && declared !== "ZA";
  if (!country) return { allowed: false, reason: "unknown_country", basis: null, country: null, regime: "blocked", zaOverride: false };

  const regime = regimeFor(country, input.overrides);
  const refuse = (reason: OutreachReason): OutreachVerdict => ({ allowed: false, reason, basis: null, country, regime, zaOverride });
  const allow = (basis: OutreachBasis): OutreachVerdict => ({ allowed: true, reason: null, basis, country, regime, zaOverride });

  // No basis opens a blocked country, consent included: the owner has to change the rule first.
  if (regime === "blocked") return refuse("country_blocked");

  const consented = isValidEmailConsent(input.consent);
  if (regime === "consent_required") {
    if (consented) return allow("consent");
    if (input.existingCustomer) return allow("existing_customer");
    return refuse("needs_consent");
  }

  if (regime === "corporate_only" && entityOf(input.entityType) !== "company") {
    // Sole traders, partnerships and unknown entities are treated as individuals (PECR): consent or the customer route.
    if (consented) return allow("consent");
    if (input.existingCustomer) return allow("existing_customer");
    return refuse("needs_consent");
  }

  // opt_out, or corporate_only for a company: a basis must exist. A claim of legitimate interest is enough here only.
  if (consented) return allow("consent");
  if (input.existingCustomer) return allow("existing_customer");
  if ((input.claimedBasis ?? "").trim().toLowerCase() === "legitimate_interest") return allow("legitimate_interest");
  return refuse("no_basis");
}

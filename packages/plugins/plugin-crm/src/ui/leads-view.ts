/**
 * Pure helpers for the lead forms card (no React, no host): what a form says
 * about itself in a line, and its status wording. Tested without a browser.
 */

export type LeadFormStatus = "active" | "paused" | "revoked";

export interface LeadFormView {
  id: string;
  label: string;
  status: LeadFormStatus;
  canary: boolean;
  key: string;
  site: string | null;
  ownedBy: "client" | "us";
  /** `signup` is a client-scoped product signup source: signed server calls, no browser snippet. */
  intake?: string;
  accepted: number;
  rejected: number;
  lastLeadAt: string | null;
  serverSecret: { set: boolean; keyId?: string };
  consentText: string | null;
  privacyUrl: string | null;
  turnstile: boolean;
  previousKeyValidUntil: string | null;
  warnings?: string[];
  embed: { snippet: string; curl: string; signedCurl: string | null; steps: string[]; endpoint: string; example: string } | null;
  embedNote?: string;
}

/** The result of making a form: the form, and a signing secret that is shown once. */
export interface CreatedLeadForm {
  created: boolean;
  source: LeadFormView;
  serverSecret?: string;
  serverSecretNote?: string;
  note?: string;
}

export const FORM_STATUS_LABEL: Record<LeadFormStatus, string> = { active: "Taking leads", paused: "Paused", revoked: "Switched off" };

export function formStatusTone(status: LeadFormStatus): "ok" | "warn" | "neutral" {
  return status === "active" ? "ok" : status === "paused" ? "warn" : "neutral";
}

/** "3 leads, the last 2 days ago" / "No lead yet". `when` is how the page words a time (kept out of here so this stays pure). */
export function leadsLine(form: Pick<LeadFormView, "accepted" | "lastLeadAt">, when: (at: string | null) => string | null): string {
  if (form.accepted <= 0) return "No lead yet";
  const last = when(form.lastLeadAt);
  return `${form.accepted} ${form.accepted === 1 ? "lead" : "leads"}${last ? `, the last ${last}` : ""}`;
}

/** The facts under a form's name, in one line. */
export function formFacts(form: LeadFormView, when: (at: string | null) => string | null): string {
  return [
    leadsLine(form, when),
    form.rejected > 0 ? `${form.rejected} refused (spam or a bad address)` : null,
    form.turnstile ? "Turnstile check on" : null,
    form.serverSecret.set ? `server secret ${form.serverSecret.keyId ?? "set"}` : null,
    form.site ? form.site.replace(/^https?:\/\//, "") : null,
  ].filter((part): part is string => Boolean(part)).join(" · ");
}

/** Whether a form can be changed (a form switched off for good cannot). */
export function formEditable(form: Pick<LeadFormView, "status">): boolean {
  return form.status !== "revoked";
}

/** A form lead's contact details in one line (email and phone), for the client's page. */
export function leadReach(lead: { email?: string | null; phone?: string | null }): string {
  return [lead.email, lead.phone].filter((part): part is string => Boolean(part)).join(" · ");
}

/** Where a form lead came from, in one line: the campaign tags, the page, and whether they ticked the marketing box. */
export function leadOrigin(meta: { sourceLabel?: string; attribution?: Record<string, string | null>; consent?: boolean } | null | undefined): string {
  if (!meta) return "";
  const a = meta.attribution ?? {};
  const tags = [a.utmSource, a.utmMedium, a.utmCampaign].filter((part): part is string => Boolean(part));
  const page = a.pageUrl ? a.pageUrl.replace(/^https?:\/\/(www\.)?/, "") : null;
  return [meta.sourceLabel, tags.length ? `via ${tags.join(" / ")}` : null, page ? `on ${page}` : null, meta.consent === true ? "marketing email ticked" : meta.consent === false ? "marketing email not ticked" : null]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
}

/** Whether a source is a product signup intake (signed server calls only; it never has a browser snippet). */
export function isSignupSource(form: Pick<LeadFormView, "intake">): boolean {
  return form.intake === "signup";
}

export const OUTCOME_LABEL: Record<string, string> = { new: "New", contacted: "Contacted", qualified: "Qualified", won: "Won", lost: "Lost" };

export interface ProductSignupLeadMeta {
  attribution?: Record<string, string | null>;
  signup?: { plan?: string | null; referralCode?: string | null } | null;
  verified?: { keyId?: string | null } | null;
}

/** A product signup row's attribution, in lines: where it came from, the referral code, the plan, the result and the signature badge. */
export function signupDetails(
  lead: { meta?: ProductSignupLeadMeta | null; outcome?: string | null; valueMinor?: number | null; valueCurrency?: string | null },
  money: (minor: number, currency: string) => string,
): { origin: string; referralCode: string | null; plan: string | null; result: string | null; verified: string | null } {
  const a = lead.meta?.attribution ?? {};
  const tags = [a.utmSource, a.utmMedium, a.utmCampaign].filter((part): part is string => Boolean(part));
  const landing = a.landingUrl ? a.landingUrl.replace(/^https?:\/\/(www\.)?/, "") : null;
  const origin = [tags.length ? `via ${tags.join(" / ")}` : null, landing ? `landed on ${landing}` : null, a.referrer ? `from ${a.referrer.replace(/^https?:\/\/(www\.)?/, "")}` : null]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const outcome = lead.outcome && lead.outcome !== "new" ? OUTCOME_LABEL[lead.outcome] ?? lead.outcome : null;
  const value = lead.valueMinor != null && lead.valueCurrency ? money(lead.valueMinor, lead.valueCurrency) : null;
  const keyId = lead.meta?.verified?.keyId;
  return {
    origin,
    referralCode: lead.meta?.signup?.referralCode || null,
    plan: lead.meta?.signup?.plan || null,
    result: [outcome, value].filter((part): part is string => Boolean(part)).join(" · ") || null,
    verified: keyId ? `Verified (${keyId})` : null,
  };
}

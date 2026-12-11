import type { PlanningCanvasSession, PlanningCanvasSessionAttendee } from "@paperclipai/shared";

export interface CrmCompanyOption {
  id: string;
  name: string;
  domain?: string | null;
}

export interface CrmContactOption {
  id: string;
  name: string;
  emails: string[];
}

export interface CrmLinkOption {
  contactId: string;
  accountId: string;
}

const CONSUMER_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "yahoo.co.uk",
  "yahoo.co.za",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "zoho.com",
  "gmx.com",
  "mail.com",
  "webmail.co.za",
  "mweb.co.za",
  "telkomsa.net",
  "vodamail.co.za",
]);

export function extractEmailDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return null;
  return trimmed.slice(at + 1);
}

export function isBusinessEmailDomain(domain: string | null): domain is string {
  return Boolean(domain && domain.includes(".") && !CONSUMER_EMAIL_DOMAINS.has(domain));
}

export function suggestCompanyNameFromDomain(domain: string): string {
  const clean = domain.replace(/^www\./i, "");
  const label = clean.split(".")[0] ?? clean;
  return label
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function normalizeDomainHost(domain: string | null | undefined): string {
  if (!domain) return "";
  return domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "");
}

export interface GuestCrmSuggestions {
  suggestedContact: CrmContactOption | null;
  suggestedCompany: CrmCompanyOption | null;
  businessDomain: string | null;
}

/**
 * Matches a guest attendee's email against CRM contacts (exact email match)
 * and companies (either via the matched contact's existing company link or by
 * business email domain, ignoring free webmail providers).
 */
export function matchGuestToCrm(
  guestEmail: string | null | undefined,
  contacts: CrmContactOption[],
  companies: CrmCompanyOption[],
  links: CrmLinkOption[] = [],
): GuestCrmSuggestions {
  const email = guestEmail?.trim().toLowerCase() ?? "";
  const domain = extractEmailDomain(email);
  const businessDomain = isBusinessEmailDomain(domain) ? domain : null;

  const suggestedContact =
    email
      ? contacts.find((c) => c.emails.some((e) => e.trim().toLowerCase() === email)) ?? null
      : null;

  let suggestedCompany: CrmCompanyOption | null = null;
  if (suggestedContact) {
    const linked = links.find((l) => l.contactId === suggestedContact.id);
    if (linked) {
      suggestedCompany = companies.find((co) => co.id === linked.accountId) ?? null;
    }
  }
  if (!suggestedCompany && businessDomain) {
    suggestedCompany =
      companies.find((co) => normalizeDomainHost(co.domain) === businessDomain) ?? null;
  }

  return { suggestedContact, suggestedCompany, businessDomain };
}

/** Builds a factual CRM meeting activity summary linking back to the canvas session and recordings. */
export function buildSessionCrmActivityBody(input: {
  boardTitle: string;
  session: PlanningCanvasSession;
  guest: PlanningCanvasSessionAttendee;
  origin: string;
}): string {
  const { boardTitle, session, guest, origin } = input;
  const started = new Date(session.startedAt).toLocaleString();
  const guestList = session.attendees
    .filter((a) => a.kind === "guest")
    .map((a) => `${a.guestName ?? "Guest"}${a.guestEmail ? ` <${a.guestEmail}>` : ""}`)
    .join(", ");

  const lines = [
    `Canvas collaboration session: ${session.title} (Board: ${boardTitle})`,
    `Date: ${started}`,
    `Participant: ${guest.guestName ?? "Guest"}${guest.guestEmail ? ` (${guest.guestEmail})` : ""}`,
  ];
  if (guestList) lines.push(`All external attendees: ${guestList}`);
  if (session.summary) lines.push(`Summary: ${session.summary}`);
  if (session.recordings.length > 0) {
    lines.push("Recordings:");
    for (const rec of session.recordings) {
      lines.push(`- ${rec.title}: ${origin}${rec.contentPath}`);
    }
  }
  return lines.join("\n");
}

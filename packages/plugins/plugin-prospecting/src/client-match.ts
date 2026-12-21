/**
 * "Is this candidate a client, or at a client company?" (plan PAR-20807 rev 3, section 7 B6; W1-18 with W1-17 folded in,
 * section 14 note 2b). It reads only the local kit CRM projection (`crm_contacts`, `crm_companies`), never the CRM.
 *
 * The rule is Campaigns' cold rule (`plugin-campaigns/src/client-exclusion.ts`, W1-23), applied to a person who may not
 * be in the CRM yet:
 * - a CRM contact with the candidate's address whose lifecycle is not `lead`/`prospect` (`customer`, `churned`, none),
 *   that is tagged `partner` or `supplier`, or that is linked to a company whose lifecycle is not `lead`/`prospect`;
 * - a candidate whose company domain or email domain falls under a CRM company with such a lifecycle (a former
 *   customer's firm counts: `churned`). Free-mail domains are not company domains and are never matched this way.
 *
 * Reads are not caught here: the filter turns a failed read into `client_check_unavailable` (S6, fail closed).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { textArrayParam } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "./namespace.js";

const REACHABLE_LIFECYCLES = new Set(["lead", "prospect"]);
const NOT_COLD_TAGS = new Set(["partner", "supplier"]);

/** Mailbox providers: an address there says nothing about the company (same list as Campaigns `suppress.ts`). */
export const FREE_MAIL: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com",
  "proton.me", "protonmail.com", "aol.com", "gmx.com", "mweb.co.za", "telkomsa.net",
]);

export interface CrmContactFacts {
  id: string;
  emails: string[];
  phones: string[];
  lifecycle: string | null;
  tags: string[];
  accountIds: string[];
  country: string | null;
  entityType: string | null;
}

export interface CrmCompanyFacts {
  id: string;
  domain: string | null;
  lifecycle: string | null;
}

export interface ClientFacts {
  /** CRM contacts by each of their addresses (lower case). */
  contactsByEmail: ReadonlyMap<string, CrmContactFacts[]>;
  companies: ReadonlyMap<string, CrmCompanyFacts>;
}

const norm = (value: string | null | undefined): string | null => {
  const v = (value ?? "").trim().toLowerCase();
  return v || null;
};

/** `https://www.Acme.co.za/x`, `@acme.co.za` or `acme.co.za.` become `acme.co.za`; null when empty. */
export function hostOf(value: string | null | undefined): string | null {
  let v = norm(value);
  if (!v) return null;
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^[^@/]*@/, "").split(/[/?#:]/)[0]!.replace(/^www\./, "").replace(/\.+$/, "");
  return v.includes(".") ? v : null;
}

export function emailHost(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  return at > 0 ? hostOf(email.slice(at + 1)) : null;
}

/** True when `host` is `domain` or one of its subdomains. */
export function domainCovers(domain: string, host: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** The hosts a candidate's company is known by: its company domain, and its email domain unless that is free mail. */
export function companyHosts(email: string | null, orgDomain: string | null): string[] {
  const hosts = new Set<string>();
  const org = hostOf(orgDomain);
  if (org && !FREE_MAIL.has(org)) hosts.add(org);
  const mail = emailHost(email);
  if (mail && !FREE_MAIL.has(mail)) hosts.add(mail);
  return [...hosts];
}

const unreachableCompany = (company: CrmCompanyFacts | undefined): boolean => {
  const lifecycle = norm(company?.lifecycle);
  return lifecycle !== null && !REACHABLE_LIFECYCLES.has(lifecycle);
};

/** The W1-23 cold rule for one CRM contact. */
export function contactIsClient(contact: CrmContactFacts, companies: ReadonlyMap<string, CrmCompanyFacts>): boolean {
  const lifecycle = norm(contact.lifecycle);
  if (!lifecycle || !REACHABLE_LIFECYCLES.has(lifecycle)) return true;
  if (contact.tags.some((tag) => NOT_COLD_TAGS.has(tag.trim().toLowerCase()))) return true;
  return contact.accountIds.some((id) => unreachableCompany(companies.get(id)));
}

export interface ClientMatch {
  client: boolean;
  /** CRM contacts with the candidate's address (their phones and claims feed the ZA signal). */
  contacts: CrmContactFacts[];
}

export function matchClient(candidate: { email: string | null; orgDomain: string | null }, facts: ClientFacts): ClientMatch {
  // No email yet (migration 003): only the company domain can match a client.
  const contacts = candidate.email ? facts.contactsByEmail.get(candidate.email.trim().toLowerCase()) ?? [] : [];
  if (contacts.some((contact) => contactIsClient(contact, facts.companies))) return { client: true, contacts };
  const hosts = companyHosts(candidate.email, candidate.orgDomain);
  if (hosts.length > 0) {
    for (const company of facts.companies.values()) {
      const domain = hostOf(company.domain);
      if (domain && !FREE_MAIL.has(domain) && unreachableCompany(company) && hosts.some((host) => domainCovers(domain, host))) return { client: true, contacts };
    }
  }
  return { client: false, contacts };
}

/** Two reads on the projection for one batch. Throws on a failed read. */
export async function readClientFacts(ctx: PluginContext, companyId: string, emails: readonly string[]): Promise<ClientFacts> {
  const wanted = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))];
  const contactRows = wanted.length === 0 ? [] : await ctx.db.query<{ id: string; emails: string[] | null; phones: string[] | null; lifecycle: string | null; tags: string[] | null; account_ids: string[] | null; country: string | null; entity_type: string | null }>(
    `SELECT id, emails, phones, lifecycle, tags, account_ids, country, entity_type FROM ${NAMESPACE}.crm_contacts
      WHERE company_id = $1 AND deleted = false AND EXISTS (SELECT 1 FROM unnest(emails) AS e(addr) WHERE lower(btrim(addr)) = ANY(${textArrayParam(2)}))`,
    [companyId, JSON.stringify(wanted)],
  );
  const wantedSet = new Set(wanted);
  const contactsByEmail = new Map<string, CrmContactFacts[]>();
  for (const row of contactRows) {
    const contact: CrmContactFacts = {
      id: row.id,
      emails: row.emails ?? [],
      phones: row.phones ?? [],
      lifecycle: row.lifecycle,
      tags: row.tags ?? [],
      accountIds: row.account_ids ?? [],
      country: row.country,
      entityType: row.entity_type,
    };
    for (const address of new Set(contact.emails.map((e) => e.trim().toLowerCase()))) {
      if (wantedSet.has(address)) contactsByEmail.set(address, [...(contactsByEmail.get(address) ?? []), contact]);
    }
  }
  // Every company: the domain match needs all of them, and Campaigns reads the same table the same way.
  const companyRows = await ctx.db.query<{ id: string; domain: string | null; lifecycle: string | null }>(
    `SELECT id, domain, lifecycle FROM ${NAMESPACE}.crm_companies WHERE company_id = $1 AND deleted = false`,
    [companyId],
  );
  return { contactsByEmail, companies: new Map(companyRows.map((row) => [row.id, { id: row.id, domain: row.domain, lifecycle: row.lifecycle }])) };
}

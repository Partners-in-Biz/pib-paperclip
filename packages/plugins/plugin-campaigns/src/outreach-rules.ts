/**
 * Campaigns side of the basis verdict (plan PAR-20807 rev 3, section 7; W1-06; B4, S8).
 *
 * The one consent store the gate trusts is Campaigns `channel_consents` (S8). CRM `consent_records` is not read here, and
 * nothing in this file writes to it. Email consent counts only from a row the kit accepts (channel email, granted, source
 * `form` or `reply`, evidence); `record-channel-consent` refuses channel email (`sender-tools.ts`), so no agent tool writes one.
 * The rules themselves are in the kit (`outreach-verdict.ts`); this file reads the rows and calls it.
 *
 * ZA signals read here: .za email, .za company domain, +27 phone, and a company country ZA (`crm_companies.country`, 030,
 * from the CRM company's custom.country through the kit's `companyCountry` projection; W1-29, PAR-20856).
 * `existingCustomer` comes from CRM lifecycle, which agents can write. It is a claim: W1-23 exclusion and the W1-07 gate must
 * not treat it as proof beyond this verdict's s69(3) route.
 *
 * Reads are not caught here: a failed read throws and the caller fails closed (S6).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { outreachVerdict, OUTREACH_REGIMES, textArrayParam, type CrmContactRow, type EmailConsentRow, type OutreachRegime, type OutreachVerdict } from "@partnersinbiz/pib-plugin-kit";
import { table, type ContactBasisRow } from "./db.js";

/** The owner's rows from `outreach_rules` for a company, by country. Empty means the code defaults apply. */
export async function readRegimeOverrides(ctx: PluginContext, companyId: string): Promise<Record<string, OutreachRegime>> {
  const rows = await ctx.db.query<{ country: string; regime: string }>(`SELECT country, regime FROM ${table(ctx, "outreach_rules")} WHERE company_id = $1`, [companyId]);
  const out: Record<string, OutreachRegime> = {};
  for (const row of rows) if ((OUTREACH_REGIMES as readonly string[]).includes(row.regime)) out[row.country.toUpperCase()] = row.regime as OutreachRegime;
  return out;
}

/** The email consent rows for these addresses under one sender key, by lower-case address. Only `channel_consents`. */
export async function readEmailConsents(ctx: PluginContext, companyId: string, addresses: readonly string[], senderKey: string): Promise<Map<string, EmailConsentRow>> {
  const wanted = [...new Set(addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))];
  const found = new Map<string, EmailConsentRow>();
  if (wanted.length === 0) return found;
  const rows = await ctx.db.query<{ address: string; granted: boolean; basis: string | null; source: string | null; evidence: string | null }>(
    `SELECT address, granted, basis, source, evidence FROM ${table(ctx, "channel_consents")}
      WHERE company_id = $1 AND channel = 'email' AND sender_key = $2 AND lower(address) = ANY(${textArrayParam(3)})`,
    [companyId, senderKey, JSON.stringify(wanted)],
  );
  for (const row of rows) found.set(row.address.trim().toLowerCase(), { channel: "email", granted: row.granted, basis: row.basis, source: row.source, evidence: row.evidence });
  return found;
}

export interface BasisSubject {
  contactId: string;
  country: string | null;
  entityType: string | null;
  lawfulBasis: string | null;
}

type ContactRow = CrmContactRow & ContactBasisRow;

/** The CRM copy's contacts with the wave 1 facts (country, entity type, claimed basis); the kit's reader does not select them. */
async function readContacts(ctx: PluginContext, companyId: string, ids: readonly string[]): Promise<ContactRow[]> {
  return ctx.db.query<ContactRow>(
    `SELECT id, name, emails, phones, lifecycle, tags, account_ids, country, entity_type, lawful_basis, basis_source, icp_id
       FROM ${ctx.db.namespace}.crm_contacts WHERE company_id = $1 AND deleted = false AND id = ANY(${textArrayParam(2)})`,
    [companyId, JSON.stringify(ids)],
  );
}

/** The CRM copy's companies with their country (030); the kit's `listCrmCompanies` does not select it. */
async function readCompanies(ctx: PluginContext, companyId: string): Promise<CompanyRow[]> {
  return ctx.db.query<CompanyRow>(
    `SELECT id, domain, lifecycle, country FROM ${ctx.db.namespace}.crm_companies WHERE company_id = $1 AND deleted = false`,
    [companyId],
  );
}

type CompanyRow = { id: string; domain: string | null; lifecycle: string | null; country: string | null };

/**
 * The verdict for each contact in the CRM copy, by contact id, for one sender. A contact that is not in the copy gets no
 * country and so `unknown_country`. A contact with several addresses passes on the first one with valid consent.
 */
export async function basisVerdicts(ctx: PluginContext, companyId: string, contactIds: readonly string[], senderKey: string): Promise<Map<string, OutreachVerdict>> {
  const ids = [...new Set(contactIds)];
  const out = new Map<string, OutreachVerdict>();
  if (ids.length === 0) return out;
  const [overrides, contacts, companies] = await Promise.all([
    readRegimeOverrides(ctx, companyId),
    readContacts(ctx, companyId, ids),
    readCompanies(ctx, companyId),
  ]);
  const companyById = new Map(companies.map((c) => [c.id, c]));
  const consents = await readEmailConsents(ctx, companyId, contacts.flatMap((c) => c.emails ?? []), senderKey);
  for (const contact of contacts) {
    const own = contact;
    const emails = contact.emails ?? [];
    const accounts = (contact.account_ids ?? []).map((id) => companyById.get(id)).filter((c): c is NonNullable<typeof c> => Boolean(c));
    const consent = emails.map((e) => consents.get(e.trim().toLowerCase())).find((row) => row && row.granted) ?? emails.map((e) => consents.get(e.trim().toLowerCase())).find(Boolean) ?? null;
    const base = {
      country: own.country ?? null,
      entityType: own.entity_type ?? null,
      claimedBasis: own.lawful_basis ?? null,
      emails,
      phones: contact.phones ?? [],
      consent,
      existingCustomer: (contact.lifecycle ?? "").trim().toLowerCase() === "customer" || accounts.some((c) => (c.lifecycle ?? "").trim().toLowerCase() === "customer"),
      overrides,
    };
    // A ZA domain, or a country ZA, at any of the contact's companies is a ZA signal.
    const zaCompany = accounts.find((c) => (c.domain ?? "").trim().toLowerCase().endsWith(".za"));
    const zaCountry = accounts.find((c) => (c.country ?? "").trim().toUpperCase() === "ZA");
    out.set(contact.id, outreachVerdict({
      ...base,
      companyDomain: zaCompany?.domain ?? accounts[0]?.domain ?? null,
      companyCountry: zaCountry?.country ?? accounts[0]?.country ?? null,
    }));
  }
  for (const id of ids) if (!out.has(id)) out.set(id, outreachVerdict({ country: null, entityType: null, claimedBasis: null, emails: [], phones: [], consent: null, existingCustomer: false }));
  return out;
}

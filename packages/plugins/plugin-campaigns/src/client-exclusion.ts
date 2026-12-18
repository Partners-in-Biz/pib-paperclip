/**
 * Who counts as a client (plan PAR-20807 rev 3, section 7, B6; W1-23).
 *
 * - A current client, for the approval counts: a contact with CRM lifecycle `customer`, or one whose `account_ids`
 *   point to a company with lifecycle `customer`.
 * - Cold reach: on a campaign with `icp_id`, or for a contact tagged `outbound:*`, only a `lead`/`prospect` contact at
 *   companies with lifecycle none, `lead` or `prospect` is reachable. Everyone else (`customer`, `churned`, no
 *   lifecycle, a contact at a `customer`/`churned` company, anything tagged `partner` or `supplier`) is excluded with
 *   reason `client`. A contact not in the CRM copy has no lifecycle, so it is excluded too.
 *
 * The CRM lifecycle enum is lead/prospect/customer/churned (`plugin-crm/migrations/001_crm.sql:36`).
 * Reads are not caught here: a failed read fails the launch or the count (S6, fail closed).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { listCrmCompanies, listCrmContacts } from "@partnersinbiz/pib-plugin-kit";
import type { CampaignDraft } from "./domain.js";

export const CLIENT_EXCLUSION_REASON = "client";

const REACHABLE_CONTACT_LIFECYCLES = new Set(["lead", "prospect"]);
const REACHABLE_COMPANY_LIFECYCLES = new Set(["lead", "prospect"]);
const NOT_COLD_TAGS = new Set(["partner", "supplier"]);

/** What the rule reads about one contact. */
export interface ClientFacts {
  lifecycle: string | null;
  tags: string[];
  accountIds: string[];
}

/** CRM company id to lifecycle (lower case, null when none). */
export type CompanyLifecycles = ReadonlyMap<string, string | null>;

const norm = (value: string | null | undefined): string | null => {
  const v = (value ?? "").trim().toLowerCase();
  return v || null;
};

/** A campaign built from an ICP (Prospecting) is cold. */
export function isColdCampaign(campaign: Pick<CampaignDraft, "icpId">): boolean {
  return Boolean(campaign.icpId && campaign.icpId.trim());
}

/** A contact sourced for outbound carries an `outbound:*` tag. */
export function isOutboundContact(tags: readonly string[]): boolean {
  return tags.some((tag) => tag.trim().toLowerCase().startsWith("outbound:"));
}

/** Current client: lifecycle `customer`, or at a `customer` company. */
export function isCurrentClient(contact: ClientFacts, companies: CompanyLifecycles): boolean {
  if (norm(contact.lifecycle) === "customer") return true;
  return contact.accountIds.some((id) => norm(companies.get(id)) === "customer");
}

/** Not reachable by cold mail: anything but a lead/prospect at lead/prospect/no-lifecycle companies, or a partner/supplier. */
export function isExcludedFromCold(contact: ClientFacts, companies: CompanyLifecycles): boolean {
  const lifecycle = norm(contact.lifecycle);
  if (!lifecycle || !REACHABLE_CONTACT_LIFECYCLES.has(lifecycle)) return true;
  if (contact.tags.some((tag) => NOT_COLD_TAGS.has(tag.trim().toLowerCase()))) return true;
  return contact.accountIds.some((id) => {
    const company = norm(companies.get(id));
    return company !== null && !REACHABLE_COMPANY_LIFECYCLES.has(company);
  });
}

/** The CRM copy's facts for these contacts, and the lifecycles of their companies (read only when someone has one). */
async function readFacts(ctx: PluginContext, companyId: string, ids: string[]): Promise<{ facts: Map<string, ClientFacts>; companies: CompanyLifecycles }> {
  const rows = ids.length === 0 ? [] : await listCrmContacts(ctx, ctx.db.namespace, companyId, { ids });
  const facts = new Map<string, ClientFacts>();
  for (const row of rows) facts.set(row.id, { lifecycle: row.lifecycle ?? null, tags: row.tags ?? [], accountIds: row.account_ids ?? [] });
  const companies = new Map<string, string | null>();
  if ([...facts.values()].some((fact) => fact.accountIds.length > 0)) {
    for (const company of await listCrmCompanies(ctx, ctx.db.namespace, companyId)) companies.set(company.id, norm(company.lifecycle));
  }
  return { facts, companies };
}

/** How many of these contacts are current clients. Throws on a failed read (callers show unknown). */
export async function countCurrentClients(ctx: PluginContext, companyId: string, contactIds: string[]): Promise<number> {
  const ids = [...new Set(contactIds)];
  if (ids.length === 0) return 0;
  const { facts, companies } = await readFacts(ctx, companyId, ids);
  return [...facts.values()].filter((fact) => isCurrentClient(fact, companies)).length;
}

/**
 * Of these audience contacts, the ids excluded with reason `client`. Only a cold campaign, or a contact tagged
 * `outbound:*`, is checked; a manual campaign with no such contact makes no read and excludes nobody.
 */
export async function clientExcludedIds(
  ctx: PluginContext,
  companyId: string,
  campaign: Pick<CampaignDraft, "icpId">,
  contacts: ReadonlyArray<{ id: string; tags: string[] }>,
): Promise<Set<string>> {
  const cold = isColdCampaign(campaign);
  const checked = contacts.filter((contact) => cold || isOutboundContact(contact.tags));
  if (checked.length === 0) return new Set();
  const { facts, companies } = await readFacts(ctx, companyId, [...new Set(checked.map((contact) => contact.id))]);
  const excluded = new Set<string>();
  for (const contact of checked) {
    const fact = facts.get(contact.id);
    // Not in the CRM copy (a list member, or not shared yet): no lifecycle, so not reachable cold.
    if (!fact || isExcludedFromCold(fact, companies)) excluded.add(contact.id);
  }
  return excluded;
}

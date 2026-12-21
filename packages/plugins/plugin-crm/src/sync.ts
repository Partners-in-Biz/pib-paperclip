/**
 * Publishes CRM companies and contacts to the other PiB plugins.
 *
 * Other plugins may not read this schema, so they keep a projection fed by
 * `plugin.partnersinbiz.crm.{company,contact}.{upserted,deleted}` events
 * (deletes are hand-offs, re-sent hourly for a day: see handoffs.ts).
 * Event delivery is at-most-once, so changes are emitted right after a
 * mutation, again by a 15-minute job for the last 30 minutes, nightly in
 * full, and on demand through the `crm.resync` action. Consumers upsert
 * idempotently and keep the newest `updatedAt`.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { CRM_PRESENT_EVENTS, type CrmCompanyEvent, type CrmContactEvent, type CrmContactOutreach, type CrmPresentEvent } from "@partnersinbiz/pib-plugin-kit";
import { asStringList, table } from "./db.js";
import { sendHandoff } from "./handoffs.js";
import { managersEvent } from "./managers.js";

interface CompanyEventRow {
  id: string;
  name: string;
  domain: string | null;
  lifecycle: string | null;
  billing_email: string | null;
  phone: string | null;
  address: string | null;
  vat_number: string | null;
  registration_number: string | null;
  hosted_company_id?: string | null;
  hosted_plan?: string | null;
  /** Both selected, or neither: an event without them leaves the other plugins' copy as it is. */
  owner_user_id?: string | null;
  manager_user_ids?: unknown;
  /** Paid services from client_profiles; when present, projected to crm_companies.services in other plugins. */
  services?: unknown;
  /** `custom->>'country'`; the company's country travels only when this was selected (PAR-20856). */
  country?: string | null;
  updated_at: unknown;
}

interface ContactEventRow {
  id: string;
  name: string;
  emails: unknown;
  phones: unknown;
  lifecycle: string | null;
  tags: unknown;
  account_ids: unknown;
  /** The contact's custom fields; the outreach facts travel only when this was selected. */
  custom?: unknown;
  updated_at: unknown;
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

export function companyEvent(row: CompanyEventRow): CrmCompanyEvent {
  return {
    id: row.id,
    name: row.name,
    domain: row.domain ?? null,
    lifecycle: row.lifecycle ?? null,
    updatedAt: iso(row.updated_at),
    billing: {
      email: row.billing_email ?? null,
      phone: row.phone ?? null,
      address: row.address ?? null,
      vatNumber: row.vat_number ?? null,
      registrationNumber: row.registration_number ?? null,
    },
    hosted: {
      companyId: row.hosted_company_id ?? null,
      plan: row.hosted_plan ?? null,
    },
    ...("manager_user_ids" in row ? { managers: managersEvent(row) } : {}),
    ...("services" in row ? { services: asStringList(row.services) } : {}),
    // Upper-cased here; the kit copy keeps it only as two letters (`cleanCountry`).
    ...("country" in row ? { country: typeof row.country === "string" && row.country.trim() ? row.country.trim().toUpperCase() : null } : {}),
  };
}

export function contactEvent(row: ContactEventRow): CrmContactEvent {
  return {
    id: row.id,
    name: row.name,
    emails: asStringList(row.emails),
    phones: asStringList(row.phones),
    lifecycle: row.lifecycle ?? null,
    tags: asStringList(row.tags),
    accountIds: asStringList(row.account_ids),
    updatedAt: iso(row.updated_at),
    ...("custom" in row ? { outreach: contactOutreach(row.custom) } : {}),
  };
}

/**
 * The facts Campaigns' email gate needs, from the contact's custom fields (PAR-20821). The kit copy cleans them again;
 * `basisSource` is where the list came from: `import_source` from an import, else `source` from create-contact.
 */
export function contactOutreach(custom: unknown): CrmContactOutreach {
  let c: unknown = custom;
  if (typeof c === "string") {
    try {
      c = JSON.parse(c);
    } catch {
      c = null;
    }
  }
  const v = c && typeof c === "object" && !Array.isArray(c) ? (c as Record<string, unknown>) : {};
  const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
  return {
    country: str(v.country)?.toUpperCase() ?? null,
    entityType: str(v.entity_type),
    lawfulBasis: str(v.lawful_basis),
    basisSource: str(v.import_source) ?? str(v.source),
    icpId: str(v.icp_id),
  };
}

/**
 * Emit companies and contacts changed in the last `sinceSeconds` seconds, or
 * everything when `sinceSeconds` is null. Returns counts.
 */
export async function emitChanges(
  ctx: PluginContext,
  companyId: string,
  sinceSeconds: number | null,
): Promise<{ companies: number; contacts: number }> {
  const since = sinceSeconds == null ? null : Math.max(1, Math.floor(sinceSeconds));
  // Taken before the reads: a record made after them is newer than this and the other plugins keep it.
  const asOf = new Date().toISOString();
  const companies = await ctx.db.query<CompanyEventRow>(
    `SELECT id, name, domain, lifecycle, billing_email, phone, address, vat_number, registration_number, hosted_company_id, hosted_plan,
            owner_user_id, manager_user_ids, custom->>'country' AS country, updated_at
       FROM ${table(ctx, "companies")}
      WHERE company_id = $1 AND ($2::int IS NULL OR updated_at > now() - make_interval(secs => $2::int))
      ORDER BY updated_at`,
    [companyId, since],
  );
  // Load client_profiles.services in a separate query so single-table test doubles and Postgres both work cleanly.
  const profiles = await ctx.db.query<{ client_ref: string; services: unknown; updated_at: unknown }>(
    `SELECT client_ref, services, updated_at
       FROM ${table(ctx, "client_profiles")}
      WHERE company_id = $1 AND client_kind = 'company'`,
    [companyId],
  ).catch(() => [] as Array<{ client_ref: string; services: unknown; updated_at: unknown }>);
  const profileByCompany = new Map(profiles.map((p) => [p.client_ref, p]));
  // When doing an incremental sync, also include companies whose client_profile changed recently.
  if (since != null && profiles.length > 0) {
    const cutoff = Date.now() - since * 1000;
    const seen = new Set(companies.map((c) => c.id));
    const recentlyUpdatedRefs = profiles
      .filter((p) => !seen.has(p.client_ref) && Date.parse(iso(p.updated_at)) > cutoff)
      .map((p) => p.client_ref);
    for (const ref of recentlyUpdatedRefs) {
      const extra = await ctx.db.query<CompanyEventRow>(
        `SELECT id, name, domain, lifecycle, billing_email, phone, address, vat_number, registration_number, hosted_company_id, hosted_plan,
                owner_user_id, manager_user_ids, custom->>'country' AS country, updated_at
           FROM ${table(ctx, "companies")}
          WHERE company_id = $1 AND id = $2
          LIMIT 1`,
        [companyId, ref],
      ).catch(() => [] as CompanyEventRow[]);
      if (extra[0]) companies.push(extra[0]);
    }
  }
  const contacts = await ctx.db.query<ContactEventRow>(
    `SELECT c.id, c.name, c.emails, c.phones, c.lifecycle, c.tags, c.custom, c.updated_at,
            COALESCE(jsonb_agg(l.account_id) FILTER (WHERE l.account_id IS NOT NULL), '[]'::jsonb) AS account_ids
       FROM ${table(ctx, "contacts")} c
       LEFT JOIN ${table(ctx, "contact_companies")} l ON l.contact_id = c.id
      WHERE c.company_id = $1 AND ($2::int IS NULL OR c.updated_at > now() - make_interval(secs => $2::int))
      GROUP BY c.id
      ORDER BY c.updated_at`,
    [companyId, since],
  );
  for (const row of companies) {
    const prof = profileByCompany.get(row.id);
    const profAt = prof ? iso(prof.updated_at) : null;
    const compAt = iso(row.updated_at);
    const merged: CompanyEventRow = {
      ...row,
      services: prof ? prof.services : [],
      updated_at: profAt && Date.parse(profAt) > Date.parse(compAt) ? profAt : compAt,
    };
    await ctx.events.emit("company.upserted", companyId, companyEvent(merged));
  }
  for (const row of contacts) await ctx.events.emit("contact.upserted", companyId, contactEvent(row));
  if (since == null) {
    // The full lists of live ids: the other plugins drop what they still hold and the CRM no longer has, so a missed
    // delete event does not leave a record in their copy for good (PAR-21841). Sent only after a full read.
    const present = (ids: string[]): CrmPresentEvent => ({ ids, asOf });
    await ctx.events.emit(CRM_PRESENT_EVENTS.companies, companyId, present(companies.map((row) => row.id)));
    await ctx.events.emit(CRM_PRESENT_EVENTS.contacts, companyId, present(contacts.map((row) => row.id)));
  }
  return { companies: companies.length, contacts: contacts.length };
}

/** A merged-away contact. Recorded as a hand-off so it is re-sent for a day (delivery is at most once). */
export async function emitContactDeleted(ctx: PluginContext, companyId: string, contactId: string): Promise<void> {
  // The key carries the deletion time: an id can be deleted, made again and deleted again (the canary does), and a fixed key would dedupe every delete after the first.
  const deletedAt = new Date().toISOString();
  await sendHandoff(ctx, companyId, "contact.deleted", { key: `contact:${contactId}:deleted:${deletedAt}:${randomUUID().slice(0, 8)}`, id: contactId, deletedAt });
}

/**
 * Every live Paperclip company that has CRM rows. Jobs use this instead of companies.list.
 *
 * Rows left behind by a company that was deleted (or archived) in Paperclip are skipped
 * (PAR-8198): the host refuses every job call that names such a company, so looping over
 * it only logged ~45 "host handler error" lines an hour and did no work. If the core
 * `companies` read is refused (an older host or manifest), fall back to the unfiltered list.
 */
export async function crmCompanyIds(ctx: PluginContext): Promise<string[]> {
  const crmIds = `SELECT company_id FROM ${table(ctx, "companies")}
     UNION
     SELECT company_id FROM ${table(ctx, "contacts")}`;
  try {
    const rows = await ctx.db.query<{ company_id: string }>(
      `SELECT ids.company_id FROM (${crmIds}) AS ids
       JOIN public.companies AS c ON c.id::text = ids.company_id::text
       WHERE c.status <> 'archived'`,
    );
    return rows.map((row) => row.company_id);
  } catch (error) {
    ctx.logger.info("CRM company list not filtered by live companies", {
      error: error instanceof Error ? error.message : String(error),
    });
    const rows = await ctx.db.query<{ company_id: string }>(crmIds);
    return rows.map((row) => row.company_id);
  }
}

/** Touch a contact so the next emit carries its new company links. */
export async function touchContact(ctx: PluginContext, contactId: string): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "contacts")} SET updated_at = now() WHERE id = $1`, [contactId]);
}

/** Tools and actions that change companies, contacts, or their links. */
export const CRM_MUTATIONS = new Set([
  "create-company",
  "update-company",
  "create-contact",
  "update-contact",
  "link-contact",
  "merge-contacts",
  "import-contacts",
  "bulk-tag-contacts",
  "crm.import-contacts",
  "crm.bulk-tag-contacts",
  "crm.create-company",
  "crm.update-company",
  "crm.create-contact",
  "crm.update-contact",
  "crm.link-contact",
  "crm.set-human-owned",
  "crm.delete-company",
  // Who manages a company travels in `company.upserted` (stage B).
  "crm.set-managers",
  // Client profile services travel in `company.upserted` so paid-service plugins gate immediately.
  "update-client-profile",
  "crm.update-client-profile",
  // The canary client is a real record while it exists: share it, and its removal, with the other modules.
  "create-canary-client",
  "crm.create-canary-client",
  "cleanup-canary",
  "crm.cleanup-canary",
  // A won deal makes its client a customer: share the new lifecycle now.
  "move-deal",
  "crm.move-deal",
  "update-deal",
  "crm.update-deal",
]);

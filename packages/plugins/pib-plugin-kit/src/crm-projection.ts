/**
 * CRM projection for other PiB plugins.
 *
 * A plugin may not read another plugin's schema, so the CRM plugin emits
 * `company.*` and `contact.*` events and consumers keep a small local copy.
 * Delivery is at-most-once; CRM re-emits recent changes on a schedule and a
 * `resync` action re-emits everything, so consumers upsert idempotently and
 * ignore events older than what they already hold.
 *
 * Each consumer adds this migration (replace NS with its namespace):
 *
 *   CREATE TABLE NS.crm_companies (
 *     id text PRIMARY KEY, company_id text NOT NULL, name text NOT NULL,
 *     domain text, lifecycle text, updated_at timestamptz NOT NULL, deleted boolean NOT NULL DEFAULT false);
 *   CREATE INDEX crm_companies_company ON NS.crm_companies (company_id, name);
 *   CREATE TABLE NS.crm_contacts (
 *     id text PRIMARY KEY, company_id text NOT NULL, name text NOT NULL,
 *     emails text[] NOT NULL DEFAULT '{}', phones text[] NOT NULL DEFAULT '{}', lifecycle text,
 *     tags text[] NOT NULL DEFAULT '{}', account_ids text[] NOT NULL DEFAULT '{}',
 *     updated_at timestamptz NOT NULL, deleted boolean NOT NULL DEFAULT false);
 *   CREATE INDEX crm_contacts_company ON NS.crm_contacts (company_id, name);
 *
 * A consumer that passes `outreach: true` also adds, on crm_contacts:
 *   country text, entity_type text, lawful_basis text, basis_source text, icp_id text (all nullable).
 * A consumer that passes `companyCountry: true` also adds, on crm_companies: country text (nullable).
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import type { ClientKind, ClientRef } from "./client-ref.js";
import type { CrmSiteEvent } from "./client-sites.js";

export const CRM_PLUGIN_ID = "partnersinbiz.crm";

/**
 * The host passes query params as JSON, so a JS array is not a Postgres
 * text[]. Send lists as a JSON string and convert in SQL with this fragment.
 */
export function textArrayParam(index: number): string {
  return `ARRAY(SELECT jsonb_array_elements_text($${index}::jsonb))`;
}

function jsonList(value: unknown): string {
  return JSON.stringify(Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);
}

/** A company's billing details as the CRM holds them. Opt-in through `companyBilling`. */
export type CrmCompanyBilling = {
  email: string | null;
  phone: string | null;
  address: string | null;
  vatNumber: string | null;
  registrationNumber: string | null;
};

/** A hosted client's link and plan label, as the CRM holds them. Opt-in through `companyHosted`. */
export type CrmCompanyHosted = {
  companyId: string | null;
  plan: string | null;
};

/**
 * Who manages a company in the CRM (stage B, PAR-12581): its owner and the extra
 * managers on its "Managed by" list. A limited person's own companies are the
 * ones he manages. Opt-in through `companyManagers`.
 */
export type CrmCompanyManagers = {
  ownerUserId: string | null;
  managerUserIds: string[];
};

export interface CrmCompanyEvent {
  id: string;
  name: string;
  domain: string | null;
  lifecycle: string | null;
  updatedAt: string;
  billing?: CrmCompanyBilling | null;
  hosted?: CrmCompanyHosted | null;
  managers?: CrmCompanyManagers | null;
  /** Paid services explicitly enabled on the client's CRM profile (e.g. ["seo", "social"]). Opt-in through `companyServices`. */
  services?: string[] | null;
  /**
   * The company's country (ISO 3166-1 alpha-2) from CRM `custom.country` (PAR-20856). Opt-in through `companyCountry`.
   * Absent from a CRM older than 0.67.0.
   */
  country?: string | null;
}

/**
 * The facts an outbound email gate needs about a contact, from the CRM contact's custom fields (PAR-20821).
 * Opt-in through `outreach`. `basisSource` is where the list came from (`custom.import_source`).
 */
export type CrmContactOutreach = {
  /** ISO 3166-1 alpha-2, upper case. */
  country: string | null;
  entityType: string | null;
  lawfulBasis: string | null;
  basisSource: string | null;
  icpId: string | null;
};

export interface CrmContactEvent {
  id: string;
  name: string;
  emails: string[];
  phones: string[];
  lifecycle: string | null;
  tags: string[];
  accountIds: string[];
  updatedAt: string;
  /** Absent from a CRM older than 0.65.0. */
  outreach?: CrmContactOutreach | null;
}

export interface CrmCompanyRow {
  id: string;
  name: string;
  domain: string | null;
  lifecycle: string | null;
  billing?: CrmCompanyBilling | null;
  hosted?: CrmCompanyHosted | null;
  services?: string[] | null;
}

export interface CrmContactRow {
  id: string;
  name: string;
  emails: string[];
  phones: string[];
  lifecycle: string | null;
  tags: string[];
  account_ids: string[];
}

export function registerCrmProjection(
  ctx: PluginContext,
  namespace: string,
  options: {
    companies?: boolean;
    contacts?: boolean;
    /** Also keep `billing` on crm_companies; the consumer adds a `billing jsonb` column itself. */
    companyBilling?: boolean;
    /** Also keep `hosted` on crm_companies; the consumer adds a `hosted jsonb` column itself. */
    companyHosted?: boolean;
    /**
     * Also keep `managers` on crm_companies; the consumer adds a `managers jsonb` column itself.
     * Needed by a plugin that scopes records to a limited person's own companies (`listManagedCrmCompanyIds`).
     */
    companyManagers?: boolean;
    /**
     * Also keep `services` on crm_companies; the consumer adds a `services jsonb` column itself.
     * Needed by paid-service plugins (Social, SEO, Ads, Campaigns) to gate client work on explicit opt-in.
     */
    companyServices?: boolean;
    /**
     * Also keep the outreach facts on crm_contacts (`country`, `entity_type`, `lawful_basis`, `basis_source`, `icp_id`);
     * the consumer adds those text columns itself. Needed by Campaigns' email basis gate.
     */
    outreach?: boolean;
    /**
     * Also keep the company's `country` on crm_companies; the consumer adds a `country text` column itself (PAR-20856).
     * Needed by Campaigns' basis verdict (a ZA company country forces ZA rules).
     */
    companyCountry?: boolean;
  } ={ companies: true, contacts: true },
): void {
  const guard = (label: string, fn: (event: PluginEvent) => Promise<void>) => async (event: PluginEvent) => {
    try {
      await fn(event);
    } catch (error) {
      ctx.logger.info(`CRM projection ${label} failed`, { error: error instanceof Error ? error.message : String(error) });
    }
  };
  if (options.companies !== false) {
    ctx.events.on(`plugin.${CRM_PLUGIN_ID}.company.upserted`, guard("company.upserted", async (event) => {
      const p = event.payload as CrmCompanyEvent;
      if (!p?.id || !event.companyId) return;
      const columns = ["id", "company_id", "name", "domain", "lifecycle", "updated_at", "deleted"];
      const values = ["$1", "$2", "$3", "$4", "$5", "$6", "false"];
      const updates = ["name", "domain", "lifecycle", "updated_at"].map((column) => `${column} = EXCLUDED.${column}`);
      updates.push("deleted = false");
      const params: unknown[] = [p.id, event.companyId, p.name, p.domain ?? null, p.lifecycle ?? null, p.updatedAt];
      const optional: Array<[string, unknown]> = [];
      if (options.companyBilling === true) optional.push(["billing", p.billing ?? null]);
      if (options.companyHosted === true) optional.push(["hosted", p.hosted ?? null]);
      // An event without `managers` (a CRM older than stage B) leaves the stored value as it is; a new row
      // starts null, which manages nothing (fail closed).
      if (options.companyManagers === true && p.managers !== undefined) optional.push(["managers", cleanManagers(p.managers)]);
      // An event without `services` (an older CRM) leaves the stored value as it is; a new row starts [] (fail closed).
      if (options.companyServices === true && p.services !== undefined) optional.push(["services", cleanServices(p.services)]);
      for (const [column, value] of optional) {
        params.push(JSON.stringify(value));
        columns.push(column);
        values.push(`$${params.length}::jsonb`);
        updates.push(`${column} = EXCLUDED.${column}`);
      }
      // An event without `country` (a CRM older than 0.67.0) leaves the stored value as it is. Without the option the
      // statement stays byte-identical to kit 0.44.0 (tests/crm-projection-company-country.spec.ts).
      if (options.companyCountry === true && p.country !== undefined) {
        params.push(cleanCountry(p.country));
        columns.push("country");
        values.push(`$${params.length}`);
        updates.push("country = EXCLUDED.country");
      }
      await ctx.db.execute(
        `INSERT INTO ${namespace}.crm_companies (${columns.join(", ")})
         VALUES (${values.join(", ")})
         ON CONFLICT (id) DO UPDATE SET ${updates.join(", ")}
         WHERE ${namespace}.crm_companies.updated_at <= EXCLUDED.updated_at`,
        params,
      );
    }));
    ctx.events.on(`plugin.${CRM_PLUGIN_ID}.company.deleted`, guard("company.deleted", async (event) => {
      const p = event.payload as { id?: string };
      if (!p?.id) return;
      await ctx.db.execute(`UPDATE ${namespace}.crm_companies SET deleted = true, updated_at = now() WHERE id = $1`, [p.id]);
    }));
    if (options.companyServices === true) {
      ctx.events.on(`plugin.${CRM_PLUGIN_ID}.client.services.changed`, guard("client.services.changed", async (event) => {
        const p = event.payload as { clientKind?: string; clientRef?: string; services?: unknown; changedAt?: string };
        if (!event.companyId || p?.clientKind !== "company" || !p?.clientRef) return;
        const services = cleanServices(p.services);
        const updatedAt = typeof p.changedAt === "string" && p.changedAt.trim() ? p.changedAt : new Date().toISOString();
        await ctx.db.execute(
          `UPDATE ${namespace}.crm_companies
              SET services = $3::jsonb, updated_at = GREATEST(updated_at, $4::timestamptz)
            WHERE company_id = $1 AND id = $2`,
          [event.companyId, p.clientRef, JSON.stringify(services), updatedAt],
        );
      }));
    }
  }
  if (options.contacts !== false) {
    ctx.events.on(`plugin.${CRM_PLUGIN_ID}.contact.upserted`, guard("contact.upserted", async (event) => {
      const p = event.payload as CrmContactEvent;
      if (!p?.id || !event.companyId) return;
      // An event without `outreach` (a CRM older than 0.65.0) leaves the stored facts as they are.
      if (options.outreach === true && p.outreach !== undefined) {
        const o = cleanContactOutreach(p.outreach);
        await ctx.db.execute(
          `INSERT INTO ${namespace}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at, deleted,
             country, entity_type, lawful_basis, basis_source, icp_id)
           VALUES ($1, $2, $3, ${textArrayParam(4)}, ${textArrayParam(5)}, $6, ${textArrayParam(7)}, ${textArrayParam(8)}, $9, false,
             $10, $11, $12, $13, $14)
           ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, emails = EXCLUDED.emails, phones = EXCLUDED.phones,
             lifecycle = EXCLUDED.lifecycle, tags = EXCLUDED.tags, account_ids = EXCLUDED.account_ids,
             updated_at = EXCLUDED.updated_at, deleted = false,
             country = EXCLUDED.country, entity_type = EXCLUDED.entity_type, lawful_basis = EXCLUDED.lawful_basis,
             basis_source = EXCLUDED.basis_source, icp_id = EXCLUDED.icp_id
           WHERE ${namespace}.crm_contacts.updated_at <= EXCLUDED.updated_at`,
          [
            p.id, event.companyId, p.name, jsonList(p.emails), jsonList(p.phones), p.lifecycle ?? null, jsonList(p.tags), jsonList(p.accountIds), p.updatedAt,
            o.country, o.entityType, o.lawfulBasis, o.basisSource, o.icpId,
          ],
        );
        return;
      }
      // Without `outreach` this statement stays byte-identical to kit 0.40.1 (tests/crm-projection-outreach.spec.ts).
      await ctx.db.execute(
        `INSERT INTO ${namespace}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at, deleted)
         VALUES ($1, $2, $3, ${textArrayParam(4)}, ${textArrayParam(5)}, $6, ${textArrayParam(7)}, ${textArrayParam(8)}, $9, false)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, emails = EXCLUDED.emails, phones = EXCLUDED.phones,
           lifecycle = EXCLUDED.lifecycle, tags = EXCLUDED.tags, account_ids = EXCLUDED.account_ids,
           updated_at = EXCLUDED.updated_at, deleted = false
         WHERE ${namespace}.crm_contacts.updated_at <= EXCLUDED.updated_at`,
        [p.id, event.companyId, p.name, jsonList(p.emails), jsonList(p.phones), p.lifecycle ?? null, jsonList(p.tags), jsonList(p.accountIds), p.updatedAt],
      );
    }));
    ctx.events.on(`plugin.${CRM_PLUGIN_ID}.contact.deleted`, guard("contact.deleted", async (event) => {
      const p = event.payload as { id?: string };
      if (!p?.id) return;
      await ctx.db.execute(`UPDATE ${namespace}.crm_contacts SET deleted = true, updated_at = now() WHERE id = $1`, [p.id]);
    }));
    ctx.events.on(`plugin.${CRM_PLUGIN_ID}.${CRM_PRESENT_EVENTS.contacts}`, guard(CRM_PRESENT_EVENTS.contacts, async (event) => {
      await dropAbsent(ctx, `${namespace}.crm_contacts`, event);
    }));
  }
  if (options.companies !== false) {
    ctx.events.on(`plugin.${CRM_PLUGIN_ID}.${CRM_PRESENT_EVENTS.companies}`, guard(CRM_PRESENT_EVENTS.companies, async (event) => {
      await dropAbsent(ctx, `${namespace}.crm_companies`, event);
    }));
  }
}

/**
 * The CRM's full list of live ids, sent after every full share (nightly and `crm.resync`). A delete event is
 * at-most-once and re-sent for a day only, and before PAR-20852 (18 Dec 2026) a second delete of the same id (the canary is made
 * and deleted again) was never sent at all (PAR-21841). Without this list a copy kept such a record for good.
 */
export const CRM_PRESENT_EVENTS = { companies: "company.present", contacts: "contact.present" } as const;

/** `ids`: every live id of that kind in the Paperclip company. `asOf`: taken before the CRM read them. */
export interface CrmPresentEvent {
  ids: string[];
  asOf: string;
}

/**
 * Marks deleted every copied row of the event's company that the CRM no longer has. Only rows older than `asOf`
 * go: a record made after the CRM read its list is not in it and must stay. The row's time becomes `asOf`, so an
 * older upsert still on its way cannot bring it back and a record the CRM makes again (newer) does. An unreadable
 * event changes nothing.
 */
async function dropAbsent(ctx: PluginContext, tableName: string, event: PluginEvent): Promise<void> {
  const p = event.payload as Partial<CrmPresentEvent> | null;
  if (!event.companyId || !p || !Array.isArray(p.ids) || typeof p.asOf !== "string" || !Number.isFinite(Date.parse(p.asOf))) return;
  if (p.ids.some((id) => typeof id !== "string")) return;
  await ctx.db.execute(
    `UPDATE ${tableName} SET deleted = true, updated_at = $2::timestamptz
      WHERE company_id = $1 AND deleted = false AND updated_at < $2::timestamptz AND NOT (id = ANY(${textArrayParam(3)}))`,
    [event.companyId, p.asOf, JSON.stringify(p.ids)],
  );
}

/** The managers of an event, or null when the CRM sent none or something unreadable. */
export function cleanManagers(value: unknown): CrmCompanyManagers | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Partial<CrmCompanyManagers>;
  const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : null);
  const ids = Array.isArray(v.managerUserIds) ? v.managerUserIds.map(str).filter((x): x is string => x !== null) : [];
  return { ownerUserId: str(v.ownerUserId), managerUserIds: [...new Set(ids)] };
}

/** A country kept only as two letters, upper case; anything else is null. */
export function cleanCountry(value: unknown): string | null {
  const country = typeof value === "string" ? value.trim().toUpperCase() : "";
  return /^[A-Z]{2}$/.test(country) ? country : null;
}

/** The outreach facts of an event, each null when missing or unreadable; a country is kept only as two letters, upper case. */
export function cleanContactOutreach(value: unknown): CrmContactOutreach {
  const v = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim().slice(0, 200) : null);
  return {
    country: cleanCountry(v.country),
    entityType: str(v.entityType),
    lawfulBasis: str(v.lawfulBasis),
    basisSource: str(v.basisSource),
    icpId: str(v.icpId),
  };
}

/** Normalized lowercase service keys from a CRM event or stored jsonb array. Empty array when unset (fail closed). */
export function cleanServices(value: unknown): string[] {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const key = item.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

/**
 * Whether a client has a specific paid service explicitly enabled on its CRM profile
 * (from the local `crm_companies` projection with `companyServices: true`).
 * Contacts inherit enabled services from any non-deleted CRM company they are linked to.
 * Fails closed (returns false) when the client has no services or is unknown.
 */
export async function hasCrmClientService(
  ctx: PluginContext,
  namespace: string,
  companyId: string,
  ref: ClientRef,
  service: string,
): Promise<boolean> {
  const key = service.trim().toLowerCase();
  if (!key) return false;
  if (ref.kind === "company") {
    const rows = await ctx.db.query<{ services: unknown }>(
      `SELECT services FROM ${namespace}.crm_companies WHERE company_id = $1 AND id = $2 AND deleted = false LIMIT 1`,
      [companyId, ref.id],
    );
    return cleanServices(rows[0]?.services).includes(key);
  }
  const contact = await getCrmContact(ctx, namespace, companyId, ref.id);
  if (!contact || contact.account_ids.length === 0) return false;
  const rows = await ctx.db.query<{ services: unknown }>(
    `SELECT services FROM ${namespace}.crm_companies
      WHERE company_id = $1 AND deleted = false AND id = ANY(${textArrayParam(2)})`,
    [companyId, jsonList(contact.account_ids)],
  );
  return rows.some((row) => cleanServices(row.services).includes(key));
}

/** Standard plain-language refusal when an agent or user tries to run a paid service that is not enabled on a client. */
export function clientServiceRefusal(clientName: string | null | undefined, ref: ClientRef, service: string, label: string): string {
  const name = clientName?.trim() || `${ref.kind}:${ref.id}`;
  return `${label} is not enabled for ${name} (${ref.kind}:${ref.id}). Paid client services are off by default — turn on "${label}" (${service}) in CRM → Client workspace → Services they buy before creating ${label} work for this client.`;
}

/**
 * The CRM companies one person manages (owner or on "Managed by"), from the local
 * copy. The copy must keep `managers` (`companyManagers: true`). Deleted companies
 * are left out. This is a limited person's "own companies" (stage B).
 */
export async function listManagedCrmCompanyIds(ctx: PluginContext, namespace: string, companyId: string, userId: string): Promise<string[]> {
  if (!userId) return [];
  const rows = await ctx.db.query<{ id: string }>(
    `SELECT id FROM ${namespace}.crm_companies
      WHERE company_id = $1 AND deleted = false
        AND (managers->>'ownerUserId' = $2 OR COALESCE(managers->'managerUserIds', '[]'::jsonb) @> jsonb_build_array($2::text))
      ORDER BY id`,
    [companyId, userId],
  );
  return rows.map((row) => row.id);
}

export async function listCrmCompanies(ctx: PluginContext, namespace: string, companyId: string): Promise<CrmCompanyRow[]> {
  return ctx.db.query<CrmCompanyRow>(
    `SELECT id, name, domain, lifecycle FROM ${namespace}.crm_companies WHERE company_id = $1 AND deleted = false ORDER BY lower(name)`,
    [companyId],
  );
}

export async function getCrmCompany(
  ctx: PluginContext,
  namespace: string,
  companyId: string,
  id: string,
  options: { billing?: boolean; services?: boolean } = {},
): Promise<CrmCompanyRow | null> {
  const cols = ["id", "name", "domain", "lifecycle"];
  if (options.billing === true) cols.push("billing");
  if (options.services === true) cols.push("services");
  const rows = await ctx.db.query<CrmCompanyRow>(
    `SELECT ${cols.join(", ")} FROM ${namespace}.crm_companies WHERE company_id = $1 AND id = $2 AND deleted = false`,
    [companyId, id],
  );
  return rows[0] ?? null;
}

export async function listCrmContacts(
  ctx: PluginContext,
  namespace: string,
  companyId: string,
  filter: { tags?: string[]; ids?: string[] } = {},
): Promise<CrmContactRow[]> {
  const where = ["company_id = $1", "deleted = false"];
  const params: unknown[] = [companyId];
  if (filter.tags && filter.tags.length > 0) {
    params.push(jsonList(filter.tags));
    where.push(`tags && ${textArrayParam(params.length)}`);
  }
  if (filter.ids && filter.ids.length > 0) {
    params.push(jsonList(filter.ids));
    where.push(`id = ANY(${textArrayParam(params.length)})`);
  }
  return ctx.db.query<CrmContactRow>(
    `SELECT id, name, emails, phones, lifecycle, tags, account_ids FROM ${namespace}.crm_contacts WHERE ${where.join(" AND ")} ORDER BY lower(name)`,
    params,
  );
}

export async function getCrmContact(ctx: PluginContext, namespace: string, companyId: string, id: string): Promise<CrmContactRow | null> {
  const rows = await listCrmContacts(ctx, namespace, companyId, { ids: [id] });
  return rows[0] ?? null;
}

/**
 * Who manages a client, from the plugin's CRM copy (`registerCrmProjection` with `companyManagers`):
 * the owner and extra managers of the CRM company, or of every company a contact belongs to.
 * A copy without managers names nobody.
 */
export async function crmManagerUserIdsOfScope(ctx: PluginContext, namespace: string, companyId: string, scope: ClientRef | null | undefined): Promise<string[]> {
  if (!scope) return [];
  let crmCompanyIds = [scope.id];
  if (scope.kind === "contact") {
    const rows = await ctx.db.query<{ account_ids: string[] | null }>(
      `SELECT account_ids FROM ${namespace}.crm_contacts WHERE company_id = $1 AND id = $2 AND deleted = false LIMIT 1`,
      [companyId, scope.id],
    );
    crmCompanyIds = rows[0]?.account_ids ?? [];
  }
  const out = new Set<string>();
  for (const id of crmCompanyIds) {
    const rows = await ctx.db.query<{ managers: unknown }>(
      `SELECT managers FROM ${namespace}.crm_companies WHERE company_id = $1 AND id = $2 AND deleted = false`,
      [companyId, id],
    );
    const raw = rows[0]?.managers;
    let managers: CrmCompanyManagers | null = null;
    try {
      managers = cleanManagers(typeof raw === "string" ? JSON.parse(raw) : raw);
    } catch {
      managers = null;
    }
    if (!managers) continue;
    for (const userId of [managers.ownerUserId, ...managers.managerUserIds]) if (userId) out.add(userId);
  }
  return [...out];
}

/** A client as the other plugins show it: a CRM company or a CRM contact. */
export interface CrmClient {
  kind: ClientKind;
  id: string;
  name: string;
  domain: string | null;
  lifecycle: string | null;
  email: string | null;
}

/**
 * Looks the client up in the local projection. Returns null when the CRM
 * record is unknown or deleted, so callers can refuse work for it.
 */
export async function resolveCrmClient(ctx: PluginContext, namespace: string, companyId: string, ref: ClientRef): Promise<CrmClient | null> {
  if (ref.kind === "company") {
    const row = await getCrmCompany(ctx, namespace, companyId, ref.id);
    return row ? { kind: "company", id: row.id, name: row.name, domain: row.domain, lifecycle: row.lifecycle, email: null } : null;
  }
  const row = await getCrmContact(ctx, namespace, companyId, ref.id);
  return row ? { kind: "contact", id: row.id, name: row.name, domain: null, lifecycle: row.lifecycle, email: row.emails[0] ?? null } : null;
}

/** Every CRM company and contact, companies first, for "belongs to" pickers. */
export async function listCrmClients(ctx: PluginContext, namespace: string, companyId: string): Promise<CrmClient[]> {
  const [companies, contacts] = await Promise.all([
    listCrmCompanies(ctx, namespace, companyId),
    listCrmContacts(ctx, namespace, companyId),
  ]);
  return [
    ...companies.map((row) => ({ kind: "company" as const, id: row.id, name: row.name, domain: row.domain, lifecycle: row.lifecycle, email: null })),
    ...contacts.map((row) => ({ kind: "contact" as const, id: row.id, name: row.name, domain: null, lifecycle: row.lifecycle, email: row.emails[0] ?? null })),
  ];
}

/** Contacts linked to a CRM company (the people at a client). */
export async function listCrmContactsAtCompany(ctx: PluginContext, namespace: string, companyId: string, crmCompanyId: string): Promise<CrmContactRow[]> {
  return ctx.db.query<CrmContactRow>(
    `SELECT id, name, emails, phones, lifecycle, tags, account_ids FROM ${namespace}.crm_contacts WHERE company_id = $1 AND deleted = false AND $2 = ANY(account_ids) ORDER BY lower(name)`,
    [companyId, crmCompanyId],
  );
}

export function crmProjectionMigration(namespace: string): string {
  return `CREATE TABLE ${namespace}.crm_companies (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  name text NOT NULL,
  domain text,
  lifecycle text,
  updated_at timestamptz NOT NULL,
  deleted boolean NOT NULL DEFAULT false
);
CREATE INDEX crm_companies_company ON ${namespace}.crm_companies (company_id, name);

CREATE TABLE ${namespace}.crm_contacts (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  name text NOT NULL,
  emails text[] NOT NULL DEFAULT '{}',
  phones text[] NOT NULL DEFAULT '{}',
  lifecycle text,
  tags text[] NOT NULL DEFAULT '{}',
  account_ids text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL,
  deleted boolean NOT NULL DEFAULT false
);
CREATE INDEX crm_contacts_company ON ${namespace}.crm_contacts (company_id, name);
`;
}

// ---------------------------------------------------------------------------
// Client websites (CRM `site.upserted` / `site.deleted`)
// ---------------------------------------------------------------------------

/**
 * A consumer that needs client websites adds `crmSiteProjectionMigration(NS)`
 * as a new migration and calls `registerCrmSiteProjection`. The projection
 * never holds the Connector key: Connector calls go through the CRM's tools.
 */
export interface CrmSiteRow {
  id: string;
  client_kind: ClientKind;
  client_ref: string;
  label: string | null;
  url: string;
  platform: string;
  seo_plugin: string | null;
  hosting: string | null;
  access: string[];
  project_id: string | null;
  connector_status: string;
  connector_version: string | null;
  connector_seen_at: unknown;
}

export function registerCrmSiteProjection(ctx: PluginContext, namespace: string): void {
  const guard = (label: string, fn: (event: PluginEvent) => Promise<void>) => async (event: PluginEvent) => {
    try {
      await fn(event);
    } catch (error) {
      ctx.logger.info(`CRM site projection ${label} failed`, { error: error instanceof Error ? error.message : String(error) });
    }
  };
  ctx.events.on(`plugin.${CRM_PLUGIN_ID}.site.upserted`, guard("site.upserted", async (event) => {
    const p = event.payload as CrmSiteEvent;
    if (!p?.id || !p.url || !event.companyId) return;
    await ctx.db.execute(
      `INSERT INTO ${namespace}.crm_sites
         (id, company_id, client_kind, client_ref, label, url, platform, seo_plugin, hosting, access, project_id,
          connector_status, connector_version, connector_seen_at, updated_at, deleted)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${textArrayParam(10)}, $11, $12, $13, $14, $15, false)
       ON CONFLICT (id) DO UPDATE SET client_kind = EXCLUDED.client_kind, client_ref = EXCLUDED.client_ref, label = EXCLUDED.label,
         url = EXCLUDED.url, platform = EXCLUDED.platform, seo_plugin = EXCLUDED.seo_plugin, hosting = EXCLUDED.hosting,
         access = EXCLUDED.access, project_id = EXCLUDED.project_id, connector_status = EXCLUDED.connector_status,
         connector_version = EXCLUDED.connector_version, connector_seen_at = EXCLUDED.connector_seen_at,
         updated_at = EXCLUDED.updated_at, deleted = false
       WHERE ${namespace}.crm_sites.updated_at <= EXCLUDED.updated_at`,
      [
        p.id,
        event.companyId,
        p.clientKind === "contact" ? "contact" : "company",
        p.clientRef,
        p.label ?? null,
        p.url,
        p.platform,
        p.seoPlugin ?? null,
        p.hosting ?? null,
        jsonList(p.access),
        p.projectId ?? null,
        p.connectorStatus ?? "none",
        p.connectorVersion ?? null,
        p.connectorSeenAt ?? null,
        p.updatedAt,
      ],
    );
  }));
  ctx.events.on(`plugin.${CRM_PLUGIN_ID}.site.deleted`, guard("site.deleted", async (event) => {
    const p = event.payload as { id?: string };
    if (!p?.id) return;
    await ctx.db.execute(`UPDATE ${namespace}.crm_sites SET deleted = true, updated_at = now() WHERE id = $1`, [p.id]);
  }));
}

const SITE_COLUMNS = "id, client_kind, client_ref, label, url, platform, seo_plugin, hosting, access, project_id, connector_status, connector_version, connector_seen_at";

/** A client's websites, oldest first. */
export async function listCrmSites(ctx: PluginContext, namespace: string, companyId: string, ref: ClientRef): Promise<CrmSiteRow[]> {
  return ctx.db.query<CrmSiteRow>(
    `SELECT ${SITE_COLUMNS} FROM ${namespace}.crm_sites
      WHERE company_id = $1 AND client_kind = $2 AND client_ref = $3 AND deleted = false
      ORDER BY url`,
    [companyId, ref.kind, ref.id],
  );
}

export async function getCrmSite(ctx: PluginContext, namespace: string, companyId: string, id: string): Promise<CrmSiteRow | null> {
  const rows = await ctx.db.query<CrmSiteRow>(
    `SELECT ${SITE_COLUMNS} FROM ${namespace}.crm_sites WHERE company_id = $1 AND id = $2 AND deleted = false`,
    [companyId, id],
  );
  return rows[0] ?? null;
}

export function crmSiteProjectionMigration(namespace: string): string {
  return `CREATE TABLE ${namespace}.crm_sites (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  client_kind text NOT NULL,
  client_ref text NOT NULL,
  label text,
  url text NOT NULL,
  platform text NOT NULL,
  seo_plugin text,
  hosting text,
  access text[] NOT NULL DEFAULT '{}',
  project_id text,
  connector_status text NOT NULL DEFAULT 'none',
  connector_version text,
  connector_seen_at timestamptz,
  updated_at timestamptz NOT NULL,
  deleted boolean NOT NULL DEFAULT false
);
CREATE INDEX crm_sites_client ON ${namespace}.crm_sites (company_id, client_kind, client_ref);
`;
}

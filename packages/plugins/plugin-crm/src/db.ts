import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type {
  AccountDraft,
  ContactDraft,
  DealDraft,
  EnrollmentDraft,
  FactDraft,
  Grant,
  Lifecycle,
  LinkDraft,
  NextActionKind,
  PrincipalType,
  ProductDraft,
  RecordType,
  SequenceStepDraft,
  StageKind,
} from "./domain.js";
import { DEFAULT_STAGES, deliveryOf, emailStatusOf, type EmailStatus, type SequenceDelivery } from "./domain.js";
import type { LeadScore } from "./lead-levels.js";

interface AccountRow {
  id: string;
  company_id: string;
  name: string;
  domain: string | null;
  lifecycle: string;
  currency: string;
  custom: unknown;
  human_owned_fields: unknown;
  owner_user_id: string | null;
  assignee_agent_id: string | null;
  tags: unknown;
  billing_email: string | null;
  phone: string | null;
  address: string | null;
  vat_number: string | null;
  registration_number: string | null;
}

interface ContactRow {
  id: string;
  company_id: string;
  name: string;
  emails: unknown;
  phones: unknown;
  lifecycle: string;
  custom: unknown;
  human_owned_fields: unknown;
  owner_user_id: string | null;
  assignee_agent_id: string | null;
  tags: unknown;
  next_action_kind: string | null;
  next_action_due_at: unknown;
  email_status?: string | null;
  lead_fit?: number | string | null;
  lead_intent?: number | string | null;
  lead_urgency?: number | string | null;
  lead_confidence?: number | string | null;
  lead_scored_at?: unknown;
}

const ACCOUNT_COLUMNS = `id, company_id, name, domain, lifecycle, currency, custom, human_owned_fields,
  owner_user_id, assignee_agent_id, tags, billing_email, phone, address, vat_number, registration_number`;
const CONTACT_COLUMNS = `id, company_id, name, emails, phones, lifecycle, custom, human_owned_fields,
            owner_user_id, assignee_agent_id, tags, next_action_kind, next_action_due_at,
            email_status, lead_fit, lead_intent, lead_urgency, lead_confidence, lead_scored_at`;

interface LinkRow {
  id: string;
  company_id: string;
  contact_id: string;
  account_id: string;
  role_label: string;
}

interface DealRow {
  id: string;
  company_id: string;
  pipeline_id: string;
  stage_id: string;
  account_id: string | null;
  contact_id: string | null;
  title: string;
  amount_minor: number | string;
  currency: string;
  owner_user_id: string | null;
  assignee_agent_id: string | null;
  tags: unknown;
  next_action_kind: string | null;
  next_action_due_at: unknown;
  custom: unknown;
  human_owned_fields: unknown;
}

interface StageRow {
  id: string;
  company_id: string;
  pipeline_id: string;
  name: string;
  kind: string;
  position: number;
}

export interface SequenceRow {
  id: string;
  company_id: string;
  name: string;
  completion_mode: string;
  delivery?: string | null;
  email_approval_issue_id?: string | null;
  email_approved_at?: unknown;
  email_approved_by?: string | null;
}

const SEQUENCE_COLUMNS = "id, company_id, name, completion_mode, delivery, email_approval_issue_id, email_approved_at, email_approved_by";

interface StepRow {
  id: string;
  company_id: string;
  sequence_id: string;
  position: number;
  delay_minutes: number;
  title: string;
  body: string;
}

interface EnrollmentRow {
  id: string;
  company_id: string;
  sequence_id: string;
  contact_id: string;
  status: string;
  step_position: number;
  next_due_at: unknown;
  open_issue_id: string | null;
  sending_key?: string | null;
  mail_thread_id?: string | null;
  mail_last_message_id?: string | null;
}

const ENROLLMENT_COLUMNS =
  "id, company_id, sequence_id, contact_id, status, step_position, next_due_at, open_issue_id, sending_key, mail_thread_id, mail_last_message_id";

export function table(ctx: PluginContext, name: string): string {
  if (!/^plugin_[a-z0-9_]+$/.test(ctx.db.namespace)) throw new Error("Unsafe namespace");
  if (!/^[a-z_]+$/.test(name)) throw new Error("Unsafe table");
  return `${ctx.db.namespace}.${name}`;
}

function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

export function asStringList(value: unknown): string[] {
  const source = typeof value === "string" ? parseJson(value) : value;
  if (!Array.isArray(source)) return [];
  return source.filter((item): item is string => typeof item === "string");
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function asIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function mapAccount(row: AccountRow): AccountDraft {
  return {
    id: row.id,
    companyId: row.company_id,
    name: row.name,
    domain: row.domain,
    billingEmail: row.billing_email ?? null,
    phone: row.phone ?? null,
    address: row.address ?? null,
    vatNumber: row.vat_number ?? null,
    registrationNumber: row.registration_number ?? null,
    lifecycle: row.lifecycle as Lifecycle,
    currency: row.currency,
    custom: asRecord(row.custom),
    humanOwned: asStringList(row.human_owned_fields),
    ownerUserId: row.owner_user_id,
    assigneeAgentId: row.assignee_agent_id,
    tags: asStringList(row.tags),
  };
}

function mapContact(row: ContactRow): ContactDraft {
  return {
    id: row.id,
    companyId: row.company_id,
    name: row.name,
    emails: asStringList(row.emails),
    phones: asStringList(row.phones),
    lifecycle: row.lifecycle as Lifecycle,
    custom: asRecord(row.custom),
    humanOwned: asStringList(row.human_owned_fields),
    ownerUserId: row.owner_user_id,
    assigneeAgentId: row.assignee_agent_id,
    tags: asStringList(row.tags),
    nextActionKind: (row.next_action_kind as NextActionKind | null) ?? null,
    nextActionDueAt: asIso(row.next_action_due_at),
    emailStatus: emailStatusOf(row.email_status),
    leadScore: mapLeadScore(row),
  };
}

function numberOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function mapLeadScore(row: ContactRow): LeadScore | null {
  const scoredAt = asIso(row.lead_scored_at);
  const fit = numberOrNull(row.lead_fit);
  const intent = numberOrNull(row.lead_intent);
  const urgency = numberOrNull(row.lead_urgency);
  if (!scoredAt || fit == null || intent == null || urgency == null) return null;
  return { fit, intent, urgency, confidence: numberOrNull(row.lead_confidence) ?? 0, scoredAt };
}

function mapDeal(row: DealRow): DealDraft {
  const amount = typeof row.amount_minor === "number" ? row.amount_minor : Number(row.amount_minor);
  return {
    id: row.id,
    companyId: row.company_id,
    pipelineId: row.pipeline_id,
    stageId: row.stage_id,
    accountId: row.account_id,
    contactId: row.contact_id,
    title: row.title,
    amountMinor: Number.isFinite(amount) ? amount : 0,
    currency: row.currency,
    ownerUserId: row.owner_user_id,
    assigneeAgentId: row.assignee_agent_id,
    tags: asStringList(row.tags),
    nextActionKind: (row.next_action_kind as NextActionKind | null) ?? null,
    nextActionDueAt: asIso(row.next_action_due_at),
    custom: asRecord(row.custom),
    humanOwned: asStringList(row.human_owned_fields),
  };
}

function mapEnrollment(row: EnrollmentRow): EnrollmentDraft {
  return {
    id: row.id,
    companyId: row.company_id,
    sequenceId: row.sequence_id,
    contactId: row.contact_id,
    status: row.status as EnrollmentDraft["status"],
    stepPosition: row.step_position,
    nextDueAt: asIso(row.next_due_at),
    openIssueId: row.open_issue_id,
    sendingKey: row.sending_key ?? null,
    mailThreadId: row.mail_thread_id ?? null,
    mailLastMessageId: row.mail_last_message_id ?? null,
  };
}

export async function grantsFor(ctx: PluginContext, recordType: RecordType, companyId: string): Promise<Map<string, Grant[]>> {
  const rows = await ctx.db.query<{ record_id: string; principal_type: PrincipalType; principal_id: string }>(
    `SELECT record_id, principal_type, principal_id
       FROM ${table(ctx, "record_grants")}
      WHERE record_type = $1
        AND (company_id = $2 OR (principal_type = 'company' AND principal_id = $2))`,
    [recordType, companyId],
  );
  const grouped = new Map<string, Grant[]>();
  for (const row of rows) {
    const list = grouped.get(row.record_id) ?? [];
    list.push({ principalType: row.principal_type, principalId: row.principal_id });
    grouped.set(row.record_id, list);
  }
  return grouped;
}

export async function listAccounts(ctx: PluginContext, companyId: string): Promise<AccountDraft[]> {
  const rows = await ctx.db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS}
       FROM ${table(ctx, "companies")}
      WHERE company_id = $1
         OR id IN (
              SELECT record_id FROM ${table(ctx, "record_grants")}
               WHERE record_type = 'company' AND principal_type = 'company' AND principal_id = $1
            )
      ORDER BY name`,
    [companyId],
  );
  return rows.map(mapAccount);
}

export async function getAccount(ctx: PluginContext, id: string): Promise<AccountDraft | null> {
  const rows = await ctx.db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS}
       FROM ${table(ctx, "companies")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] ? mapAccount(rows[0]) : null;
}

export interface HostedInfo {
  hostedCompanyId: string | null;
  hostedPlan: string | null;
}

/** The hosted-company link of a CRM company (the platform service). Kept apart from `AccountDraft` so no other save touches it. */
export async function getHosted(ctx: PluginContext, accountId: string): Promise<HostedInfo> {
  const rows = await ctx.db.query<{ hosted_company_id: string | null; hosted_plan: string | null }>(
    `SELECT hosted_company_id, hosted_plan FROM ${table(ctx, "companies")} WHERE id = $1 LIMIT 1`,
    [accountId],
  );
  return { hostedCompanyId: rows[0]?.hosted_company_id ?? null, hostedPlan: rows[0]?.hosted_plan ?? null };
}

/** Only the fields given change. The caller has validated the plan. */
export async function setHosted(ctx: PluginContext, accountId: string, patch: Partial<HostedInfo>): Promise<void> {
  const current = await getHosted(ctx, accountId);
  const next = { ...current, ...patch };
  await ctx.db.execute(`UPDATE ${table(ctx, "companies")} SET hosted_company_id = $2, hosted_plan = $3, updated_at = now() WHERE id = $1`, [accountId, next.hostedCompanyId, next.hostedPlan]);
}

export async function insertAccount(ctx: PluginContext, account: AccountDraft): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "companies")}
      (id, company_id, name, domain, lifecycle, currency, custom, human_owned_fields, owner_user_id, assignee_agent_id, tags,
       billing_email, phone, address, vat_number, registration_number)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11::jsonb, $12, $13, $14, $15, $16)`,
    [
      account.id,
      account.companyId,
      account.name,
      account.domain,
      account.lifecycle,
      account.currency,
      json(account.custom),
      json(account.humanOwned),
      account.ownerUserId,
      account.assigneeAgentId,
      json(account.tags),
      account.billingEmail,
      account.phone,
      account.address,
      account.vatNumber,
      account.registrationNumber,
    ],
  );
}

export async function saveAccount(ctx: PluginContext, account: AccountDraft): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "companies")}
        SET name = $2, domain = $3, lifecycle = $4, currency = $5, custom = $6::jsonb,
            human_owned_fields = $7::jsonb, tags = $8::jsonb,
            billing_email = $9, phone = $10, address = $11, vat_number = $12, registration_number = $13,
            updated_at = now()
      WHERE id = $1`,
    [
      account.id,
      account.name,
      account.domain,
      account.lifecycle,
      account.currency,
      json(account.custom),
      json(account.humanOwned),
      json(account.tags),
      account.billingEmail,
      account.phone,
      account.address,
      account.vatNumber,
      account.registrationNumber,
    ],
  );
}

export async function listContacts(ctx: PluginContext, companyId: string): Promise<ContactDraft[]> {
  const rows = await ctx.db.query<ContactRow>(
    `SELECT ${CONTACT_COLUMNS}
       FROM ${table(ctx, "contacts")}
      WHERE company_id = $1
         OR id IN (
              SELECT record_id FROM ${table(ctx, "record_grants")}
               WHERE record_type = 'contact' AND principal_type = 'company' AND principal_id = $1
            )
      ORDER BY name`,
    [companyId],
  );
  return rows.map(mapContact);
}

export async function getContact(ctx: PluginContext, id: string): Promise<ContactDraft | null> {
  const rows = await ctx.db.query<ContactRow>(
    `SELECT ${CONTACT_COLUMNS}
       FROM ${table(ctx, "contacts")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] ? mapContact(rows[0]) : null;
}

export async function insertContact(ctx: PluginContext, contact: ContactDraft): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "contacts")}
      (id, company_id, name, emails, phones, lifecycle, custom, human_owned_fields, owner_user_id,
       assignee_agent_id, tags, next_action_kind, next_action_due_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7::jsonb, $8::jsonb, $9, $10, $11::jsonb, $12, $13)`,
    [
      contact.id,
      contact.companyId,
      contact.name,
      json(contact.emails),
      json(contact.phones),
      contact.lifecycle,
      json(contact.custom),
      json(contact.humanOwned),
      contact.ownerUserId,
      contact.assigneeAgentId,
      json(contact.tags),
      contact.nextActionKind,
      contact.nextActionDueAt,
    ],
  );
}

/**
 * Inserts several contacts in one statement (one statement is all-or-nothing; the SDK has no transaction), for a limited
 * person's import: the rows were all checked before this runs.
 */
export async function insertContacts(ctx: PluginContext, contacts: readonly ContactDraft[]): Promise<void> {
  if (contacts.length === 0) return;
  const params: unknown[] = [];
  const tuples = contacts.map((contact) => {
    const at = params.length;
    params.push(
      contact.id, contact.companyId, contact.name, json(contact.emails), json(contact.phones), contact.lifecycle, json(contact.custom),
      json(contact.humanOwned), contact.ownerUserId, contact.assigneeAgentId, json(contact.tags), contact.nextActionKind, contact.nextActionDueAt,
    );
    const n = (offset: number) => `$${at + offset}`;
    return `(${n(1)}, ${n(2)}, ${n(3)}, ${n(4)}::jsonb, ${n(5)}::jsonb, ${n(6)}, ${n(7)}::jsonb, ${n(8)}::jsonb, ${n(9)}, ${n(10)}, ${n(11)}::jsonb, ${n(12)}, ${n(13)})`;
  });
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "contacts")}
      (id, company_id, name, emails, phones, lifecycle, custom, human_owned_fields, owner_user_id,
       assignee_agent_id, tags, next_action_kind, next_action_due_at)
     VALUES ${tuples.join(", ")}`,
    params,
  );
}

/** Deletes contacts (and their links) by id inside one workspace: undoes an import whose links could not be written. */
export async function removeContacts(ctx: PluginContext, companyId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await ctx.db.execute(
    `DELETE FROM ${table(ctx, "contact_companies")} WHERE company_id = $1 AND contact_id IN (SELECT jsonb_array_elements_text($2::jsonb))`,
    [companyId, json(ids)],
  );
  await ctx.db.execute(
    `DELETE FROM ${table(ctx, "contacts")} WHERE company_id = $1 AND id IN (SELECT jsonb_array_elements_text($2::jsonb))`,
    [companyId, json(ids)],
  );
}

export async function saveContact(ctx: PluginContext, contact: ContactDraft): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "contacts")}
        SET name = $2, emails = $3::jsonb, phones = $4::jsonb, lifecycle = $5, custom = $6::jsonb,
            human_owned_fields = $7::jsonb, tags = $8::jsonb, next_action_kind = $9, next_action_due_at = $10,
            updated_at = now()
      WHERE id = $1`,
    [
      contact.id,
      contact.name,
      json(contact.emails),
      json(contact.phones),
      contact.lifecycle,
      json(contact.custom),
      json(contact.humanOwned),
      json(contact.tags),
      contact.nextActionKind,
      contact.nextActionDueAt,
    ],
  );
}

/** Inserts a contact unless one with its id exists (a newsletter subscriber's id comes from the address). True when this call inserted it. */
export async function insertContactOnce(ctx: PluginContext, contact: ContactDraft): Promise<boolean> {
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "contacts")}
      (id, company_id, name, emails, lifecycle, custom, tags)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [contact.id, contact.companyId, contact.name, json(contact.emails), contact.lifecycle, json(contact.custom), json(contact.tags)],
  );
  return (res?.rowCount ?? 0) > 0;
}

/**
 * Appends each tag the contact does not have yet (compared case-insensitively) in one statement, so an edit made after the
 * contact was read is never overwritten (`saveContact` writes the whole row with no version check). It ignores who owns the
 * tags field: a newsletter tag records consent. Other tags stay as written. True when a tag was added.
 */
export async function addContactTags(ctx: PluginContext, companyId: string, contactId: string, tags: readonly string[]): Promise<boolean> {
  const missing = `FROM jsonb_array_elements_text($3::jsonb) WITH ORDINALITY AS t(tag, n)
          WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.tags) AS e(tag) WHERE lower(e.tag) = lower(t.tag))`;
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "contacts")} c
        SET tags = c.tags || (SELECT COALESCE(jsonb_agg(t.tag ORDER BY t.n), '[]'::jsonb) ${missing}), updated_at = now()
      WHERE c.id = $1 AND c.company_id = $2 AND EXISTS (SELECT 1 ${missing})`,
    [contactId, companyId, json(tags)],
  );
  return (res?.rowCount ?? 0) > 0;
}

export async function listLinks(ctx: PluginContext, companyId: string): Promise<LinkDraft[]> {
  const rows = await ctx.db.query<LinkRow>(
    `SELECT id, company_id, contact_id, account_id, role_label
       FROM ${table(ctx, "contact_companies")}
      WHERE company_id = $1
      ORDER BY created_at`,
    [companyId],
  );
  return rows.map((row) => ({
    id: row.id,
    companyId: row.company_id,
    contactId: row.contact_id,
    accountId: row.account_id,
    roleLabel: row.role_label,
  }));
}

export async function insertLink(ctx: PluginContext, link: LinkDraft): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "contact_companies")}
      (id, company_id, contact_id, account_id, role_label)
     VALUES ($1, $2, $3, $4, $5)`,
    [link.id, link.companyId, link.contactId, link.accountId, link.roleLabel],
  );
}

/** Several contact-company links in one statement. */
export async function insertLinks(ctx: PluginContext, links: readonly LinkDraft[]): Promise<void> {
  if (links.length === 0) return;
  const params: unknown[] = [];
  const tuples = links.map((link) => {
    const at = params.length;
    params.push(link.id, link.companyId, link.contactId, link.accountId, link.roleLabel);
    return `($${at + 1}, $${at + 2}, $${at + 3}, $${at + 4}, $${at + 5})`;
  });
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "contact_companies")}
      (id, company_id, contact_id, account_id, role_label)
     VALUES ${tuples.join(", ")}`,
    params,
  );
}

export async function insertFacts(
  ctx: PluginContext,
  companyId: string,
  recordType: RecordType,
  recordId: string,
  facts: FactDraft[],
): Promise<void> {
  for (const fact of facts) {
    await ctx.db.execute(
      `INSERT INTO ${table(ctx, "facts")}
        (id, company_id, record_type, record_id, field_key, value, source, refused)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [randomUUID(), companyId, recordType, recordId, fact.fieldKey, json(fact.value), fact.source, fact.refused],
    );
  }
}

export async function insertActivity(
  ctx: PluginContext,
  input: { companyId: string; recordType: RecordType; recordId: string; kind: string; body: string; issueId?: string | null; meta?: Record<string, unknown> | null },
): Promise<string> {
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "activities")}
      (id, company_id, record_type, record_id, kind, body, issue_id, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [id, input.companyId, input.recordType, input.recordId, input.kind, input.body, input.issueId ?? null, input.meta ? json(input.meta) : null],
  );
  return id;
}

export interface ActivityOut { id: string; recordType: string; recordId: string; kind: string; body: string; issueId: string | null; createdAt: string; meta: Record<string, unknown> }

function activityOut(row: ActivityRow): ActivityOut {
  return {
    id: row.id,
    recordType: row.record_type,
    recordId: row.record_id,
    kind: row.kind,
    body: row.body,
    issueId: row.issue_id,
    createdAt: row.created_at == null ? "" : new Date(String(row.created_at)).toISOString(),
    meta: asRecord(row.meta),
  };
}

/** Every activity in the workspace since `sinceIso`, newest first (the sales desk and the overview charts). */
export async function activitiesSince(ctx: PluginContext, companyId: string, sinceIso: string, limit = 5000): Promise<ActivityOut[]> {
  const rows = await ctx.db.query<ActivityRow>(
    `SELECT id, company_id, record_type, record_id, kind, body, issue_id, created_at, meta
       FROM ${table(ctx, "activities")}
      WHERE company_id = $1 AND created_at >= $2
      ORDER BY created_at DESC
      LIMIT $3`,
    [companyId, sinceIso, limit],
  );
  return rows.map(activityOut);
}

/** The newest activities of one kind in the workspace (e.g. the agents' briefs), newest first. */
export async function latestActivitiesOfKind(ctx: PluginContext, companyId: string, kind: string, limit = 500): Promise<ActivityOut[]> {
  const rows = await ctx.db.query<ActivityRow>(
    `SELECT id, company_id, record_type, record_id, kind, body, issue_id, created_at, meta
       FROM ${table(ctx, "activities")}
      WHERE company_id = $1 AND kind = $2
      ORDER BY created_at DESC
      LIMIT $3`,
    [companyId, kind, limit],
  );
  return rows.map(activityOut);
}

export async function insertGrant(
  ctx: PluginContext,
  input: { companyId: string; recordType: RecordType; recordId: string; principalType: PrincipalType; principalId: string },
): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "record_grants")}
      (id, company_id, record_type, record_id, principal_type, principal_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (record_type, record_id, principal_type, principal_id) DO NOTHING`,
    [randomUUID(), input.companyId, input.recordType, input.recordId, input.principalType, input.principalId],
  );
}

export async function listDeals(ctx: PluginContext, companyId: string): Promise<DealDraft[]> {
  const rows = await ctx.db.query<DealRow>(
    `SELECT id, company_id, pipeline_id, stage_id, account_id, contact_id, title, amount_minor, currency,
            owner_user_id, assignee_agent_id, tags, next_action_kind, next_action_due_at, custom, human_owned_fields
       FROM ${table(ctx, "deals")}
      WHERE company_id = $1
         OR id IN (
              SELECT record_id FROM ${table(ctx, "record_grants")}
               WHERE record_type = 'deal' AND principal_type = 'company' AND principal_id = $1
            )
      ORDER BY created_at DESC`,
    [companyId],
  );
  return rows.map(mapDeal);
}

/** Created and last-updated times of these deals or contacts, for the overview charts (read only). */
export async function recordDates(ctx: PluginContext, kind: "deals" | "contacts", ids: string[]): Promise<Array<{ id: string; createdAt: string | null; updatedAt: string | null }>> {
  if (ids.length === 0) return [];
  const rows = await ctx.db.query<{ id: string; created_at: unknown; updated_at: unknown }>(
    `SELECT id, created_at, updated_at
       FROM ${table(ctx, kind)}
      WHERE id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)))`,
    [JSON.stringify(ids)],
  );
  return rows.map((row) => ({ id: row.id, createdAt: asIso(row.created_at), updatedAt: asIso(row.updated_at) }));
}

export async function getDeal(ctx: PluginContext, id: string): Promise<DealDraft | null> {
  const rows = await ctx.db.query<DealRow>(
    `SELECT id, company_id, pipeline_id, stage_id, account_id, contact_id, title, amount_minor, currency,
            owner_user_id, assignee_agent_id, tags, next_action_kind, next_action_due_at, custom, human_owned_fields
       FROM ${table(ctx, "deals")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] ? mapDeal(rows[0]) : null;
}

/**
 * SQL for the id of the company's default pipeline: the oldest one that has at least one stage (a row left empty by a failed
 * create is never the default). `companyRef` is a `$n` placeholder bound to the company id.
 */
export function defaultPipelineSql(ctx: PluginContext, companyRef = "$1"): string {
  return `(SELECT dp.id FROM ${table(ctx, "pipelines")} dp
            WHERE dp.company_id = ${companyRef}
              AND EXISTS (SELECT 1 FROM ${table(ctx, "pipeline_stages")} vs WHERE vs.pipeline_id = dp.id)
            ORDER BY dp.created_at, dp.id LIMIT 1)`;
}

export interface PipelineRow {
  id: string;
  name: string;
  isDefault: boolean;
}

/** The company's pipelines that have stages, oldest first; the first is the default (the same rule as `defaultPipelineSql`). */
export async function listPipelines(ctx: PluginContext, companyId: string): Promise<PipelineRow[]> {
  const [pipelines, stages] = await Promise.all([
    ctx.db.query<{ id: string; name: string }>(
      `SELECT id, name FROM ${table(ctx, "pipelines")} WHERE company_id = $1 ORDER BY created_at, id`,
      [companyId],
    ),
    listCompanyStages(ctx, companyId),
  ]);
  const staged = new Set(stages.map((stage) => stage.pipeline_id));
  return pipelines.filter((row) => staged.has(row.id)).map((row, index) => ({ id: row.id, name: row.name, isDefault: index === 0 }));
}

export async function defaultPipelineId(ctx: PluginContext, companyId: string): Promise<string | null> {
  return (await listPipelines(ctx, companyId))[0]?.id ?? null;
}

/** Every stage of every pipeline of the company (classification: open, won or lost). */
export async function listCompanyStages(ctx: PluginContext, companyId: string): Promise<StageRow[]> {
  return ctx.db.query<StageRow>(
    `SELECT id, company_id, pipeline_id, name, kind, position
       FROM ${table(ctx, "pipeline_stages")}
      WHERE company_id = $1
      ORDER BY position`,
    [companyId],
  );
}

/** A visible pipeline of this company by id or by name (case-insensitive). */
export async function resolvePipeline(ctx: PluginContext, companyId: string, value: string): Promise<PipelineRow> {
  const all = await listPipelines(ctx, companyId);
  const wanted = value.trim();
  const byId = all.find((row) => row.id === wanted);
  if (byId) return byId;
  const byName = all.filter((row) => row.name.trim().toLowerCase() === wanted.toLowerCase());
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) throw new Error(`More than one pipeline is named "${wanted}"; use its id`);
  throw new Error(`Pipeline "${wanted}" was not found. Pipelines: ${all.map((row) => row.name).join(", ") || "none"}`);
}

/** Writes all the stages in one statement (positions as given), so a failure leaves none of them. */
export async function insertStages(
  ctx: PluginContext,
  companyId: string,
  pipelineId: string,
  stages: ReadonlyArray<{ name: string; kind: string; position: number }>,
): Promise<void> {
  if (stages.length === 0) return;
  const params: unknown[] = [];
  const tuples = stages.map((stage) => {
    const base = params.length;
    params.push(randomUUID(), companyId, pipelineId, stage.name, stage.kind, stage.position);
    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`;
  });
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "pipeline_stages")} (id, company_id, pipeline_id, name, kind, position) VALUES ${tuples.join(", ")}`,
    params,
  );
}

/** Writes a pipeline row with no stages (invisible until `insertStages` succeeds). */
export async function insertPipeline(ctx: PluginContext, companyId: string, pipelineId: string, name: string): Promise<void> {
  await ctx.db.execute(`INSERT INTO ${table(ctx, "pipelines")} (id, company_id, name) VALUES ($1, $2, $3)`, [pipelineId, companyId, name]);
}

/** Removes a pipeline row of this company (cleanup after a failed stage insert). */
export async function deletePipeline(ctx: PluginContext, companyId: string, pipelineId: string): Promise<void> {
  await ctx.db.execute(`DELETE FROM ${table(ctx, "pipelines")} WHERE id = $1 AND company_id = $2`, [pipelineId, companyId]);
}

/** The default pipeline and its first open stage; an empty company gets "Sales" with the default stages. */
export async function ensurePipeline(ctx: PluginContext, companyId: string): Promise<{ pipelineId: string; openStageId: string }> {
  let pipelineId = await defaultPipelineId(ctx, companyId);
  if (!pipelineId) {
    pipelineId = randomUUID();
    await ctx.db.execute(
      `INSERT INTO ${table(ctx, "pipelines")} (id, company_id, name) VALUES ($1, $2, 'Sales')`,
      [pipelineId, companyId],
    );
    try {
      await insertStages(ctx, companyId, pipelineId, DEFAULT_STAGES);
    } catch (error) {
      await ctx.db.execute(`DELETE FROM ${table(ctx, "pipelines")} WHERE id = $1`, [pipelineId]).catch(() => undefined);
      throw error;
    }
  }
  const stages = await listStages(ctx, pipelineId);
  const open = stages.find((stage) => stage.kind === "open") ?? stages[0];
  if (!open) throw new Error("Pipeline has no stages");
  return { pipelineId, openStageId: open.id };
}

export async function listStages(ctx: PluginContext, pipelineId: string): Promise<StageRow[]> {
  return ctx.db.query<StageRow>(
    `SELECT id, company_id, pipeline_id, name, kind, position
       FROM ${table(ctx, "pipeline_stages")}
      WHERE pipeline_id = $1
      ORDER BY position`,
    [pipelineId],
  );
}

export async function getStage(ctx: PluginContext, stageId: string): Promise<StageRow | null> {
  const rows = await ctx.db.query<StageRow>(
    `SELECT id, company_id, pipeline_id, name, kind, position
       FROM ${table(ctx, "pipeline_stages")} WHERE id = $1 LIMIT 1`,
    [stageId],
  );
  return rows[0] ?? null;
}

export async function insertDeal(ctx: PluginContext, deal: DealDraft): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "deals")}
      (id, company_id, pipeline_id, stage_id, account_id, contact_id, title, amount_minor, currency,
       owner_user_id, assignee_agent_id, tags, next_action_kind, next_action_due_at, custom, human_owned_fields)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15::jsonb, $16::jsonb)`,
    [
      deal.id,
      deal.companyId,
      deal.pipelineId,
      deal.stageId,
      deal.accountId,
      deal.contactId,
      deal.title,
      deal.amountMinor,
      deal.currency,
      deal.ownerUserId,
      deal.assigneeAgentId,
      json(deal.tags),
      deal.nextActionKind,
      deal.nextActionDueAt,
      json(deal.custom),
      json(deal.humanOwned),
    ],
  );
}

export async function saveDeal(ctx: PluginContext, deal: DealDraft): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "deals")}
        SET stage_id = $2, title = $3, amount_minor = $4, currency = $5, tags = $6::jsonb,
            next_action_kind = $7, next_action_due_at = $8, custom = $9::jsonb,
            human_owned_fields = $10::jsonb, account_id = $11, contact_id = $12, pipeline_id = $13, updated_at = now()
      WHERE id = $1`,
    [
      deal.id,
      deal.stageId,
      deal.title,
      deal.amountMinor,
      deal.currency,
      json(deal.tags),
      deal.nextActionKind,
      deal.nextActionDueAt,
      json(deal.custom),
      json(deal.humanOwned),
      deal.accountId,
      deal.contactId,
      deal.pipelineId,
    ],
  );
}

/** The pipeline a deal belongs to: its stage's (a legacy row's own `pipeline_id` may disagree), else its own column. */
export async function dealPipelineId(ctx: PluginContext, deal: Pick<DealDraft, "pipelineId" | "stageId">): Promise<string> {
  return (await getStage(ctx, deal.stageId))?.pipeline_id ?? deal.pipelineId;
}

export async function stopEnrollmentsForContact(ctx: PluginContext, companyId: string, contactId: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "enrollments")}
        SET status = 'stopped', updated_at = now()
      WHERE company_id = $1 AND contact_id = $2 AND status = 'running'`,
    [companyId, contactId],
  );
}

export async function listSequences(ctx: PluginContext, companyId: string): Promise<SequenceRow[]> {
  return ctx.db.query<SequenceRow>(
    `SELECT ${SEQUENCE_COLUMNS} FROM ${table(ctx, "sequences")} WHERE company_id = $1 ORDER BY name`,
    [companyId],
  );
}

export async function getSequence(ctx: PluginContext, id: string): Promise<SequenceRow | null> {
  const rows = await ctx.db.query<SequenceRow>(
    `SELECT ${SEQUENCE_COLUMNS} FROM ${table(ctx, "sequences")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] ?? null;
}

export async function insertSequence(
  ctx: PluginContext,
  input: { id: string; companyId: string; name: string; completionMode: string },
): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "sequences")} (id, company_id, name, completion_mode) VALUES ($1, $2, $3, $4)`,
    [input.id, input.companyId, input.name, input.completionMode],
  );
}

export function sequenceDelivery(row: SequenceRow): SequenceDelivery {
  return deliveryOf(row.delivery);
}

export function sequenceEmailApproved(row: SequenceRow): boolean {
  return row.email_approved_at != null && row.email_approved_at !== "";
}

export async function saveSequenceDelivery(
  ctx: PluginContext,
  input: { id: string; delivery: SequenceDelivery; approvalIssueId: string | null },
): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "sequences")} SET delivery = $2, email_approval_issue_id = $3 WHERE id = $1`,
    [input.id, input.delivery, input.approvalIssueId],
  );
}

/** First approval wins; later approvals are no-ops. */
export async function approveSequenceEmail(ctx: PluginContext, id: string, approvedBy: string): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "sequences")} SET email_approved_at = now(), email_approved_by = $2 WHERE id = $1 AND email_approved_at IS NULL`,
    [id, approvedBy],
  );
  return (res?.rowCount ?? 0) > 0;
}

export async function sequenceByApprovalIssue(ctx: PluginContext, issueId: string): Promise<SequenceRow | null> {
  const rows = await ctx.db.query<SequenceRow>(
    `SELECT ${SEQUENCE_COLUMNS} FROM ${table(ctx, "sequences")} WHERE email_approval_issue_id = $1 LIMIT 1`,
    [issueId],
  );
  return rows[0] ?? null;
}

export async function listSteps(ctx: PluginContext, sequenceId: string): Promise<SequenceStepDraft[]> {
  const rows = await ctx.db.query<StepRow>(
    `SELECT id, company_id, sequence_id, position, delay_minutes, title, body
       FROM ${table(ctx, "sequence_steps")} WHERE sequence_id = $1 ORDER BY position`,
    [sequenceId],
  );
  return rows.map((row) => ({
    position: row.position,
    delayMinutes: row.delay_minutes,
    title: row.title,
    body: row.body,
  }));
}

export async function insertStep(
  ctx: PluginContext,
  input: { companyId: string; sequenceId: string; step: SequenceStepDraft },
): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "sequence_steps")}
      (id, company_id, sequence_id, position, delay_minutes, title, body)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), input.companyId, input.sequenceId, input.step.position, input.step.delayMinutes, input.step.title, input.step.body],
  );
}

export async function enrollmentsForContact(ctx: PluginContext, sequenceId: string, contactId: string): Promise<EnrollmentDraft[]> {
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS}
       FROM ${table(ctx, "enrollments")}
      WHERE sequence_id = $1 AND contact_id = $2`,
    [sequenceId, contactId],
  );
  return rows.map(mapEnrollment);
}

/** A sequence's enrollments in the order they started (the sequence drawer lists them). */
export async function enrollmentsForSequence(ctx: PluginContext, companyId: string, sequenceId: string): Promise<EnrollmentDraft[]> {
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS}
       FROM ${table(ctx, "enrollments")}
      WHERE company_id = $1 AND sequence_id = $2
      ORDER BY created_at
      LIMIT 200`,
    [companyId, sequenceId],
  );
  return rows.map(mapEnrollment);
}

export async function insertEnrollment(ctx: PluginContext, enrollment: EnrollmentDraft): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "enrollments")}
      (id, company_id, sequence_id, contact_id, status, step_position, next_due_at, open_issue_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      enrollment.id,
      enrollment.companyId,
      enrollment.sequenceId,
      enrollment.contactId,
      enrollment.status,
      enrollment.stepPosition,
      enrollment.nextDueAt,
      enrollment.openIssueId,
    ],
  );
}

export async function saveEnrollment(ctx: PluginContext, enrollment: EnrollmentDraft): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "enrollments")}
        SET status = $2, step_position = $3, next_due_at = $4, open_issue_id = $5, sending_key = $6,
            mail_thread_id = $7, mail_last_message_id = $8, updated_at = now()
      WHERE id = $1`,
    [
      enrollment.id,
      enrollment.status,
      enrollment.stepPosition,
      enrollment.nextDueAt,
      enrollment.openIssueId,
      enrollment.sendingKey ?? null,
      enrollment.mailThreadId ?? null,
      enrollment.mailLastMessageId ?? null,
    ],
  );
}

/** Moves only the next due time of a running enrollment (never touches a send in flight). */
export async function pushEnrollmentDue(ctx: PluginContext, id: string, nextDueAt: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "enrollments")} SET next_due_at = $2, updated_at = now() WHERE id = $1 AND status = 'running'`,
    [id, nextDueAt],
  );
}

export async function enrollmentById(ctx: PluginContext, id: string): Promise<EnrollmentDraft | null> {
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS} FROM ${table(ctx, "enrollments")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] ? mapEnrollment(rows[0]) : null;
}

/** Every running enrollment of one contact, across sequences. */
export async function runningEnrollmentsForContact(ctx: PluginContext, companyId: string, contactId: string): Promise<EnrollmentDraft[]> {
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS}
       FROM ${table(ctx, "enrollments")}
      WHERE company_id = $1 AND contact_id = $2 AND status = 'running'
      ORDER BY created_at`,
    [companyId, contactId],
  );
  return rows.map(mapEnrollment);
}

/** Running enrollments whose step email the outbox gave up on (no answer after every retry). */
export async function enrollmentsWithFailedSend(ctx: PluginContext): Promise<Array<EnrollmentDraft & { lastError: string | null }>> {
  const rows = await ctx.db.query<EnrollmentRow & { last_error: string | null }>(
    `SELECT e.id, e.company_id, e.sequence_id, e.contact_id, e.status, e.step_position, e.next_due_at, e.open_issue_id,
            e.sending_key, e.mail_thread_id, e.mail_last_message_id, o.last_error
       FROM ${table(ctx, "enrollments")} e
       JOIN ${table(ctx, "outbox")} o ON o.key = e.sending_key
      WHERE e.status = 'running' AND o.status = 'failed'
      LIMIT 200`,
  );
  return rows.map((row) => ({ ...mapEnrollment(row), lastError: row.last_error ?? null }));
}

export async function dueEnrollments(ctx: PluginContext): Promise<EnrollmentDraft[]> {
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS}
       FROM ${table(ctx, "enrollments")}
      WHERE status = 'running' AND open_issue_id IS NULL AND sending_key IS NULL AND next_due_at IS NOT NULL AND next_due_at <= now()`,
  );
  return rows.map(mapEnrollment);
}

export async function enrollmentByIssue(ctx: PluginContext, issueId: string): Promise<EnrollmentDraft | null> {
  const rows = await ctx.db.query<EnrollmentRow>(
    `SELECT ${ENROLLMENT_COLUMNS}
       FROM ${table(ctx, "enrollments")}
      WHERE open_issue_id = $1 AND status = 'running'
      LIMIT 1`,
    [issueId],
  );
  return rows[0] ? mapEnrollment(rows[0]) : null;
}

export async function defineField(
  ctx: PluginContext,
  input: { companyId: string; recordType: RecordType; fieldKey: string; label: string; fieldType: string },
): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "field_defs")}
      (id, company_id, record_type, field_key, label, field_type)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (company_id, record_type, field_key) DO NOTHING`,
    [randomUUID(), input.companyId, input.recordType, input.fieldKey, input.label, input.fieldType],
  );
}

export function stageKind(value: string): StageKind {
  if (value === "won" || value === "lost" || value === "open") return value;
  return "open";
}

interface ProductRow {
  id: string;
  company_id: string;
  name: string;
  description: string;
  unit_amount_minor: number | string;
  currency: string;
  is_active: boolean;
}

interface ActivityRow {
  id: string;
  company_id: string;
  record_type: string;
  record_id: string;
  kind: string;
  body: string;
  issue_id: string | null;
  created_at: unknown;
  meta?: unknown;
}

function mapProduct(row: ProductRow): ProductDraft {
  const amount = typeof row.unit_amount_minor === "number" ? row.unit_amount_minor : Number(row.unit_amount_minor);
  return {
    id: row.id,
    companyId: row.company_id,
    name: row.name,
    description: row.description,
    unitAmountMinor: Number.isFinite(amount) ? amount : 0,
    currency: row.currency,
    isActive: row.is_active,
  };
}

export async function listProducts(ctx: PluginContext, companyId: string): Promise<ProductDraft[]> {
  const rows = await ctx.db.query<ProductRow>(
    `SELECT id, company_id, name, description, unit_amount_minor, currency, is_active
       FROM ${table(ctx, "products")}
      WHERE company_id = $1
      ORDER BY name`,
    [companyId],
  );
  return rows.map(mapProduct);
}

export async function getProduct(ctx: PluginContext, id: string): Promise<ProductDraft | null> {
  const rows = await ctx.db.query<ProductRow>(
    `SELECT id, company_id, name, description, unit_amount_minor, currency, is_active
       FROM ${table(ctx, "products")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows[0] ? mapProduct(rows[0]) : null;
}

export async function insertProduct(ctx: PluginContext, product: ProductDraft): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "products")}
      (id, company_id, name, description, unit_amount_minor, currency, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [product.id, product.companyId, product.name, product.description, product.unitAmountMinor, product.currency, product.isActive],
  );
}

export async function saveProduct(ctx: PluginContext, product: ProductDraft): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "products")}
        SET name = $2, description = $3, unit_amount_minor = $4, currency = $5, is_active = $6, updated_at = now()
      WHERE id = $1`,
    [product.id, product.name, product.description, product.unitAmountMinor, product.currency, product.isActive],
  );
}

/**
 * Insert an activity once per `sourceKey` (events may arrive twice). Returns
 * false when an activity with that key already exists.
 */
export async function insertActivityOnce(
  ctx: PluginContext,
  input: {
    companyId: string;
    recordType: RecordType;
    recordId: string;
    kind: string;
    body: string;
    sourceKey: string;
    meta?: Record<string, unknown> | null;
    issueId?: string | null;
  },
): Promise<boolean> {
  const res = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "activities")}
      (id, company_id, record_type, record_id, kind, body, issue_id, meta, source_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
     ON CONFLICT (source_key) WHERE source_key IS NOT NULL DO NOTHING`,
    [
      randomUUID(),
      input.companyId,
      input.recordType,
      input.recordId,
      input.kind,
      input.body,
      input.issueId ?? null,
      input.meta ? json(input.meta) : null,
      input.sourceKey,
    ],
  );
  return (res?.rowCount ?? 0) > 0;
}

/**
 * Look up the activity ID by source_key (for deduplication and ack emission).
 * Returns null if not found.
 */
export async function getActivityIdBySourceKey(
  ctx: PluginContext,
  companyId: string,
  sourceKey: string,
): Promise<string | null> {
  const rows = await ctx.db.query<{ id: string }>(
    `SELECT id FROM ${table(ctx, "activities")}
      WHERE company_id = $1 AND source_key = $2
      LIMIT 1`,
    [companyId, sourceKey],
  );
  return rows[0]?.id ?? null;
}

/** The most matches a dedupe read returns when it must see every one (a limited person's: his match may sit behind others'). */
export const ALL_MATCHES = 10_000;

/**
 * Contacts in this workspace with this email address (case-insensitive),
 * oldest first so the match is deterministic. `limit` 10 unless the caller needs every match (`ALL_MATCHES`).
 */
export async function contactsByEmail(ctx: PluginContext, companyId: string, email: string, limit = 10): Promise<ContactDraft[]> {
  const rows = await ctx.db.query<ContactRow>(
    `SELECT ${CONTACT_COLUMNS}
       FROM ${table(ctx, "contacts")} c
      WHERE c.company_id = $1
        AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.emails) AS e(value) WHERE lower(trim(e.value)) = $2)
      ORDER BY c.created_at, c.id
      LIMIT ${Math.max(1, Math.trunc(limit))}`,
    [companyId, email.trim().toLowerCase()],
  );
  return rows.map(mapContact);
}

/** Contacts with a phone whose last 9 digits match (kit-free `phoneMatchKey`), oldest first. */
export async function contactsByPhone(ctx: PluginContext, companyId: string, phoneKey: string, limit = 10): Promise<ContactDraft[]> {
  const rows = await ctx.db.query<ContactRow>(
    `SELECT ${CONTACT_COLUMNS}
       FROM ${table(ctx, "contacts")} c
      WHERE c.company_id = $1
        AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.phones) AS p(value) WHERE right(regexp_replace(p.value, '\\D', '', 'g'), 9) = $2)
      ORDER BY c.created_at, c.id
      LIMIT ${Math.max(1, Math.trunc(limit))}`,
    [companyId, phoneKey],
  );
  return rows.map(mapContact);
}

/** Companies with this website domain (compared without scheme or `www.`), else this exact name; oldest first. */
export async function companiesByDomainOrName(ctx: PluginContext, companyId: string, domain: string | null, name: string): Promise<AccountDraft[]> {
  const rows = await ctx.db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS}
       FROM ${table(ctx, "companies")} a
      WHERE a.company_id = $1
        AND (($2::text IS NOT NULL
              AND regexp_replace(split_part(regexp_replace(lower(trim(coalesce(a.domain, ''))), '^[a-z][a-z0-9+.-]*://', ''), '/', 1), '^www\\.', '') = $2)
             OR lower(trim(a.name)) = $3)
      ORDER BY (($2::text IS NOT NULL
              AND regexp_replace(split_part(regexp_replace(lower(trim(coalesce(a.domain, ''))), '^[a-z][a-z0-9+.-]*://', ''), '/', 1), '^www\\.', '') = $2)) DESC,
               a.created_at, a.id
      LIMIT 10`,
    [companyId, domain, name.trim().toLowerCase()],
  );
  return rows.map(mapAccount);
}

/**
 * Contacts with this social handle (`<platform>:<handle>`, lower case) in
 * `custom.handles`, oldest first. Written by the lead intake.
 */
export async function contactsByHandle(ctx: PluginContext, companyId: string, handleKey: string): Promise<ContactDraft[]> {
  const rows = await ctx.db.query<ContactRow>(
    `SELECT ${CONTACT_COLUMNS}
       FROM ${table(ctx, "contacts")} c
      WHERE c.company_id = $1 AND c.custom -> 'handles' @> $2::jsonb
      ORDER BY c.created_at, c.id
      LIMIT 10`,
    [companyId, JSON.stringify([handleKey])],
  );
  return rows.map(mapContact);
}

export async function saveEmailStatus(ctx: PluginContext, contactId: string, status: EmailStatus): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "contacts")} SET email_status = $2, updated_at = now() WHERE id = $1`,
    [contactId, status],
  );
}

export async function saveLeadScore(ctx: PluginContext, contactId: string, score: Omit<LeadScore, "scoredAt">): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "contacts")}
        SET lead_fit = $2, lead_intent = $3, lead_urgency = $4, lead_confidence = $5, lead_scored_at = now()
      WHERE id = $1`,
    [contactId, score.fit, score.intent, score.urgency, score.confidence],
  );
}

/** The contact's company links with the company name, oldest first. */
export async function contactCompanyLinks(
  ctx: PluginContext,
  contactId: string,
): Promise<Array<{ accountId: string; name: string; roleLabel: string }>> {
  const rows = await ctx.db.query<{ account_id: string; name: string; role_label: string }>(
    `SELECT l.account_id, a.name, l.role_label
       FROM ${table(ctx, "contact_companies")} l
       JOIN ${table(ctx, "companies")} a ON a.id = l.account_id
      WHERE l.contact_id = $1
      ORDER BY l.created_at
      LIMIT 5`,
    [contactId],
  );
  return rows.map((row) => ({ accountId: row.account_id, name: row.name, roleLabel: row.role_label }));
}

export async function markDecisionActed(ctx: PluginContext, decisionId: string): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "decisions")} SET acted = true WHERE id = $1`, [decisionId]);
}

/** Keep a transient send error on a pending outbox row (the redeliver job retries it). */
export async function noteOutboxError(ctx: PluginContext, key: string, error: string): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "outbox")} SET last_error = $2 WHERE key = $1 AND status = 'pending'`, [key, error.slice(0, 500)]);
}

export async function listActivities(
  ctx: PluginContext,
  recordType: RecordType,
  recordId: string,
  limit = 50,
): Promise<Array<{ id: string; kind: string; body: string; issueId: string | null; createdAt: string; threadId: string | null }>> {
  const rows = await ctx.db.query<ActivityRow>(
    `SELECT id, company_id, record_type, record_id, kind, body, issue_id, created_at, meta
       FROM ${table(ctx, "activities")}
      WHERE record_type = $1 AND record_id = $2
      ORDER BY created_at DESC
      LIMIT $3`,
    [recordType, recordId, limit],
  );
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    body: row.body,
    issueId: row.issue_id,
    createdAt: row.created_at == null ? "" : String(row.created_at),
    threadId: threadIdOf(row.meta),
  }));
}

function threadIdOf(meta: unknown): string | null {
  const value = asRecord(meta).threadId;
  return typeof value === "string" && value ? value : null;
}

export async function contactEngagement(
  ctx: PluginContext,
  contactId: string,
): Promise<{ activityCount: number; lastActivityAt: string | null }> {
  const rows = await ctx.db.query<{ count: string | number; last_at: unknown }>(
    `SELECT count(*) AS count, max(created_at) AS last_at
       FROM ${table(ctx, "activities")}
      WHERE record_type = 'contact' AND record_id = $1`,
    [contactId],
  );
  const row = rows[0];
  if (!row) return { activityCount: 0, lastActivityAt: null };
  return {
    activityCount: Number(row.count ?? 0),
    lastActivityAt: row.last_at == null ? null : String(row.last_at),
  };
}

export async function findDuplicateContacts(ctx: PluginContext, companyId: string): Promise<Array<{ id: string; name: string; emails: string[] }>> {
  const rows = await ctx.db.query<{ id: string; name: string; emails: unknown }>(
    `SELECT id, name, emails FROM ${table(ctx, "contacts")} WHERE company_id = $1`,
    [companyId],
  );
  return rows.map((row) => ({ id: row.id, name: row.name, emails: asStringList(row.emails) }));
}

/**
 * Company links, record grants and running enrollments are uniquely indexed per
 * contact, so a row the primary already holds cannot simply be moved onto it.
 * Clear the duplicate's copies first: the primary already carries the same link
 * or grant, and a second run of the same sequence is stopped rather than lost.
 */
async function clearRowsThePrimaryAlreadyHas(
  ctx: PluginContext,
  input: { companyId: string; primaryId: string; duplicateId: string },
): Promise<void> {
  const { companyId, primaryId, duplicateId } = input;

  const linksOf = (contactId: string) =>
    ctx.db.query<{ id: string; account_id: string }>(
      `SELECT id, account_id FROM ${table(ctx, "contact_companies")} WHERE company_id = $1 AND contact_id = $2`,
      [companyId, contactId],
    );
  const primaryAccounts = new Set((await linksOf(primaryId)).map((row) => row.account_id));
  for (const link of await linksOf(duplicateId)) {
    if (!primaryAccounts.has(link.account_id)) continue;
    await ctx.db.execute(`DELETE FROM ${table(ctx, "contact_companies")} WHERE id = $1`, [link.id]);
  }

  const grantsOf = (contactId: string) =>
    ctx.db.query<{ id: string; principal_type: string; principal_id: string }>(
      `SELECT id, principal_type, principal_id FROM ${table(ctx, "record_grants")}
        WHERE company_id = $1 AND record_type = 'contact' AND record_id = $2`,
      [companyId, contactId],
    );
  const principalKey = (row: { principal_type: string; principal_id: string }) => `${row.principal_type}:${row.principal_id}`;
  const primaryPrincipals = new Set((await grantsOf(primaryId)).map(principalKey));
  for (const grant of await grantsOf(duplicateId)) {
    if (!primaryPrincipals.has(principalKey(grant))) continue;
    await ctx.db.execute(`DELETE FROM ${table(ctx, "record_grants")} WHERE id = $1`, [grant.id]);
  }

  const runningOf = (contactId: string) =>
    ctx.db.query<{ id: string; sequence_id: string }>(
      `SELECT id, sequence_id FROM ${table(ctx, "enrollments")}
        WHERE company_id = $1 AND contact_id = $2 AND status = 'running'`,
      [companyId, contactId],
    );
  const primarySequences = new Set((await runningOf(primaryId)).map((row) => row.sequence_id));
  for (const enrollment of await runningOf(duplicateId)) {
    if (!primarySequences.has(enrollment.sequence_id)) continue;
    await ctx.db.execute(
      `UPDATE ${table(ctx, "enrollments")} SET status = 'stopped', updated_at = now() WHERE id = $1`,
      [enrollment.id],
    );
  }
}

export async function mergeContacts(
  ctx: PluginContext,
  input: { companyId: string; primaryId: string; duplicateId: string },
): Promise<void> {
  const { companyId, primaryId, duplicateId } = input;
  await clearRowsThePrimaryAlreadyHas(ctx, input);
  // Move links, deals, activities, facts, and enrollments to the primary.
  await ctx.db.execute(
    `UPDATE ${table(ctx, "contact_companies")} SET contact_id = $1 WHERE company_id = $2 AND contact_id = $3`,
    [primaryId, companyId, duplicateId],
  );
  await ctx.db.execute(
    `UPDATE ${table(ctx, "deals")} SET contact_id = $1 WHERE company_id = $2 AND contact_id = $3`,
    [primaryId, companyId, duplicateId],
  );
  await ctx.db.execute(
    `UPDATE ${table(ctx, "activities")} SET record_id = $1 WHERE company_id = $2 AND record_type = 'contact' AND record_id = $3`,
    [primaryId, companyId, duplicateId],
  );
  await ctx.db.execute(
    `UPDATE ${table(ctx, "facts")} SET record_id = $1 WHERE company_id = $2 AND record_type = 'contact' AND record_id = $3`,
    [primaryId, companyId, duplicateId],
  );
  await ctx.db.execute(
    `UPDATE ${table(ctx, "enrollments")} SET contact_id = $1 WHERE company_id = $2 AND contact_id = $3`,
    [primaryId, companyId, duplicateId],
  );
  await ctx.db.execute(
    `UPDATE ${table(ctx, "record_grants")} SET record_id = $1 WHERE company_id = $2 AND record_type = 'contact' AND record_id = $3`,
    [primaryId, companyId, duplicateId],
  );
  // Delete the duplicate.
  await ctx.db.execute(
    `DELETE FROM ${table(ctx, "contacts")} WHERE id = $1 AND company_id = $2`,
    [duplicateId, companyId],
  );
}

export interface SavedViewRow {
  id: string;
  company_id: string;
  name: string;
  record_type: string;
  filters: unknown;
  created_by_user_id: string | null;
}

export async function listSavedViews(ctx: PluginContext, companyId: string): Promise<SavedViewRow[]> {
  return ctx.db.query<SavedViewRow>(
    `SELECT id, company_id, name, record_type, filters, created_by_user_id
       FROM ${table(ctx, "saved_views")}
      WHERE company_id = $1
      ORDER BY name`,
    [companyId],
  );
}

export async function insertSavedView(ctx: PluginContext, view: SavedViewRow): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "saved_views")}
      (id, company_id, name, record_type, filters, created_by_user_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [view.id, view.company_id, view.name, view.record_type, JSON.stringify(view.filters ?? {}), view.created_by_user_id],
  );
}

export async function deleteSavedView(ctx: PluginContext, companyId: string, id: string): Promise<boolean> {
  const result = await ctx.db.execute(
    `DELETE FROM ${table(ctx, "saved_views")} WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  return result != null;
}

export async function listFacts(
  ctx: PluginContext,
  recordType: RecordType,
  recordId: string,
  limit = 100,
): Promise<Array<{ fieldKey: string; value: unknown; source: string; refused: boolean; createdAt: string }>> {
  const rows = await ctx.db.query<{ field_key: string; value: unknown; source: string; refused: boolean; created_at: unknown }>(
    `SELECT field_key, value, source, refused, created_at
       FROM ${table(ctx, "facts")}
      WHERE record_type = $1 AND record_id = $2
      ORDER BY created_at DESC
      LIMIT $3`,
    [recordType, recordId, limit],
  );
  return rows.map((row) => ({
    fieldKey: row.field_key,
    value: asRecord(row.value),
    source: row.source,
    refused: row.refused,
    createdAt: row.created_at == null ? "" : String(row.created_at),
  }));
}

export interface DealProductRow {
  id: string;
  company_id: string;
  deal_id: string;
  product_id: string;
  quantity: number | string;
  unit_amount_minor: number | string;
}

export async function insertDealProduct(ctx: PluginContext, row: DealProductRow): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "deal_products")}
      (id, company_id, deal_id, product_id, quantity, unit_amount_minor)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (deal_id, product_id) DO NOTHING`,
    [row.id, row.company_id, row.deal_id, row.product_id, Number(row.quantity), Number(row.unit_amount_minor)],
  );
}

export async function listDealProducts(ctx: PluginContext, dealId: string): Promise<DealProductRow[]> {
  return ctx.db.query<DealProductRow>(
    `SELECT id, company_id, deal_id, product_id, quantity, unit_amount_minor
       FROM ${table(ctx, "deal_products")} WHERE deal_id = $1 ORDER BY created_at`,
    [dealId],
  );
}

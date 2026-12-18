import { randomUUID } from "node:crypto";
import type { LeadScore } from "./lead-levels.js";

/**
 * Lifecycle `lead` is read in more than one place (the Cockpit counts, the reply
 * router, the done-check). EVERY reader of lifecycle `lead` that counts leads must
 * leave out newsletter subscribers: use `NOT_NEWSLETTER_ORIGIN_SQL` in SQL or
 * `isNewsletterOrigin` in TypeScript. A subscriber stops being one when a real lead
 * form clears `custom.origin` (`handleLead`). `tests/lifecycle-lead-readers.spec.ts`
 * fails on a reader that is neither the helper nor on its allowlist.
 */
export const NEWSLETTER_ORIGIN = "newsletter";

/** SQL condition for a `contacts` query: not a newsletter subscriber. */
export const NOT_NEWSLETTER_ORIGIN_SQL = `COALESCE(custom ->> 'origin', '') <> '${NEWSLETTER_ORIGIN}'`;

/** The same condition for a contact already in memory. */
export const isNewsletterOrigin = (custom: unknown): boolean =>
  typeof custom === "object" && custom !== null && (custom as Record<string, unknown>).origin === NEWSLETTER_ORIGIN;

export const LIFECYCLES = ["lead", "prospect", "customer", "churned"] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];

export const STAGE_KINDS = ["open", "won", "lost"] as const;
export type StageKind = (typeof STAGE_KINDS)[number];

/** A deal's status is its stage's kind. */
export const DEAL_STATUSES = STAGE_KINDS;

/** find-records: what to search, and the most results one call returns. */
export const FIND_KINDS = ["company", "contact", "any"] as const;
export const FIND_MAX = 25;

export const NEXT_ACTIONS = ["call", "email", "meet"] as const;
export type NextActionKind = (typeof NEXT_ACTIONS)[number];

export const RECORD_TYPES = ["contact", "company", "deal"] as const;
export type RecordType = (typeof RECORD_TYPES)[number];

export const PRINCIPAL_TYPES = ["user", "agent", "company"] as const;
export type PrincipalType = (typeof PRINCIPAL_TYPES)[number];

export const COMPLETION_MODES = ["manual", "sent"] as const;
export type CompletionMode = (typeof COMPLETION_MODES)[number];

/** How a due sequence step reaches the contact: a Paperclip issue for a person, or an email from the Mailbox. */
export const SEQUENCE_DELIVERIES = ["issue", "email"] as const;
export type SequenceDelivery = (typeof SEQUENCE_DELIVERIES)[number];

/** Whether we may email a contact. Bounced and unsubscribed contacts are never emailed by a sequence. */
export const EMAIL_STATUSES = ["ok", "bounced", "unsubscribed"] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

/**
 * Timeline entries people and agents log. System entries (lead_captured, email_sent, deal_won…) are written by the CRM itself.
 * `brief` (0.37.0) is an agent's talking points for the next call or email: the sales desk shows the newest one on the record.
 */
export const ACTIVITY_KINDS = ["note", "call", "meeting", "email", "message", "task", "brief"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export function assertActivityKind(value: unknown): ActivityKind {
  if (value == null || value === "") return "note";
  if (typeof value !== "string" || !(ACTIVITY_KINDS as readonly string[]).includes(value)) {
    throw new CrmError(`Activity kind must be ${ACTIVITY_KINDS.join(", ")}`);
  }
  return value as ActivityKind;
}

/** Types an extra (custom) field can have. */
export const FIELD_TYPES = ["text", "number", "date", "boolean", "url"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export function assertFieldType(value: unknown): FieldType {
  if (value == null || value === "") return "text";
  if (typeof value !== "string" || !(FIELD_TYPES as readonly string[]).includes(value)) {
    throw new CrmError(`Field type must be ${FIELD_TYPES.join(", ")}`);
  }
  return value as FieldType;
}

export const LOCAL_BOARD_USER_ID = "local-board";

export class CrmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CrmError";
  }
}

export interface Viewer {
  companyId: string;
  userId: string | null;
  agentId: string | null;
  role: string | null;
  runId?: string | null;
  /**
   * Access stage B (PAR-12581, B-D3): the CRM companies a limited person may see, from the guard's `linked`
   * decision (only under `enforce`). Absent or null: scope `all`, today's rule.
   */
  linkedCompanyIds?: readonly string[] | null;
}

/**
 * The cause of a wake a viewer's call makes (PAR-17088): the agent's run when an agent's tool call made it (the run and
 * its agent), else the signed-in person, else nobody (a host job, or an agent id with no run, which the host refuses).
 */
export function wakeCauseOf(viewer: Pick<Viewer, "userId" | "agentId" | "runId">): { actorUserId?: string; actorRunId?: string; actorAgentId?: string } | undefined {
  if (viewer.runId && viewer.agentId) return { actorRunId: viewer.runId, actorAgentId: viewer.agentId };
  if (viewer.userId) return { actorUserId: viewer.userId };
  return undefined;
}

export interface Grant {
  principalType: PrincipalType;
  principalId: string;
}

export interface RecordAccess {
  companyId: string;
  ownerUserId: string | null;
  assigneeAgentId: string | null;
}

export interface FactDraft {
  fieldKey: string;
  value: unknown;
  source: string;
  refused: boolean;
}

export interface AccountDraft {
  id: string;
  companyId: string;
  name: string;
  domain: string | null;
  billingEmail: string | null;
  phone: string | null;
  address: string | null;
  vatNumber: string | null;
  registrationNumber: string | null;
  lifecycle: Lifecycle;
  currency: string;
  custom: Record<string, unknown>;
  humanOwned: string[];
  ownerUserId: string | null;
  assigneeAgentId: string | null;
  tags: string[];
}

export interface ContactDraft {
  id: string;
  companyId: string;
  name: string;
  emails: string[];
  phones: string[];
  lifecycle: Lifecycle;
  custom: Record<string, unknown>;
  humanOwned: string[];
  ownerUserId: string | null;
  assigneeAgentId: string | null;
  tags: string[];
  nextActionKind: NextActionKind | null;
  nextActionDueAt: string | null;
  /** Read from the row; written only by the reply handler. */
  emailStatus?: EmailStatus;
  /** Jev lead score, when one has been taken. */
  leadScore?: LeadScore | null;
}

export interface LinkDraft {
  id: string;
  companyId: string;
  contactId: string;
  accountId: string;
  roleLabel: string;
}

export interface DealDraft {
  id: string;
  companyId: string;
  pipelineId: string;
  stageId: string;
  accountId: string | null;
  contactId: string | null;
  title: string;
  amountMinor: number;
  currency: string;
  ownerUserId: string | null;
  assigneeAgentId: string | null;
  tags: string[];
  nextActionKind: NextActionKind | null;
  nextActionDueAt: string | null;
  custom: Record<string, unknown>;
  humanOwned: string[];
}

export interface EnrollmentDraft {
  id: string;
  companyId: string;
  sequenceId: string;
  contactId: string;
  status: "running" | "stopped" | "done";
  stepPosition: number;
  nextDueAt: string | null;
  openIssueId: string | null;
  /** Outbox key of the step email waiting for the Mailbox's result. */
  sendingKey?: string | null;
  /** Gmail thread of the last email sent, so follow-ups stay in one thread. */
  mailThreadId?: string | null;
  mailLastMessageId?: string | null;
}

export interface ProductDraft {
  id: string;
  companyId: string;
  name: string;
  description: string;
  unitAmountMinor: number;
  currency: string;
  isActive: boolean;
}

export interface ScoreBreakdown {
  total: number;
  parts: Array<{ label: string; points: number }>;
}

export interface ScoreInput {
  lifecycle: Lifecycle;
  hasEmail: boolean;
  hasPhone: boolean;
  hasNextAction: boolean;
  activityCount: number;
  lastActivityAt: string | null;
  tags: string[];
  now: string;
}

export interface SequenceStepDraft {
  position: number;
  delayMinutes: number;
  title: string;
  body: string;
}

export interface PatchResult {
  columns: Record<string, unknown>;
  custom: Record<string, unknown>;
  facts: FactDraft[];
  refused: string[];
}

export const BILLING_KEYS = ["billingEmail", "phone", "address", "vatNumber", "registrationNumber"] as const;
export type BillingKey = (typeof BILLING_KEYS)[number];
const ACCOUNT_COLUMNS = ["name", "domain", "lifecycle", "currency", "tags", ...BILLING_KEYS];
const CONTACT_COLUMNS = ["name", "emails", "phones", "lifecycle", "tags", "nextActionKind", "nextActionDueAt"];
const DEAL_COLUMNS = ["title", "amountMinor", "currency", "stageId", "tags", "nextActionKind", "nextActionDueAt"];

export function columnKeysFor(recordType: RecordType): string[] {
  if (recordType === "company") return ACCOUNT_COLUMNS;
  if (recordType === "contact") return CONTACT_COLUMNS;
  return DEAL_COLUMNS;
}

export function isEmptyValue(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

export function assertLifecycle(value: string): Lifecycle {
  if (!LIFECYCLES.includes(value as Lifecycle)) {
    throw new CrmError("Lifecycle must be lead, prospect, customer, or churned");
  }
  return value as Lifecycle;
}

export function assertCurrency(value: string): string {
  const code = value.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new CrmError("Currency must be a 3-letter code");
  return code;
}

export function assertAmountMinor(value: unknown): number {
  const amount = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(amount) || amount < 0) {
    throw new CrmError("Amount must be a non-negative integer in minor units");
  }
  return amount;
}

export function assertNextAction(value: unknown): NextActionKind | null {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !NEXT_ACTIONS.includes(value as NextActionKind)) {
    throw new CrmError("Next action must be call, email, or meet");
  }
  return value as NextActionKind;
}

export function assertRecordType(value: string): RecordType {
  if (!RECORD_TYPES.includes(value as RecordType)) {
    throw new CrmError("Record type must be contact, company, or deal");
  }
  return value as RecordType;
}

export function assertPrincipalType(value: string): PrincipalType {
  if (!PRINCIPAL_TYPES.includes(value as PrincipalType)) {
    throw new CrmError("Principal type must be user, agent, or company");
  }
  return value as PrincipalType;
}

/**
 * `belongsTo`: the CRM companies the record is part of (a company: itself; a contact: its linked companies; a deal:
 * its company). Read only under a `linked` decision (B-D3): then a record is visible when it belongs to one of his
 * companies, he owns it, or a user grant shared it with him. Role, agent assignment, agent grants and grants to the
 * whole workspace do not open it (his agent would read records outside his companies).
 */
export function canSeeRecord(viewer: Viewer, record: RecordAccess, grants: Grant[], belongsTo: readonly string[] = []): boolean {
  const inWorkspace = record.companyId === viewer.companyId;
  const linked = viewer.linkedCompanyIds;
  if (linked) {
    if (!inWorkspace) return false;
    if (belongsTo.some((id) => linked.includes(id))) return true;
    if (!viewer.userId) return false;
    return record.ownerUserId === viewer.userId || grants.some((grant) => grant.principalType === "user" && grant.principalId === viewer.userId);
  }
  if (inWorkspace && (viewer.role === "owner" || viewer.role === "admin")) return true;
  if (inWorkspace && viewer.userId && record.ownerUserId === viewer.userId) return true;
  if (viewer.agentId && record.assigneeAgentId === viewer.agentId) return true;
  if (viewer.userId && grants.some((grant) => grant.principalType === "user" && grant.principalId === viewer.userId)) {
    return true;
  }
  if (viewer.agentId && grants.some((grant) => grant.principalType === "agent" && grant.principalId === viewer.agentId)) {
    return true;
  }
  if (grants.some((grant) => grant.principalType === "company" && grant.principalId === viewer.companyId)) {
    return true;
  }
  return false;
}

export interface RecordSets {
  accounts: AccountDraft[];
  contacts: ContactDraft[];
  deals: DealDraft[];
  links: LinkDraft[];
}
export type GrantsById = ReadonlyMap<string, Grant[]>;

/**
 * The records of `all` this viewer may see: every list (load, find, desk, export, ...) and every `require*` under a
 * `linked` decision reads this one rule. Scope `all`: each record by `canSeeRecord`, links of visible contacts
 * (today's rule). `linked` (B-D3): a contact belongs to its linked companies, a deal to its company, or (no company)
 * to its contact when that contact is visible; a link is kept only when both ends are visible, so a contact's other
 * company is not named to him.
 */
export function visibleSets(
  viewer: Viewer,
  all: RecordSets,
  grants: { company: GrantsById; contact: GrantsById; deal: GrantsById },
): RecordSets {
  const g = (map: GrantsById, id: string) => map.get(id) ?? [];
  if (!viewer.linkedCompanyIds) {
    const contacts = all.contacts.filter((row) => canSeeRecord(viewer, row, g(grants.contact, row.id)));
    const contactIds = new Set(contacts.map((row) => row.id));
    return {
      accounts: all.accounts.filter((row) => canSeeRecord(viewer, row, g(grants.company, row.id))),
      contacts,
      deals: all.deals.filter((row) => canSeeRecord(viewer, row, g(grants.deal, row.id))),
      links: all.links.filter((link) => contactIds.has(link.contactId)),
    };
  }
  const companiesOf = new Map<string, string[]>();
  for (const link of all.links) companiesOf.set(link.contactId, [...(companiesOf.get(link.contactId) ?? []), link.accountId]);
  const accounts = all.accounts.filter((row) => canSeeRecord(viewer, row, g(grants.company, row.id), [row.id]));
  const contacts = all.contacts.filter((row) => canSeeRecord(viewer, row, g(grants.contact, row.id), companiesOf.get(row.id) ?? []));
  const accountIds = new Set(accounts.map((row) => row.id));
  const contactIds = new Set(contacts.map((row) => row.id));
  const deals = all.deals.filter((row) =>
    canSeeRecord(viewer, row, g(grants.deal, row.id), row.accountId ? [row.accountId] : [])
    || (row.accountId == null && row.contactId != null && contactIds.has(row.contactId) && row.companyId === viewer.companyId));
  const links = all.links.filter((link) => contactIds.has(link.contactId) && accountIds.has(link.accountId));
  return { accounts, contacts, deals, links };
}

/** Throws instead of returning a redacted record. */
export function requireVisible<T extends RecordAccess>(viewer: Viewer, record: T, grants: Grant[]): T {
  if (!canSeeRecord(viewer, record, grants)) throw new CrmError("Record is not visible");
  return record;
}

export function applyFieldPatch(input: {
  columns: Record<string, unknown>;
  custom: Record<string, unknown>;
  humanOwned: string[];
  columnKeys: string[];
  patch: Record<string, unknown>;
  source: "agent" | "human";
}): PatchResult {
  const columns = { ...input.columns };
  const custom = { ...input.custom };
  const facts: FactDraft[] = [];
  const refused: string[] = [];
  const owned = new Set(input.humanOwned);

  for (const [key, value] of Object.entries(input.patch)) {
    if (key === "humanOwned" || key === "id" || key === "companyId") {
      if (input.source === "agent") {
        refused.push(key);
        facts.push({ fieldKey: key, value, source: input.source, refused: true });
      }
      continue;
    }
    const current = input.columnKeys.includes(key) ? input.columns[key] : input.custom[key];
    if (input.source === "agent" && owned.has(key) && !isEmptyValue(current)) {
      refused.push(key);
      facts.push({ fieldKey: key, value, source: input.source, refused: true });
      continue;
    }
    if (input.columnKeys.includes(key)) columns[key] = value;
    else custom[key] = value;
    facts.push({ fieldKey: key, value, source: input.source, refused: false });
  }

  return { columns, custom, facts, refused };
}

const BILLING_LIMITS: Record<BillingKey, number> = { billingEmail: 254, phone: 64, address: 500, vatNumber: 64, registrationNumber: 64 };
const BILLING_LABELS: Record<BillingKey, string> = {
  billingEmail: "Billing email",
  phone: "Phone",
  address: "Address",
  vatNumber: "VAT number",
  registrationNumber: "Registration number",
};

/** Trims; empty is null. The email is lowercased and must look like one; the address keeps its line breaks. VAT and registration numbers are not format-checked (clients may be foreign). */
export function normalizeBillingField(key: BillingKey, value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string") throw new CrmError(`${BILLING_LABELS[key]} must be text`);
  let text = value.trim();
  if (key === "address") text = text.replace(/\r\n?/g, "\n");
  if (!text) return null;
  if (key === "billingEmail") {
    text = normalizeEmail(text);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) throw new CrmError("Billing email is not a valid email address");
  }
  if (text.length > BILLING_LIMITS[key]) throw new CrmError(`${BILLING_LABELS[key]} must be at most ${BILLING_LIMITS[key]} characters`);
  return text;
}

export function createAccount(input: {
  companyId: string;
  name: string;
  domain?: string | null;
  billingEmail?: string | null;
  phone?: string | null;
  address?: string | null;
  vatNumber?: string | null;
  registrationNumber?: string | null;
  lifecycle?: string;
  currency?: string;
  custom?: Record<string, unknown>;
  ownerUserId?: string | null;
  assigneeAgentId?: string | null;
  tags?: string[];
  id?: string;
}): AccountDraft {
  const name = input.name.trim();
  if (!name) throw new CrmError("Company name is required");
  return {
    id: input.id ?? randomUUID(),
    companyId: input.companyId,
    name,
    domain: input.domain?.trim() || null,
    billingEmail: normalizeBillingField("billingEmail", input.billingEmail),
    phone: normalizeBillingField("phone", input.phone),
    address: normalizeBillingField("address", input.address),
    vatNumber: normalizeBillingField("vatNumber", input.vatNumber),
    registrationNumber: normalizeBillingField("registrationNumber", input.registrationNumber),
    lifecycle: assertLifecycle(input.lifecycle ?? "lead"),
    currency: assertCurrency(input.currency ?? "ZAR"),
    custom: input.custom ?? {},
    humanOwned: [],
    ownerUserId: input.ownerUserId ?? null,
    assigneeAgentId: input.assigneeAgentId ?? null,
    tags: input.tags ?? [],
  };
}

export function createContact(input: {
  companyId: string;
  name: string;
  emails?: string[];
  phones?: string[];
  lifecycle?: string;
  custom?: Record<string, unknown>;
  ownerUserId?: string | null;
  assigneeAgentId?: string | null;
  tags?: string[];
  nextActionKind?: unknown;
  nextActionDueAt?: string | null;
  id?: string;
}): ContactDraft {
  const name = input.name.trim();
  if (!name) throw new CrmError("Contact name is required");
  return {
    id: input.id ?? randomUUID(),
    companyId: input.companyId,
    name,
    emails: cleanStrings(input.emails),
    phones: cleanStrings(input.phones),
    lifecycle: assertLifecycle(input.lifecycle ?? "lead"),
    custom: input.custom ?? {},
    humanOwned: [],
    ownerUserId: input.ownerUserId ?? null,
    assigneeAgentId: input.assigneeAgentId ?? null,
    tags: input.tags ?? [],
    nextActionKind: assertNextAction(input.nextActionKind),
    nextActionDueAt: input.nextActionDueAt ?? null,
  };
}

export function linkContact(input: {
  companyId: string;
  contactId: string;
  accountId: string;
  roleLabel?: string;
  id?: string;
}): LinkDraft {
  if (!input.contactId || !input.accountId) throw new CrmError("A link needs a contact and a company");
  const roleLabel = (input.roleLabel ?? "staff").trim();
  if (!roleLabel) throw new CrmError("Link role is required");
  return {
    id: input.id ?? randomUUID(),
    companyId: input.companyId,
    contactId: input.contactId,
    accountId: input.accountId,
    roleLabel,
  };
}

export function assertCanEnroll(existing: Array<{ status: string }>): void {
  if (existing.some((row) => row.status === "running")) {
    throw new CrmError("Contact already has a running enrollment in this sequence");
  }
}

export function stageStopsEnrollments(kind: string): boolean {
  return kind === "won" || kind === "lost";
}

export function stopRunningEnrollments<T extends { status: string }>(rows: T[], stageKind: string): T[] {
  if (!stageStopsEnrollments(stageKind)) return rows;
  return rows.map((row) => (row.status === "running" ? { ...row, status: "stopped" } : row));
}

export function startEnrollment(input: {
  companyId: string;
  sequenceId: string;
  contactId: string;
  existing: Array<{ status: string }>;
  steps: SequenceStepDraft[];
  now: Date;
  id?: string;
}): EnrollmentDraft {
  assertCanEnroll(input.existing);
  const first = [...input.steps].sort((a, b) => a.position - b.position)[0];
  if (!first) throw new CrmError("Sequence has no steps");
  return {
    id: input.id ?? randomUUID(),
    companyId: input.companyId,
    sequenceId: input.sequenceId,
    contactId: input.contactId,
    status: "running",
    stepPosition: first.position,
    nextDueAt: new Date(input.now.getTime() + first.delayMinutes * 60_000).toISOString(),
    openIssueId: null,
  };
}

export function canCompleteStep(input: {
  completionMode: CompletionMode;
  issueStatus: string | null;
  sentConfirmed: boolean;
}): boolean {
  if (input.completionMode === "manual") return input.issueStatus === "done";
  return input.sentConfirmed;
}

export function advanceEnrollment(
  enrollment: EnrollmentDraft,
  steps: SequenceStepDraft[],
  now: Date,
): EnrollmentDraft {
  const later = steps
    .filter((step) => step.position > enrollment.stepPosition)
    .sort((a, b) => a.position - b.position);
  const next = later[0];
  if (!next) {
    return { ...enrollment, status: "done", openIssueId: null, nextDueAt: null };
  }
  return {
    ...enrollment,
    status: "running",
    stepPosition: next.position,
    openIssueId: null,
    nextDueAt: new Date(now.getTime() + next.delayMinutes * 60_000).toISOString(),
  };
}

/**
 * The issue for a due step done by hand. Marking it done moves the contact to
 * the next step (for `sent` sequences: only once the message really went out).
 */
export function sequenceIssueCopy(
  contactName: string,
  step: SequenceStepDraft,
  context?: { contactId: string; sequenceName: string; stepCount: number; completionMode: CompletionMode; body?: string; link?: string | null },
): { title: string; description: string } {
  const title = `${step.title}: ${contactName}`;
  if (!context) return { title, description: step.body };
  const done = context.completionMode === "sent"
    ? "Mark this issue done only once the message has really been sent: that moves the contact to the next step."
    : "Mark this issue done when the step is done: that moves the contact to the next step.";
  return {
    title,
    description: [
      `Sequence "${context.sequenceName}", step ${step.position} of ${context.stepCount}, for \`contact:${context.contactId}\` (${contactName}).`,
      "",
      (context.body ?? step.body).trim() || "(no step text)",
      "",
      `Do the step, log what happened (\`log-activity\`), then: ${done}`,
      "Email you write yourself is marketing email: say who we are, add an opt-out line, and skip anyone whose email status is not ok.",
      "**Done when** the step is logged on them (or their sequence stopped). Closing checks it.",
      ...(context.link ? ["", `Contact: ${context.link}`] : []),
    ].join("\n"),
  };
}

export const DEFAULT_STAGES: Array<{ name: string; kind: StageKind; position: number }> = [
  { name: "Discovery", kind: "open", position: 0 },
  { name: "Proposal", kind: "open", position: 1 },
  { name: "Negotiation", kind: "open", position: 2 },
  { name: "Won", kind: "won", position: 3 },
  { name: "Lost", kind: "lost", position: 4 },
];

export function assertSharePrincipal(principalType: PrincipalType): void {
  if (principalType === "company") {
    throw new CrmError("Company grants are created from an accepted partner link");
  }
}

export function createProduct(input: {
  companyId: string;
  name: string;
  description?: string;
  unitAmountMinor?: number;
  currency?: string;
  isActive?: boolean;
  id?: string;
}): ProductDraft {
  const name = input.name.trim();
  if (!name) throw new CrmError("Product name is required");
  return {
    id: input.id ?? randomUUID(),
    companyId: input.companyId,
    name,
    description: (input.description ?? "").trim(),
    unitAmountMinor: assertAmountMinor(input.unitAmountMinor ?? 0),
    currency: assertCurrency(input.currency ?? "ZAR"),
    isActive: input.isActive ?? true,
  };
}

const LIFECYCLE_SCORE: Record<Lifecycle, number> = {
  lead: 10,
  prospect: 30,
  customer: 50,
  churned: 5,
};

const HOT_TAGS = new Set(["hot", "priority", "vip", "urgent"]);

/**
 * A transparent 0-100 lead score. Higher is warmer. The breakdown lets the
 * UI and agents explain why a contact is scored the way they are.
 */
export function scoreContact(input: ScoreInput): ScoreBreakdown {
  const parts: Array<{ label: string; points: number }> = [];
  const push = (label: string, points: number) => {
    if (points > 0) parts.push({ label, points });
  };

  push("Lifecycle", LIFECYCLE_SCORE[input.lifecycle] ?? 0);

  if (input.hasEmail) push("Email on file", 5);
  if (input.hasPhone) push("Phone on file", 5);
  if (input.hasNextAction) push("Next action scheduled", 10);

  if (input.activityCount >= 3) push("Active engagement", 15);
  else if (input.activityCount >= 1) push("Some engagement", 8);

  if (input.lastActivityAt) {
    const days = Math.max(0, (Date.parse(input.now) - Date.parse(input.lastActivityAt)) / 86_400_000);
    if (days <= 7) push("Engaged this week", 20);
    else if (days <= 30) push("Engaged this month", 10);
  }

  if (input.tags.some((tag) => HOT_TAGS.has(tag.toLowerCase()))) push("Priority tag", 10);

  const total = Math.min(100, parts.reduce((sum, part) => sum + part.points, 0));
  return { total, parts };
}

export function scoreBand(total: number): "cold" | "warm" | "hot" {
  if (total >= 60) return "hot";
  if (total >= 30) return "warm";
  return "cold";
}

export function assertProductName(value: string): string {
  const name = value.trim();
  if (!name) throw new CrmError("Product name is required");
  return name;
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

/** Unique normalized emails, in order. */
export function normalizeEmails(values: string[]): string[] {
  return [...new Set(values.map(normalizeEmail).filter(Boolean))];
}

/**
 * The part of a phone number that survives formatting: its last 9 digits
 * (`082 123 4567`, `+27 82 123 4567` and `27821234567` all give `821234567`).
 * Null for numbers too short to match safely.
 */
export function phoneMatchKey(value: string): string | null {
  const digits = value.replace(/\D/g, "");
  return digits.length >= 9 ? digits.slice(-9) : null;
}

/** A website as a comparable domain: `https://www.Acme.co.za/about` gives `acme.co.za`. */
export function normalizeDomain(value: string | null | undefined): string | null {
  if (!value) return null;
  const host = value.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0]!.split("@").pop()!.split(":")[0]!.replace(/^www\./, "").replace(/\.$/, "");
  return host.includes(".") ? host : null;
}

/** A name that is really a placeholder: empty, an email address, a handle or "New lead". */
function placeholderName(name: string): boolean {
  const n = name.trim();
  return !n || n.includes("@") || n.toLowerCase() === "new lead";
}

function ownedAndSet(humanOwned: string[], field: string, value: unknown): boolean {
  if (!humanOwned.includes(field)) return false;
  if (Array.isArray(value)) return value.length > 0;
  return value !== null && value !== undefined && value !== "";
}

export interface ContactFill {
  name?: string;
  emails?: string[];
  phones?: string[];
  tags?: string[];
  custom?: Record<string, unknown>;
  nextActionKind?: NextActionKind | null;
  nextActionDueAt?: string | null;
}

/**
 * Folds new details into an existing contact instead of creating a second
 * one. Only fills what is empty and adds what is missing: a set value, and a
 * field a person owns, keep theirs. Returns the fields that changed.
 */
export function fillContact(existing: ContactDraft, incoming: ContactFill): string[] {
  const changed: string[] = [];
  const owned = existing.humanOwned;
  if (incoming.name?.trim() && placeholderName(existing.name) && !placeholderName(incoming.name) && !owned.includes("name")) {
    existing.name = incoming.name.trim();
    changed.push("name");
  }
  const addList = (field: "emails" | "phones" | "tags", add: string[], same: (a: string, b: string) => boolean) => {
    if (ownedAndSet(owned, field, existing[field])) return;
    const extra = add.filter((v) => v && !existing[field].some((have) => same(have, v)));
    if (extra.length) {
      existing[field] = [...existing[field], ...extra];
      changed.push(field);
    }
  };
  addList("emails", normalizeEmails(incoming.emails ?? []), (a, b) => normalizeEmail(a) === b);
  addList("phones", (incoming.phones ?? []).map((p) => p.trim()).filter(Boolean), (a, b) => {
    const ka = phoneMatchKey(a);
    return ka ? ka === phoneMatchKey(b) : a === b;
  });
  addList("tags", (incoming.tags ?? []).map((t) => t.trim()).filter(Boolean), (a, b) => a.toLowerCase() === b.toLowerCase());
  for (const [key, value] of Object.entries(incoming.custom ?? {})) {
    if (value === null || value === undefined || value === "") continue;
    const current = existing.custom[key];
    if (current !== null && current !== undefined && current !== "") continue;
    existing.custom = { ...existing.custom, [key]: value };
    changed.push(key);
  }
  if (incoming.nextActionKind && !existing.nextActionKind && !owned.includes("nextActionKind")) {
    existing.nextActionKind = incoming.nextActionKind;
    existing.nextActionDueAt = incoming.nextActionDueAt ?? existing.nextActionDueAt;
    changed.push("nextActionKind");
  }
  return changed;
}

/** Contacts grouped by a shared email (exact duplicates), in the order found. */
export function duplicateGroups(contacts: Array<{ id: string; name: string; emails: string[] }>): Array<{ email: string; contacts: Array<{ id: string; name: string }> }> {
  const byEmail = new Map<string, Array<{ id: string; name: string }>>();
  for (const contact of contacts) {
    for (const email of normalizeEmails(contact.emails)) {
      const list = byEmail.get(email) ?? [];
      if (!list.some((c) => c.id === contact.id)) list.push({ id: contact.id, name: contact.name });
      byEmail.set(email, list);
    }
  }
  return [...byEmail].filter(([, list]) => list.length > 1).map(([email, list]) => ({ email, contacts: list }));
}

export function isDuplicatePair(a: { emails: string[] }, b: { emails: string[] }): boolean {
  const aEmails = new Set(a.emails.map(normalizeEmail).filter(Boolean));
  const bEmails = new Set(b.emails.map(normalizeEmail).filter(Boolean));
  for (const email of aEmails) {
    if (bEmails.has(email)) return true;
  }
  return false;
}

export function assertMergeTargets(primaryId: string, duplicateId: string): void {
  if (primaryId === duplicateId) throw new CrmError("Primary and duplicate must be different contacts");
}

export interface DealProductDraft {
  id: string;
  companyId: string;
  dealId: string;
  productId: string;
  quantity: number;
  unitAmountMinor: number;
}

export function createDealProduct(input: {
  companyId: string;
  dealId: string;
  productId: string;
  quantity?: number;
  unitAmountMinor?: number;
  id?: string;
}): DealProductDraft {
  const quantity = input.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1) throw new CrmError("Quantity must be a positive integer");
  return {
    id: input.id ?? randomUUID(),
    companyId: input.companyId,
    dealId: input.dealId,
    productId: input.productId,
    quantity,
    unitAmountMinor: assertAmountMinor(input.unitAmountMinor ?? 0),
  };
}

/** Default win probability by stage kind. Open stages weight by position. */
export function stageWinProbability(kind: StageKind, position: number, totalOpenStages: number): number {
  if (kind === "won") return 1;
  if (kind === "lost") return 0;
  if (totalOpenStages <= 1) return 0.5;
  return 0.2 + (position / Math.max(totalOpenStages - 1, 1)) * 0.6;
}

export interface ForecastStage {
  stageId: string;
  name: string;
  kind: StageKind;
  count: number;
  amountMinor: number;
  currency: string;
  probability: number;
  weightedMinor: number;
}

export function forecastPipeline(input: {
  stages: Array<{ id: string; name: string; kind: StageKind; position: number }>;
  deals: Array<{ stageId: string; amountMinor: number; currency: string }>;
}): { stages: ForecastStage[]; totalOpenMinor: number; weightedMinor: number; currency: string } {
  const openStages = input.stages.filter((stage) => stage.kind === "open");
  const byStage = new Map<string, { count: number; amountMinor: number; currency: string }>();
  for (const stage of input.stages) byStage.set(stage.id, { count: 0, amountMinor: 0, currency: "ZAR" });
  for (const deal of input.deals) {
    const bucket = byStage.get(deal.stageId) ?? { count: 0, amountMinor: 0, currency: deal.currency };
    bucket.count += 1;
    bucket.amountMinor += deal.amountMinor;
    bucket.currency = deal.currency;
    byStage.set(deal.stageId, bucket);
  }
  const stages: ForecastStage[] = input.stages.map((stage) => {
    const bucket = byStage.get(stage.id) ?? { count: 0, amountMinor: 0, currency: "ZAR" };
    const probability = stageWinProbability(stage.kind, stage.position, openStages.length);
    return {
      stageId: stage.id,
      name: stage.name,
      kind: stage.kind,
      count: bucket.count,
      amountMinor: bucket.amountMinor,
      currency: bucket.currency,
      probability,
      weightedMinor: Math.round(bucket.amountMinor * probability),
    };
  });
  const open = stages.filter((stage) => stage.kind === "open");
  const totalOpenMinor = open.reduce((sum, stage) => sum + stage.amountMinor, 0);
  const weightedMinor = open.reduce((sum, stage) => sum + stage.weightedMinor, 0);
  const currency = open[0]?.currency ?? "ZAR";
  return { stages, totalOpenMinor, weightedMinor, currency };
}

export interface SavedViewDraft {
  id: string;
  companyId: string;
  name: string;
  recordType: RecordType;
  filters: Record<string, unknown>;
  createdByUserId: string | null;
}

export function createSavedView(input: {
  companyId: string;
  name: string;
  recordType: string;
  filters?: Record<string, unknown>;
  createdByUserId?: string | null;
  id?: string;
}): SavedViewDraft {
  const name = input.name.trim();
  if (!name) throw new CrmError("View name is required");
  return {
    id: input.id ?? randomUUID(),
    companyId: input.companyId,
    name,
    recordType: assertRecordType(input.recordType),
    filters: input.filters ?? {},
    createdByUserId: input.createdByUserId ?? null,
  };
}

export function assertViewName(value: string): string {
  const name = value.trim();
  if (!name) throw new CrmError("View name is required");
  return name;
}

/** Escape a value for a CSV cell. */
export function csvCell(value: unknown): string {
  if (value == null) return "";
  const text = String(value);
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

/** Build a CSV string from a header row and data rows. */
export function toCsv(headers: string[], rows: Array<Record<string, unknown>>): string {
  const lines = [headers.map(csvCell).join(",")];
  for (const row of rows) {
    lines.push(headers.map((header) => csvCell(row[header])).join(","));
  }
  return lines.join("\n");
}

/** Parse a CSV string into rows of string values, handling quoted cells. */
export function parseCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && input[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((value) => value !== "")) rows.push(row);
      row = [];
    } else {
      cell += char;
    }
  }
  row.push(cell);
  if (row.some((value) => value !== "")) rows.push(row);
  return rows;
}

function cleanStrings(values: string[] | undefined): string[] {
  return (values ?? []).map((value) => value.trim()).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Email sequences and replies
// ---------------------------------------------------------------------------

export function assertDelivery(value: unknown): SequenceDelivery {
  if (value == null || value === "") return "issue";
  if (value !== "issue" && value !== "email") throw new CrmError("Delivery must be issue or email");
  return value;
}

export function deliveryOf(value: unknown): SequenceDelivery {
  return value === "email" ? "email" : "issue";
}

export function emailStatusOf(value: unknown): EmailStatus {
  return value === "bounced" || value === "unsubscribed" ? value : "ok";
}

/** Outbox key for one step email: one send per enrollment per step. */
export function sequenceMailKey(enrollmentId: string, stepPosition: number): string {
  return `crm:seq:${enrollmentId}:${stepPosition}`;
}

/** Refuses email work for a contact that bounced or unsubscribed. */
export function assertCanEmail(status: EmailStatus | undefined): void {
  if (status === "unsubscribed") throw new CrmError("This contact unsubscribed, so they cannot join an email sequence");
  if (status === "bounced") throw new CrmError("This contact's email bounced, so they cannot join an email sequence");
}

/** Why a cold contact never joins or gets a sequence step (W1-28, plan PAR-20807 rev 3, section 7). */
export const COLD_CONTACT_REFUSED = "cold contact: Campaigns only";

/** Cold = tagged `outbound:*` or carrying `custom.icp_id` (sourced by the prospecting flow). Only Campaigns may reach them. */
export function isColdContact(contact: Pick<ContactDraft, "tags" | "custom">): boolean {
  if ((contact.tags ?? []).some((tag) => tag.trim().toLowerCase().startsWith("outbound:"))) return true;
  const icp = (contact.custom ?? {}).icp_id;
  return typeof icp === "string" ? icp.trim() !== "" : icp != null && icp !== false;
}

/** Refuses a cold contact (CRM sequences are not a cold lane). */
export function assertNotCold(contact: Pick<ContactDraft, "tags" | "custom">): void {
  if (isColdContact(contact)) throw new CrmError(`Not enrolled: ${COLD_CONTACT_REFUSED}. This contact was sourced for cold outreach; only a Campaign may reach them.`);
}

export interface PersonalVars {
  name: string;
  email?: string | null;
  company?: string | null;
}

/**
 * Fills `{{first_name}}`, `{{last_name}}`, `{{name}}`, `{{company}}` and
 * `{{email}}`. `{{first_name|there}}` falls back to "there" when the value is
 * empty. Unknown tokens are left as they are so a person notices them.
 */
export function personalize(template: string, vars: PersonalVars): string {
  const parts = vars.name.trim().split(/\s+/).filter(Boolean);
  const values: Record<string, string> = {
    first_name: parts[0] ?? "",
    last_name: parts.length > 1 ? parts.slice(1).join(" ") : "",
    name: vars.name.trim(),
    company: vars.company?.trim() ?? "",
    email: vars.email?.trim() ?? "",
  };
  return template.replace(/\{\{\s*([a-z_]+)\s*(?:\|([^}]*))?\}\}/gi, (match, rawKey: string, fallback: string | undefined) => {
    const key = rawKey.toLowerCase();
    if (!(key in values)) return match;
    const value = values[key]!;
    return value || (fallback ?? "").trim();
  });
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Plain text to simple HTML: paragraphs on blank lines, <br> on single breaks. */
export function textToHtml(text: string): string {
  const paragraphs = text.replace(/\r\n/g, "\n").split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  return paragraphs.map((part) => `<p>${escapeHtml(part).replace(/\n/g, "<br>")}</p>`).join("\n");
}

export const REPLY_KINDS = ["interested", "question", "not_now", "unsubscribe", "out_of_office", "bounce", "other"] as const;
export type ReplyKind = (typeof REPLY_KINDS)[number];

export const REPLY_KIND_LABELS: Record<ReplyKind, string> = {
  interested: "interested",
  question: "a question",
  not_now: "not now",
  unsubscribe: "unsubscribe",
  out_of_office: "out of office",
  bounce: "a bounce",
  other: "something else",
};

export function isReplyKind(value: unknown): value is ReplyKind {
  return typeof value === "string" && (REPLY_KINDS as readonly string[]).includes(value);
}

/** What the CRM does with a reply from a contact in a running sequence. */
export interface ReplyPlan {
  /** Stop every running enrollment of the contact. */
  stopEnrollments: boolean;
  emailStatus: EmailStatus | null;
  addTag: string | null;
  /** Set the contact's next action this many days out. */
  nextActionDays: number | null;
  /** Push running enrollments' next step this many days. */
  pushDays: number | null;
  /** follow-up: work for the contact's owner. review: the owner decides what to do. */
  issue: "follow-up" | "review" | null;
  summary: string;
}

const NO_PLAN: ReplyPlan = { stopEnrollments: false, emailStatus: null, addTag: null, nextActionDays: null, pushDays: null, issue: null, summary: "" };

/**
 * The action for a classified reply. `confident` is false below the `update`
 * risk threshold (or without Jev): then a person decides.
 */
export function replyPlan(kind: ReplyKind | null, confident: boolean): ReplyPlan {
  if (!kind || !confident) return { ...NO_PLAN, issue: "review", summary: "Opened an issue for the owner to decide." };
  switch (kind) {
    case "interested":
    case "question":
      return { ...NO_PLAN, stopEnrollments: true, issue: "follow-up", summary: "Stopped the sequence and opened a follow-up issue." };
    case "not_now":
      return { ...NO_PLAN, stopEnrollments: true, nextActionDays: 30, summary: "Stopped the sequence and set a follow-up email in 30 days." };
    case "unsubscribe":
      return { ...NO_PLAN, stopEnrollments: true, emailStatus: "unsubscribed", addTag: "unsubscribed", summary: "Stopped all sequences and marked the email unsubscribed." };
    case "out_of_office":
      return { ...NO_PLAN, pushDays: 5, summary: "Moved the next step 5 days later." };
    case "bounce":
      return { ...NO_PLAN, stopEnrollments: true, emailStatus: "bounced", summary: "Stopped all sequences and marked the email bounced." };
    default:
      return { ...NO_PLAN, issue: "review", summary: "Opened an issue for the owner to decide." };
  }
}

/** The later of `current` and `now`, plus `days`. */
export function pushDate(current: string | null, now: Date, days: number): string {
  const base = current ? Math.max(Date.parse(current) || 0, now.getTime()) : now.getTime();
  return new Date(base + days * 86_400_000).toISOString();
}

/**
 * Event contracts between the PiB plugins.
 *
 * A plugin cannot call another plugin, so work crosses plugins as events.
 * Delivery is at-most-once: the sender keeps the request in its outbox
 * (`outbox.ts`) and re-emits it until the receiver answers with the matching
 * result event; the receiver dedupes by `key` (`receiveOnce`). An event
 * `name` emitted by plugin P arrives as `plugin.<P>.<name>`.
 *
 * Money is always integer minor units (cents) in the document's currency.
 */

export const PIB_PLUGINS = {
  crm: "partnersinbiz.crm",
  social: "partnersinbiz.social",
  seo: "partnersinbiz.seo",
  ads: "partnersinbiz.ads",
  campaigns: "partnersinbiz.campaigns",
  billing: "partnersinbiz.billing",
  mailbox: "partnersinbiz.mailbox",
  partners: "partnersinbiz.partners",
  accounting: "partnersinbiz.accounting",
  payroll: "partnersinbiz.payroll",
  setup: "partnersinbiz.setup",
  cockpit: "partnersinbiz.cockpit",
  /** Lead sourcing: ICPs and the candidate pool (plan PAR-20807 5.1, W1-11). Also a guarded plugin (`GUARDED_PLUGINS`). */
  prospecting: "partnersinbiz.prospecting",
} as const;

export type PibPluginKey = (typeof PIB_PLUGINS)[keyof typeof PIB_PLUGINS];

/**
 * The plugins Campaigns answers on its server request/reply routes (W1-02 spike answer (b), PAR-20817). The host
 * delivers a plugin's emit as `plugin.<emitterId>.<name>` with the emitter id set by the host, so Campaigns subscribes
 * once per caller listed here and never hears a plugin that is not on the list. Campaigns wires the route in
 * `plugin-campaigns/src/prospecting-route.ts` (W1-14). A receiver must still scope every request by `event.companyId` (the host checks only the
 * emitter, `plugin-host-services.ts`).
 */
export const CAMPAIGNS_ROUTE_CALLERS: readonly string[] = Object.freeze([PIB_PLUGINS.prospecting]);

/** Event names of the Campaigns request/reply routes. Replies are emitted by Campaigns (`plugin.partnersinbiz.campaigns.<name>`). */
export const CAMPAIGNS_ROUTE_EVENTS = {
  /** Caller -> Campaigns: `{ requestId, name, icpId, description?, client? }` (`client` `company:<id>` for a brand ICP). Finds or creates the ICP's one draft in Safe, never launched. */
  draftRequested: "campaign.draft.requested",
  /** Campaigns -> caller: `{ requestId, campaign: { id, status, autopilotMode, icpId, existing } }`. */
  draftCreated: "campaign.draft.created",
  /** Campaigns -> caller: `{ requestId, reason }`. */
  draftFailed: "campaign.draft.failed",
  /** Caller -> Campaigns: `{ requestId, emails, senderKey }` (at most 200). Suppressions older than the caller's install. */
  suppressionsRequested: "suppressions.check.requested",
  /** Campaigns -> caller: `{ requestId, suppressed: string[] }`. */
  suppressionsRead: "suppressions.check.read",
  /**
   * Caller -> Campaigns (W2-13, the finder freeze): `{ requestId }`. Every ICP campaign of the company with a tranche
   * approval asked for and not refused (requested or approved).
   */
  approvalsRequested: "tranche.approvals.requested",
  /** Campaigns -> caller: `{ requestId, approvals: Array<{ icpId, approvalId }> }`. */
  approvalsRead: "tranche.approvals.read",
  /** Campaigns -> caller: `{ requestId, reason }`. */
  approvalsFailed: "tranche.approvals.failed",
} as const;

/**
 * The plugins Prospecting answers on its request/reply route (W1-21): the other direction of the route above, same
 * shape. Prospecting subscribes once per caller listed here and scopes every request by the host-set `event.companyId`.
 */
export const PROSPECTING_ROUTE_CALLERS: readonly string[] = Object.freeze([PIB_PLUGINS.campaigns]);

/** Event names of the Prospecting request/reply route. Replies are emitted by Prospecting (`plugin.partnersinbiz.prospecting.<name>`). */
export const PROSPECTING_ROUTE_EVENTS = {
  /**
   * Caller -> Prospecting: `{ requestId, icpId, approvalId? }`. The ICP criteria and the accepted tranche as they are
   * now; with `approvalId` (S5-07) also the CRM contacts promoted under that tranche approval. Read only.
   */
  trancheRequested: "tranche.snapshot.requested",
  /** Prospecting -> caller: `{ requestId, snapshot, promoted? }` (`TrancheSnapshot`, `PromotedList` in `plugin-prospecting/src/tranche.ts`). */
  trancheRead: "tranche.snapshot.read",
  /** Prospecting -> caller: `{ requestId, reason }` (`icp_not_found`, `invalid_input`, or a read error). */
  trancheFailed: "tranche.snapshot.failed",
  /**
   * Caller -> Prospecting (W1-22): `{ requestId, icpId, approvalId, trancheHash }`. Binds the approved tranche to the
   * approval (`promoting`) when its hash still matches, reconciles against the CRM projection and drops clients.
   */
  promoteRequested: "tranche.promote.requested",
  /** Prospecting -> caller: `{ requestId, promotion }` (`Promotion` in `plugin-prospecting/src/promote.ts`). */
  promoteRead: "tranche.promote.read",
  /** Prospecting -> caller: `{ requestId, reason }` (`tranche_changed`, `icp_not_found`, `invalid_input`, `client_check_unavailable`, or a read error). */
  promoteFailed: "tranche.promote.failed",
} as const;

/**
 * The CRM tag an ICP's promoted contacts carry (plan PAR-20807 5.1): `outbound:` and the first 8 letters or digits of the
 * ICP id, lower case. Campaigns' cold rules (W1-27) read any `outbound:*` tag. Pure.
 */
export function outboundTag(icpId: string): string {
  return `outbound:${icpId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8)}`;
}

/** Full event type for an event `name` emitted by `pluginKey`. */
export function pluginEvent(pluginKey: string, name: string): `plugin.${string}` {
  return `plugin.${pluginKey}.${name}`;
}

// ---------------------------------------------------------------------------
// Mail (Mailbox sends and receives for every plugin)
// ---------------------------------------------------------------------------

export const MAIL_EVENTS = {
  /** Any plugin → Mailbox. */
  sendRequested: "mail.send.requested",
  /** Mailbox → the requesting plugin (filter on `context.plugin`). */
  sendResult: "mail.send.result",
  /**
   * Any plugin in MAIL_SENDERS → Mailbox: put a message in the Paperclip Mailbox drafts (never Gmail Drafts, PAR-12249) instead of sending it. A person
   * reads it, changes it and sends it from the Mailbox page (or deletes it). The Mailbox never sends a draft by itself.
   */
  draftRequested: "mail.draft.requested",
  /** Mailbox → the requesting plugin (filter on `context.plugin`): the answer to `mail.draft.requested`. */
  draftResult: "mail.draft.result",
  /** Mailbox → the requesting plugin (filter on `context.plugin`): a draft it asked for was sent, deleted or replaced (PAR-14329). */
  draftClosed: "mail.draft.closed",
  /**
   * Mailbox → the requesting plugin (filter on `context.plugin`): a person edited a draft it asked for, or asked for a new
   * version. The draft is theirs now: a newer request for the same purpose does not replace it (PAR-14558).
   */
  draftKept: "mail.draft.kept",
  /**
   * Mailbox → everyone: any Mailbox draft was sent or deleted, with what it was linked to (its support case, its issues, its
   * thread). The CRM records a case's first response from it with no agent run (PAR-17319). At-most-once: dedupe by `key`.
   */
  draftOutcome: "mail.draft.outcome",
  /** Mailbox → everyone: a new inbound message, already triaged. */
  received: "mail.received",
  /**
   * Mailbox → everyone: what happened to a message after the email provider took it (delivered, bounced, complained,
   * opened, clicked). Not a second answer to the send: the send's own `mail.send.result` stays the one answer a sender
   * settles on. Delivery is at-most-once like every event: consumers dedupe by `MailDelivery.key`.
   */
  delivery: "mail.delivery",
  /**
   * Mailbox → everyone: whether the company's cold sending lane can take an email now, with the health of each lane domain
   * (`ColdLaneState`). Sent on every change and hourly. A receiver treats it as closed unless `coldLaneIsOpen` says otherwise.
   */
  coldLaneState: "mail.cold-lane.state",
} as const;

/** Plugins whose `mail.send.requested` events the Mailbox listens to. */
export const MAIL_SENDERS: string[] = [
  PIB_PLUGINS.billing,
  PIB_PLUGINS.payroll,
  PIB_PLUGINS.campaigns,
  PIB_PLUGINS.crm,
  PIB_PLUGINS.accounting,
  PIB_PLUGINS.social,
  PIB_PLUGINS.seo,
];

export interface MailAddress {
  email: string;
  name?: string | null;
}

export interface MailAttachmentRef {
  /** Public or presigned URL the Mailbox downloads (R2). */
  url: string;
  filename: string;
  mime: string;
  bytes?: number;
}

export interface MailSendRequested {
  /** Outbox key; also the idempotency key at the Mailbox. */
  key: string;
  /** Mailbox account address to send from; the company's default account when omitted. */
  from?: string | null;
  /** Display name for the From header (a client's name when sending as the client). */
  fromName?: string | null;
  /** Where replies go; the sending account when omitted. Campaigns saved this field and then dropped it. */
  replyTo?: MailAddress | null;
  /**
   * An https address that unsubscribes the recipient with one click (the
   * List-Unsubscribe-Post target). Without it the Mailbox adds only the
   * mailto form, which many clients ignore.
   */
  unsubscribeUrl?: string | null;
  to: MailAddress[];
  cc?: MailAddress[];
  bcc?: MailAddress[];
  subject: string;
  html?: string | null;
  text?: string | null;
  attachments?: MailAttachmentRef[];
  /** Reply in this Gmail thread / to this message. */
  threadId?: string | null;
  inReplyToMessageId?: string | null;
  /** Who asked and why, so results and replies route back. */
  context: { plugin: string; kind: string; id: string; clientKind?: string | null; clientRef?: string | null };
  /** Gmail labels to add to the sent message, e.g. ["PiB/Invoices"]. */
  labels?: string[];
  /**
   * Marketing email (campaign steps, CRM sequences). The Mailbox skips
   * addresses suppressed for marketing and adds a List-Unsubscribe header.
   * Transactional email (invoices, payslips, replies) leaves it unset.
   */
  marketing?: boolean;
  /**
   * Cold outreach (kit 0.44.0, PAR-20832): a step of a campaign built from an ICP, or mail to a contact tagged
   * `outbound:*`. The Mailbox never sends it through the email provider (Resend, Amazon SES: their terms forbid
   * cold mail) or the company's default account; with no cold lane yet every cold send fails for good, unless the
   * company is in dry run (the mock outbox records it). Always set together with `marketing`.
   */
  cold?: boolean;
  /**
   * The cold lane's facts for this send (kit 0.58.0, PAR-22262), sent with `cold`. Optional: a request without them is
   * still a cold request, and never a reason to send it any other way.
   */
  coldSend?: ColdSend;
}

/** What the Mailbox needs to apply the cold window and caps. Campaigns fills it in at each attempt. */
export interface ColdSend {
  /** The lead's zones (`coldTimeZones`); the window must be open in all of them (`isInColdWindow`). */
  timeZones: string[];
  /** When Campaigns last checked that this step may still go out (ISO). */
  checkedAt: string;
  campaignId: string;
  enrollmentId: string;
  step: "first" | "follow_up";
  /** The most new leads this campaign may start per lane day (first steps only); null: only the mailbox cap applies. */
  poolDailyCap?: number | null;
  /** With step `first`: the company's cold follow-ups due by the end of the lane day, which get their slots first. */
  followUpsDue?: Array<{ key: string; enrollmentId: string }>;
}

/** One sending domain of the cold lane, from the Mailbox's last check of it. */
export interface ColdLaneDomain {
  domain: string;
  /** `unknown`: never checked, or its records could not be read. */
  status: "healthy" | "warn" | "bad" | "unknown";
  /** What is wrong, worst first. */
  reasons: string[];
  /** When the domain was last checked (ISO), or null when it never was. */
  checkedAt: string | null;
  /** The last check is too old to rely on. */
  stale: boolean;
}

/** `mail.cold-lane.state` (kit 0.59.0, PAR-22271). */
export interface ColdLaneState {
  key: string;
  /** A transport is registered for the company and at least one lane mailbox is active. */
  open: boolean;
  /** What sends the lane's email (`mock` in dry run), or null: nothing can. */
  transport: string | null;
  /** Why it is closed, or null. */
  reason: string | null;
  /** When the Mailbox read the lane (ISO). */
  checkedAt: string;
  /** The domains of every lane mailbox that is not removed. */
  domains: ColdLaneDomain[];
}

/** A lane state older than this says nothing about the lane now. */
export const COLD_LANE_STATE_MAX_AGE_MS = 24 * 3_600_000;
/** Clocks may differ this much; a state from further ahead cannot be trusted. */
const COLD_LANE_CLOCK_SKEW_MS = 5 * 60_000;

/** A lane state as received, or null when any part of it is missing or malformed. */
export function readColdLaneState(value: unknown): ColdLaneState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.open !== "boolean" || typeof v.checkedAt !== "string" || Number.isNaN(Date.parse(v.checkedAt)) || !Array.isArray(v.domains)) return null;
  const domains: ColdLaneDomain[] = [];
  for (const item of v.domains as Array<Record<string, unknown> | null>) {
    if (!item || typeof item !== "object" || typeof item.domain !== "string" || !item.domain) return null;
    const status = (["healthy", "warn", "bad"] as const).find((known) => known === item.status) ?? "unknown";
    domains.push({
      domain: item.domain,
      status,
      reasons: Array.isArray(item.reasons) ? item.reasons.filter((reason): reason is string => typeof reason === "string") : [],
      checkedAt: typeof item.checkedAt === "string" ? item.checkedAt : null,
      stale: item.stale !== false,
    });
  }
  return {
    key: typeof v.key === "string" ? v.key : "",
    open: v.open,
    transport: typeof v.transport === "string" && v.transport ? v.transport : null,
    reason: typeof v.reason === "string" ? v.reason : null,
    checkedAt: v.checkedAt,
    domains,
  };
}

/** Whether this state proves the lane open at `now`: it says open, names a transport, and is under 24 hours old. */
export function coldLaneIsOpen(state: ColdLaneState | null, now: number = Date.now()): boolean {
  if (!state || state.open !== true || !state.transport) return false;
  const age = now - Date.parse(state.checkedAt);
  return age >= -COLD_LANE_CLOCK_SKEW_MS && age < COLD_LANE_STATE_MAX_AGE_MS;
}

/**
 * `mail.draft.requested`: the same message fields as a send, but the Mailbox only saves a draft in the Paperclip Mailbox drafts on
 * the account `from` names, else the company's default Gmail account. `key` is the idempotency key: a repeat delivery
 * re-emits the stored result and never creates a second draft. No suppression or marketing rules apply (nothing is sent).
 * A newer request from the same plugin with the same `context.kind`, `context.id` and client replaces the older open draft
 * (`mail.draft.closed` status `replaced`), unless a person edited it (`mail.draft.kept`). `context.id` names what the mail is
 * about (a sprint, an approval), so two sprints of one client never replace each other's draft (PAR-14558).
 */
export interface MailDraftRequested {
  key: string;
  from?: string | null;
  fromName?: string | null;
  replyTo?: MailAddress | null;
  to: MailAddress[];
  cc?: MailAddress[];
  bcc?: MailAddress[];
  subject: string;
  html?: string | null;
  text?: string | null;
  context: MailSendRequested["context"];
}

export interface MailDraftResult {
  key: string;
  status: "drafted" | "failed";
  /** Gmail's draft id and the message inside it. */
  gmailDraftId?: string | null;
  gmailMessageId?: string | null;
  threadId?: string | null;
  /** The account the draft is in (its address). */
  account?: string | null;
  /** Opens the draft in Gmail (https://mail.google.com/mail/?authuser=<account>#drafts?compose=<message id>). */
  draftUrl?: string | null;
  /** The draft's id in the Paperclip Mailbox Drafts (PAR-12249: drafts are no longer written to Gmail). */
  mailboxDraftId?: string | null;
  /** Older open drafts for the same client and purpose that this one replaced. */
  replacedDraftIds?: string[];
  error?: string | null;
  /** True when the failure will not go away on retry (bad address, no Gmail account). */
  permanent?: boolean;
  context: MailSendRequested["context"];
}

/**
 * `mail.draft.closed`: the draft made for request `key` left the Mailbox drafts: a person (or an agent) sent it, a person
 * deleted it, or a newer request for the same purpose replaced it (`replacedBy`, its key; the client never got this one).
 */
export interface MailDraftClosed {
  /** The `mail.draft.requested` key. */
  key: string;
  status: "sent" | "deleted" | "replaced";
  mailboxDraftId: string;
  /** With status `replaced`: the request key of the newer draft. */
  replacedBy?: string | null;
  context: MailSendRequested["context"];
}

/** `mail.draft.kept`: a person edited the draft made for request `key` (or asked for a new version); it stays open and is theirs. */
export interface MailDraftKept {
  /** The `mail.draft.requested` key. */
  key: string;
  mailboxDraftId: string;
  context: MailSendRequested["context"];
}

/** `mail.draft.outcome`: a Mailbox draft was sent or deleted (PAR-17319). */
export interface MailDraftOutcome {
  /** `draft:<status>:<mailboxDraftId>`. */
  key: string;
  status: "sent" | "deleted";
  mailboxDraftId: string;
  accountAddress: string;
  /** The Gmail thread the draft answers or went out on; null for a new mail that was deleted. */
  threadId: string | null;
  /** With status `sent`: the provider's message id. */
  messageId?: string | null;
  at: string;
  by: { kind: "agent" | "user"; id: string } | null;
  /** How the comments name who did it: the agent's name, or "a person on the Mailbox page". */
  byLabel: string;
  /** With status `deleted`: the one-line reason the person gave (required when the draft is linked). */
  reason?: string | null;
  /** The support case the draft was made for, when the drafter named it. */
  supportCaseId?: string | null;
  /** The issues the draft is linked to: the one it was made for, the drafting run's task, the thread's Reply-needed issue. */
  issueIds: string[];
  subject: string;
}

export interface MailSendResult {
  key: string;
  status: "sent" | "failed";
  messageId?: string | null;
  threadId?: string | null;
  sentAt?: string | null;
  error?: string | null;
  /** True when the failure will not go away on retry (bad address, no account). */
  permanent?: boolean;
  /**
   * With status `failed` and `permanent: false` on a cold send (PAR-22262): not sent yet, ask again at this time (ISO)
   * under the same key. Waiting is not a failed attempt.
   */
  retryAt?: string | null;
  context: MailSendRequested["context"];
  /** The email provider that took the message (`resend`); absent for Gmail. A provider send has no Gmail `threadId` or Message-ID. */
  provider?: string | null;
  /**
   * The Reply-To the message went out with (the request's, else the sending account's own): where a reply arrives. A provider send has no
   * thread to match a reply by, so a sender that wants to attribute one keeps this address and the send's key.
   */
  replyTo?: string | null;
}

/** What a `mail.delivery` event can say. A hard bounce is `bounced`; the provider's own refusal of a listed address is `suppressed`. */
export const MAIL_DELIVERY_TYPES = ["delivered", "delayed", "bounced", "soft_bounced", "complained", "failed", "suppressed", "opened", "clicked"] as const;
export type MailDeliveryType = (typeof MAIL_DELIVERY_TYPES)[number];

/**
 * `mail.delivery` (Mailbox → everyone): the feedback an email provider gives after it took a message. No message content
 * and no link, so it is safe to log. `opened` and `clicked` exist only when somebody switched tracking on for the sending
 * domain at the provider (the Mailbox never does, and refuses a signing email through a tracked domain); an open or a
 * click may repeat, so a consumer counts the first per `sendKey`.
 */
export interface MailDelivery {
  /** `esp:<the provider's delivery id>`: the same event delivered twice carries the same key. */
  key: string;
  type: MailDeliveryType;
  /** The email provider (`resend`). */
  provider: string;
  /** The `MailSendRequested.key` of the send this is about; null when the Mailbox could not tie the event to a send of its own. */
  sendKey: string | null;
  /** The recipient, only when the message had exactly one (a message to several does not say which one an event is about). */
  recipient?: string;
  /** When it happened at the provider (ISO). */
  at: string;
  /** Who asked and why (from the send); null when the send is unknown. */
  context: MailSendRequested["context"] | null;
  /** The client the mail was sent for: the send's own scope, else the sending domain's client; null for the company's own mail. */
  clientKind?: "company" | "contact" | null;
  clientRef?: string | null;
  /** `bounced` and `soft_bounced`: hard or soft, and the provider's sub type. */
  bounce?: { kind: "hard" | "soft"; subType: string | null };
}

export const MAIL_CATEGORIES = [
  "lead",
  "client",
  "reply",
  "proof_of_payment",
  "invoice_or_bill",
  "bank_statement",
  "support",
  "newsletter",
  "notification",
  "spam",
  "personal",
  "other",
] as const;
export type MailCategory = (typeof MAIL_CATEGORIES)[number];

export interface MailReceived {
  key: string;
  accountAddress: string;
  messageId: string;
  threadId: string;
  /** RFC Message-ID header, for In-Reply-To matching. */
  rfcMessageId?: string | null;
  inReplyTo?: string | null;
  from: MailAddress;
  to: MailAddress[];
  cc?: MailAddress[];
  /**
   * Every sender and recipient is on our own side (partnersinbiz.online, the company's mailbox addresses or their own
   * domains): team mail. It never opens a support case or a Reply-needed issue (PAR-17319).
   */
  internal?: boolean;
  subject: string;
  snippet: string;
  receivedAt: string;
  attachments: Array<{ attachmentId: string; filename: string; mime: string; bytes: number }>;
  triage: {
    category: MailCategory | null;
    urgency: number | null;
    needsReply: number | null;
    phishing: number | null;
    confidence: number | null;
    clientKind?: "company" | "contact" | null;
    clientRef?: string | null;
  };
  /** When this is a reply to a message a plugin sent, that message's context. */
  replyTo?: MailSendRequested["context"] | null;
  /** Set when this message is a delivery-failure notice for a message we sent. */
  bounce?: { recipients: string[]; rfcIds: string[] } | null;
}

// ---------------------------------------------------------------------------
// Ledger (Billing and Payroll post to Accounting)
// ---------------------------------------------------------------------------

export const LEDGER_EVENTS = {
  /** Billing / Payroll → Accounting. */
  postRequested: "ledger.post.requested",
  /** Accounting → the requesting plugin (filter on `source`). */
  postResult: "ledger.post.result",
} as const;

/** Plugins whose `ledger.post.requested` events Accounting listens to. */
export const LEDGER_SOURCES: string[] = [PIB_PLUGINS.billing, PIB_PLUGINS.payroll];

/**
 * Account roles let senders post without knowing the chart. Accounting maps
 * each role to an account in the company's book (editable per company).
 * `expense:<category>` and `revenue:<category>` fall back to the plain role.
 */
export const ACCOUNT_ROLES = [
  "bank",
  "cash",
  "ar",
  "ap",
  "revenue",
  "vat_output",
  "vat_input",
  "expense",
  "cost_of_sales",
  "salaries",
  "employer_contributions",
  "paye_payable",
  "uif_payable",
  "sdl_payable",
  "net_pay_clearing",
  "deductions_payable",
  "fx_gain",
  "fx_loss",
  "rounding",
  "discount_allowed",
  "bad_debts",
  "fixed_assets",
  "accumulated_depreciation",
  "depreciation",
  "retained_earnings",
  "opening_balance_equity",
  "owner_equity",
  "suspense",
] as const;
export type AccountRole = (typeof ACCOUNT_ROLES)[number];

/** VAT codes shared by Billing, Accounting and Payroll (South Africa). */
export const TAX_CODES = {
  za_std_15: { rate: 0.15, label: "Standard 15%" },
  za_capital_15: { rate: 0.15, label: "Capital goods 15%" },
  za_zero: { rate: 0, label: "Zero-rated" },
  za_export_zero: { rate: 0, label: "Exports (zero-rated)" },
  za_exempt: { rate: 0, label: "Exempt" },
  za_out_of_scope: { rate: 0, label: "Out of scope" },
} as const;
export type TaxCode = keyof typeof TAX_CODES;

export interface LedgerLine {
  /** Either an account role (`ar`, `expense:software`) or an explicit account code. */
  role?: AccountRole | `expense:${string}` | `revenue:${string}`;
  accountCode?: string;
  debitMinor: number;
  creditMinor: number;
  memo?: string | null;
  taxCode?: TaxCode | null;
  /** Net amount the VAT on this line is charged on (for VAT201). */
  taxBaseMinor?: number | null;
  clientKind?: "company" | "contact" | null;
  clientRef?: string | null;
  /** Free dimensions, e.g. { employeeId } or { project }. */
  dimensions?: Record<string, string>;
}

export interface LedgerPostRequested {
  /** Outbox key and the journal's unique source key, e.g. `billing:invoice:<id>:issue`. */
  key: string;
  source: { plugin: string; kind: string; id: string };
  date: string; // YYYY-MM-DD
  memo: string;
  currency: string; // ISO 4217
  /** Rate to the book currency when `currency` differs (1 foreign unit = rate book units). */
  fxRate?: number | null;
  lines: LedgerLine[];
  /** Reverse the journal posted under this key instead of posting a new one. */
  reverseKey?: string | null;
}

export interface LedgerPostResult {
  key: string;
  status: "posted" | "rejected";
  journalId?: string | null;
  journalNumber?: string | null;
  error?: string | null;
  source: LedgerPostRequested["source"];
}

/** Sum check used by senders before enqueueing and by Accounting before posting. */
export function isBalanced(lines: LedgerLine[]): boolean {
  let debit = 0;
  let credit = 0;
  for (const line of lines) {
    if (!Number.isInteger(line.debitMinor) || !Number.isInteger(line.creditMinor)) return false;
    if (line.debitMinor < 0 || line.creditMinor < 0) return false;
    debit += line.debitMinor;
    credit += line.creditMinor;
  }
  return lines.length >= 2 && debit === credit && debit > 0;
}

// ---------------------------------------------------------------------------
// Receivables / payables and bank matching (Billing ↔ Accounting)
// ---------------------------------------------------------------------------

export const OPEN_ITEM_EVENTS = {
  /** Billing → Accounting: an invoice or bill changed (projection upsert). */
  upserted: "open-item.upserted",
  /** Accounting → Billing: a bank line was matched to an open item. */
  bankMatched: "bank.matched",
  /** Billing → Accounting: the match was settled (or refused). */
  bankMatchResult: "bank.match.result",
} as const;

export interface OpenItemUpserted {
  key: string; // `invoice:<id>` / `bill:<id>`; projection upserts by key, last updatedAt wins
  kind: "receivable" | "payable";
  id: string;
  number: string;
  counterpartyName: string;
  clientKind?: "company" | "contact" | null;
  clientRef?: string | null;
  currency: string;
  totalMinor: number;
  outstandingMinor: number;
  issueDate: string;
  dueDate: string | null;
  /** References a payer may quote (invoice number, customer code). */
  references: string[];
  status: string;
  updatedAt: string;
}

export interface BankMatched {
  key: string; // `bank:<bankTxId>:<openItemKey>`
  bankTxId: string;
  bankAccountRole: "bank" | "cash";
  bankAccountCode: string;
  openItemKey: string;
  kind: "receivable" | "payable";
  amountMinor: number;
  currency: string;
  date: string;
  reference: string | null;
  /** How the match was made; `exact` = amount and reference both match. */
  basis: "exact" | "amount" | "manual";
  matchedBy: { userId?: string | null; agentId?: string | null };
}

export interface BankMatchResult {
  key: string;
  status: "settled" | "needs_review" | "rejected";
  paymentId?: string | null;
  error?: string | null;
}

// ---------------------------------------------------------------------------
// Growth (any plugin with a growth program → everyone)
// ---------------------------------------------------------------------------

export const GROWTH_EVENTS = {
  /** Growth service → everyone: an experiment was measured and has a verdict. */
  verdict: "growth.verdict",
  /** Growth service → everyone: a growth program was created or changed. */
  programUpserted: "growth.program.upserted",
} as const;

export interface GrowthVerdictEvent {
  channel: string;
  /** `null`: the company's own work; otherwise `<kind>:<id>` of the CRM client. */
  scope_key: string | null;
  experiment_id: string;
  verdict: string;
  relative_change: number | null;
  /** Tagged items in the experiment. */
  items: number;
  min_per_arm: number;
  /** `pending`, `kept`, `discarded`, or null when the verdict proposes no playbook change. */
  playbook_decision: string | null;
  decided_by: string | null;
  decided_at: string | null;
}

export interface GrowthProgramUpsertedEvent {
  program_id: string;
  channel: string;
  scope_key: string | null;
  autopilot: string;
  playbook_version: number;
  created: boolean;
}

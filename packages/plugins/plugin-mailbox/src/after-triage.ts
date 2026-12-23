/**
 * What happens to inbound mail once it is stored and triaged, whatever source
 * it came from: the do-not-email list (opt-outs and hard bounces), the lead
 * hand-off to the CRM, reply issues and `mail.received` events, in that order.
 */
import {
  createWorkIssue,
  enqueue,
  HANDOFF_EVENTS,
  isModuleEnabled,
  MAIL_EVENTS,
  PIB_PLUGINS,
  resolveClientProjectId,
  routeWork,
  wakeIssue,
  wakeIssueWhenIdle,
  type ClientScope,
  type MailReceived,
} from "@partnersinbiz/pib-plugin-kit";
import { pauseForHardBounces } from "./cold-lane-manage.js";
import type { LoadedConfig } from "./config.js";
import { replyOrigin, unansweredMessage } from "./done-checks.js";
import { isFreeMailDomain } from "./free-mail.js";
import { attachMessageFilesToIssue, isPhishingMessage } from "./gmail/attachments.js";
import { errorMessage, type Env } from "./gmail/env.js";
import { isLeadCandidate, leadCapturedFrom } from "./gmail/leads.js";
import { opensReplyTask, senderContactLookup } from "./gmail/triage.js";
import type { AccountRow, BounceInfo, CrmClientRow, MessageRow } from "./gmail/types.js";
import { isInternalMail } from "./internal-mail.js";
import { PLUGIN_ID } from "./namespace.js";
import { isPrivateMail } from "./private-mail.js";
import { suppressFromInbound } from "./suppression.js";

export const REEMIT_MINUTES = 30;

export interface AfterTriageStats {
  issues: number;
  emitted: number;
  leads: number;
  suppressed: number;
}

/** The steps after triage for the mail one sync run triaged. The order matters: `tests/sync.spec.ts` pins it. */
export async function afterTriage(env: Env, loaded: LoadedConfig, account: AccountRow, triaged: MessageRow[]): Promise<AfterTriageStats> {
  // Opt-outs and hard bounces join the do-not-email list before anything else acts on them.
  let suppressed = 0;
  if (triaged.length > 0) {
    const own = new Set((await env.store.listAccounts(account.company_id)).map((row) => row.address.toLowerCase()));
    for (const row of triaged) {
      try {
        suppressed += (await suppressFromInbound(env, account, row, own)).length;
      } catch (error) {
        env.ctx.logger.info("Suppression from inbound mail failed", { messageId: row.id, error: errorMessage(error) });
      }
    }
  }
  if (account.cold_lane) {
    try {
      await pauseForHardBounces(env, account, new Date(env.now()));
    } catch (error) {
      env.ctx.logger.info("Lane mailbox bounce check failed; the next sync checks again", { accountId: account.id, error: errorMessage(error) });
    }
  }

  // New leads go to the CRM through the outbox (it opens the follow-up, so no reply issue here).
  const handedToCrm = new Set<string>();
  let leads = 0;
  for (const row of triaged) {
    const handed = await handOffLead(env, account, row);
    if (handed.handed) handedToCrm.add(row.id);
    if (handed.created) leads += 1;
  }
  const issues = await openReplyIssues(env, loaded, account, triaged.filter((row) => !handedToCrm.has(row.id)));

  // Emit what was triaged now, plus the last 30 minutes again (consumers dedupe by key).
  const toEmit = new Map<string, MessageRow>();
  for (const row of triaged) toEmit.set(row.id, row);
  for (const row of await env.store.recentInbound(account.id, REEMIT_MINUTES, 200)) if (!toEmit.has(row.id)) toEmit.set(row.id, row);
  let emitted = 0;
  const ownAddresses = toEmit.size ? await env.store.listAccounts(account.company_id).then((rows) => rows.map((item) => item.address), () => [account.address]) : [];
  for (const row of toEmit.values()) {
    if (!row.gmail_message_id) continue;
    try {
      await env.ctx.events.emit(MAIL_EVENTS.received, account.company_id, mailReceivedFrom(row, account.address, ownAddresses));
      emitted += 1;
    } catch (error) {
      env.ctx.logger.info("mail.received emit failed", { messageId: row.id, error: errorMessage(error) });
    }
  }

  return { issues, emitted, leads, suppressed };
}

/** `mail.received` plus `bounce` for delivery failure notices (extra field; consumers may ignore it). */
export type MailReceivedEvent = MailReceived & { bounce?: BounceInfo | null };

export function mailReceivedFrom(row: MessageRow, accountAddress: string, ownAddresses: string[] = [accountAddress]): MailReceivedEvent {
  const triage = row.triage;
  const event: MailReceivedEvent = {
    key: `mail:${row.gmail_message_id}`,
    accountAddress,
    messageId: row.gmail_message_id ?? row.id,
    threadId: row.gmail_thread_id ?? row.gmail_message_id ?? row.id,
    rfcMessageId: row.rfc_message_id,
    inReplyTo: row.in_reply_to,
    from: row.from_addr ?? { email: "", name: null },
    to: row.to_addrs ?? [],
    cc: row.cc_addrs ?? [],
    // Team mail: the CRM opens no support case for it (PAR-17319).
    internal: isInternalMail(row, ownAddresses),
    subject: row.subject,
    snippet: row.snippet ?? "",
    receivedAt: row.received_at ?? row.created_at,
    attachments: row.attachments ?? [],
    triage: {
      category: triage?.category ?? null,
      urgency: triage?.urgency ?? null,
      needsReply: triage?.needsReply ?? null,
      phishing: triage?.phishing ?? null,
      confidence: triage?.confidence ?? null,
      clientKind: triage?.clientKind ?? null,
      clientRef: triage?.clientRef ?? null,
    },
    replyTo: row.reply_to ?? null,
  };
  if (row.bounce) event.bounce = row.bounce;
  return event;
}

/**
 * A lead from a sender who is not a CRM contact yet goes to the CRM through
 * the outbox (re-sent until the CRM answers `lead.captured.result`). Skipped
 * while the CRM module is switched off: the reply issue covers it then.
 * `handed` is true when the CRM owns the follow-up. Never throws.
 */
export async function handOffLead(env: Env, account: AccountRow, row: MessageRow): Promise<{ handed: boolean; created: boolean }> {
  if (account.visibility === "private" && account.auto_tasks_mode === "off") return { handed: false, created: false };
  if (!isLeadCandidate(row)) return { handed: false, created: false };
  try {
    if (!(await isModuleEnabled(env.ctx, account.company_id, PIB_PLUGINS.crm))) return { handed: false, created: false };
    // A client mail mapping files the lead under the client; the person is the visitor, not the website.
    const mapped = row.triage?.mapping && row.client_kind && row.client_ref ? { match_type: row.triage.mapping.type, client_kind: row.client_kind as "company" | "contact", client_ref: row.client_ref } : null;
    // A mailbox that belongs to a client receives that client's mail: its leads are the client's, and the sender is the person (like mail addressed to the client).
    const owned = account.client_ref ? { match_type: "recipient_address" as const, client_kind: (account.client_kind === "contact" ? "contact" : "company") as "company" | "contact", client_ref: account.client_ref } : null;
    const mapping = mapped ?? owned;
    // A lead for the company that is already a CRM contact is the Account Manager's reply to write. A client's lead is the CRM's to file in the client's scope,
    // whoever the visitor is: the company must not answer a visitor of its client's website as itself.
    if (!mapping) {
      const contacts = await env.store.crmContactsByEmail(account.company_id, row.from_addr!.email);
      if (contacts.length > 0) return { handed: false, created: false };
    }
    const lead = leadCapturedFrom(row, account.address, mapping);
    const { created } = await enqueue(env.ctx, account.company_id, HANDOFF_EVENTS.leadCaptured, lead as unknown as { key: string } & Record<string, unknown>);
    return { handed: true, created };
  } catch (error) {
    env.ctx.logger.info("lead.captured hand-off failed", { messageId: row.id, error: errorMessage(error) });
    return { handed: false, created: false };
  }
}

/**
 * Who answers mail: the configured triage assignee, else the Account
 * Manager, else the Operator, else the owner (kit `routeWork`).
 */
export async function replyAssignee(env: Env, loaded: LoadedConfig): Promise<{ assigneeAgentId?: string; assigneeUserId?: string }> {
  const configured = loaded.config.triageAssignee;
  if (configured?.agentId) return { assigneeAgentId: configured.agentId };
  if (configured?.userId) return { assigneeUserId: configured.userId };
  const route = await routeWork(env.ctx, loaded.companyId, ["account-manager"]);
  if (route.assigneeAgentId) return { assigneeAgentId: route.assigneeAgentId };
  if (route.assigneeUserId) return { assigneeUserId: route.assigneeUserId };
  return {};
}

/** A follow-up older than this (a backlog after a reconnect) does not reopen anything. */
const FOLLOW_UP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function wantsReply(row: MessageRow): boolean {
  const triage = row.triage;
  return opensReplyTask({ category: triage?.category, needsReply: triage?.needsReply ?? 0, phishing: triage?.phishing ?? 0, bulk: Boolean(row.bulk), clientSource: triage?.clientSource, countOnly: triage?.countOnly });
}

const receivedMs = (row: MessageRow) => Date.parse(row.received_at ?? row.created_at) || 0;

/**
 * The client a reply issue may be filed under. A wrong project means the wrong
 * repository, so only a reliable match counts: a person's correction, a client
 * mail mapping, or the CRM's match on an outside sender. Jev's guess does not
 * count, and neither does the CRM's match on our own staff: they write about
 * many clients, but their address sits on one CRM record.
 */
export function replyIssueClient(row: MessageRow, ownAddresses: string[]): ClientScope {
  if (!row.client_ref || (row.client_kind !== "company" && row.client_kind !== "contact")) return null;
  const scope = { kind: row.client_kind, id: row.client_ref } as const;
  const source = row.triage?.clientSource;
  if (source === "correction" || source === "mapping") return scope;
  if (source !== "email" && source !== "domain" && source !== "reply") return null;
  const sender = row.from_addr?.email?.toLowerCase();
  if (!sender) return null;
  const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);
  const own = ownAddresses.map((address) => address.toLowerCase());
  if (own.includes(sender)) return null;
  // A shared free-mail domain says nothing: gmail.com senders are not our staff because one mailbox is on gmail.com.
  const ownDomains = own.map(domainOf).filter((domain) => !isFreeMailDomain(domain));
  return ownDomains.includes(domainOf(sender)) ? null : scope;
}

/**
 * When a reply arrives on a thread started by an outbound draft (for instance
 * an internal review email to staff), the sender's CRM match is intentionally
 * ignored — but the draft's own `sourceIssueId` already records which project
 * the thread came from.
 */
async function threadSourceProjectId(env: Env, companyId: string, threadId: string): Promise<string | undefined> {
  let thread: MessageRow[];
  try {
    thread = await env.store.replyThread(companyId, threadId);
  } catch {
    return undefined;
  }
  const seen = new Set<string>();
  for (const message of thread) {
    if (message.direction !== "outbound") continue;
    const sourceIssueId = message.draft?.sourceIssueId;
    if (!sourceIssueId || seen.has(sourceIssueId)) continue;
    seen.add(sourceIssueId);
    const issue = await env.ctx.issues.get(sourceIssueId, companyId).catch(() => null);
    if (issue?.projectId) return issue.projectId;
  }
  return undefined;
}

export interface SenderContactContext {
  contact: CrmClientRow | null;
  companies: Array<{ id: string; name: string; projectId: string | null }>;
}

/**
 * Resolves the sender contact's linked companies and their Paperclip projects.
 * If the matched client (`scope`) has no direct project (for example a holding
 * company or multi-company contact), falls back to the sender contact's linked
 * companies and picks a project automatically only when exactly one of those
 * companies has a linked project (never guesses between two client repos).
 */
async function resolveSenderProjectContext(
  env: Env,
  companyId: string,
  row: MessageRow,
  scope: ClientScope,
): Promise<{ projectId: string | null; sender: SenderContactContext }> {
  const { projectId: directProjectId } = await resolveClientProjectId(env.ctx, companyId, scope, { kind: "website", verify: false });
  const lookup = await senderContactLookup(env.store, row.company_id, row.from_addr?.email ?? null);
  const companies: SenderContactContext["companies"] = [];
  for (const co of lookup.companies) {
    const { projectId } = await resolveClientProjectId(env.ctx, companyId, { kind: "company", id: co.id }, { kind: "website", verify: false });
    companies.push({ id: co.id, name: co.name, projectId });
  }
  let projectId = directProjectId;
  if (!projectId && scope && companies.length > 0) {
    const withProject = companies.filter((co) => co.projectId);
    if (withProject.length === 1) projectId = withProject[0]!.projectId;
  }
  return { projectId, sender: { contact: lookup.contact, companies } };
}

function senderContactLines(sender: SenderContactContext | undefined, inClientProject: boolean): string[] {
  if (!sender?.contact || sender.companies.length === 0) return [];
  if (inClientProject && sender.companies.length <= 1) return [];
  const list = sender.companies
    .map((co) => `${co.name} (\`company:${co.id}\`${co.projectId ? ", project linked" : ", no project"})`)
    .join("; ");
  return [
    `- Sender contact: ${sender.contact.name} (\`contact:${sender.contact.id}\`) — linked companies: ${list}. Call \`partnersinbiz.crm:list-client-projects\` with \`contact:${sender.contact.id}\` to see every project across their companies.`,
  ];
}

async function createReplyIssue(env: Env, loaded: LoadedConfig, account: AccountRow, row: MessageRow, threadId: string, assignee: { assigneeAgentId?: string; assigneeUserId?: string }): Promise<void> {
  const accounts = await env.store.listAccounts(account.company_id);
  const scope = replyIssueClient(row, accounts.map((item) => item.address));
  // The kit trusts the CRM's link here: the Mailbox does not hold projects.read.
  const { projectId: clientProjectId, sender } = await resolveSenderProjectContext(env, loaded.companyId, row, scope);
  const projectId = clientProjectId ?? await threadSourceProjectId(env, loaded.companyId, threadId);
  const actingUserId = account.owner_user_id && !account.owner_user_id.startsWith("agent:") ? account.owner_user_id : null;
  const shouldAttachFiles = (row.attachments ?? []).length > 0 && !isPrivateMail(row.sent_context) && !isPhishingMessage(row);
  const input = {
    companyId: loaded.companyId,
    title: `Reply needed: ${row.subject}`.slice(0, 200),
    ...assignee,
    actingUserId,
    originKind: `plugin:${PLUGIN_ID}` as const,
    originId: replyOrigin(account.id, threadId),
    priority: (row.triage?.urgency ?? 0) >= 2.5 ? ("high" as const) : ("medium" as const),
    // Defer the agent wakeup until email attachments are uploaded onto the issue,
    // so the agent's very first wake prompt includes all attached files.
    wake: shouldAttachFiles ? false : Boolean(assignee.assigneeAgentId),
    wakeReason: "Mail needs a reply",
  };
  const withoutProject = () => createWorkIssue(env.ctx, { ...input, description: replyIssueDescription(row, account.address, false, sender, laneHandOff(account)) });
  let created: { id: string };
  if (projectId) {
    try {
      created = await createWorkIssue(env.ctx, { ...input, description: replyIssueDescription(row, account.address, true, sender, laneHandOff(account)), projectId });
    } catch (error) {
      // A stale link (an archived project) must not cost the reply.
      env.ctx.logger.info("Reply issue not created in the client's project; opening it without one", { messageId: row.id, projectId, error: errorMessage(error) });
      created = await withoutProject();
    }
  } else {
    created = await withoutProject();
  }
  await env.store.setThreadIssue(account.id, threadId, created.id);
  if (shouldAttachFiles) {
    const outcome = await attachMessageFilesToIssue(env, loaded, account, row, created.id, { skipPhishing: true });
    if (outcome.skipped.length > 0) {
      const skippedLines = outcome.skipped.map((item) => `- ${item.filename}: ${item.reason}`).join("\n");
      await env.ctx.issues.createComment(
        created.id,
        `Some email attachments could not be attached automatically:\n${skippedLines}`,
        loaded.companyId,
      ).catch((error) => {
        env.ctx.logger.info("Could not note skipped email attachments", { issueId: created.id, error: errorMessage(error) });
      });
    }
    if (assignee.assigneeAgentId) {
      await wakeIssue(env.ctx, created.id, loaded.companyId, "Mail needs a reply", actingUserId ? { actorUserId: actingUserId } : undefined);
    }
  }
}

/**
 * New mail on a thread that already has its issue. Closed: reopened, so the
 * mail is not lost. Blocked or waiting: the mail may be what unblocks it, so
 * the assignee is woken. Being worked on: a comment is enough. Returns "create"
 * when the thread has no issue to act on (its create failed, or it is gone).
 */
async function handleFollowUp(env: Env, loaded: LoadedConfig, account: AccountRow, row: MessageRow, threadId: string, assignee: () => Promise<{ assigneeAgentId?: string; assigneeUserId?: string }>): Promise<"create" | "done"> {
  if (Date.now() - receivedMs(row) > FOLLOW_UP_MAX_AGE_MS) return "done";
  // Answered already, say straight from Gmail: closing would pass the done-check, so there is nothing to do.
  if (!unansweredMessage(await env.store.replyThread(account.company_id, threadId), account.id, Boolean(account.cold_lane))) return "done";
  const issueId = await env.store.threadIssueId(account.id, threadId);
  const issue = issueId ? await env.ctx.issues.get(issueId, loaded.companyId) : null;
  if (!issue) return "create";
  const accounts = await env.store.listAccounts(account.company_id);
  const scope = replyIssueClient(row, accounts.map((item) => item.address));
  const { sender } = await resolveSenderProjectContext(env, loaded.companyId, row, scope);
  const closed = issue.status === "done" || issue.status === "cancelled";
  if (closed) {
    const unassigned = !issue.assigneeAgentId && !issue.assigneeUserId;
    await env.ctx.issues.update(issue.id, { status: "todo", ...(unassigned ? await assignee() : {}) }, loaded.companyId);
  }
  const shouldAttachFiles = (row.attachments ?? []).length > 0 && !isPrivateMail(row.sent_context) && !isPhishingMessage(row);
  const attachOutcome = shouldAttachFiles
    ? await attachMessageFilesToIssue(env, loaded, account, row, issue.id, { skipPhishing: true })
    : null;
  const skippedNote = attachOutcome?.skipped.length
    ? `\n\nAttachments not auto-attached:\n${attachOutcome.skipped.map((item) => `- ${item.filename}: ${item.reason}`).join("\n")}`
    : "";
  await env.ctx.issues.createComment(issue.id, `${followUpComment(row, closed, sender, Boolean(issue.projectId), laneHandOff(account))}${skippedNote}`, loaded.companyId);
  if (closed || (issue.status !== "in_progress" && issue.status !== "todo")) await wakeIssueWhenIdle(env.ctx, issue.id, loaded.companyId, "New mail on this thread needs a reply");
  return "done";
}

/** Set for a cold lane mailbox: nobody can draft or send from it here, so its replies go to a person. */
interface LaneHandOff {
  address: string;
  /** The person who owns or connected the mailbox, when known. */
  userId: string | null;
}

function laneHandOff(account: AccountRow): LaneHandOff | null {
  if (!account.cold_lane) return null;
  const userId = [account.owner_user_id, account.connected_by_user_id].find((id) => id && !id.startsWith("agent:")) ?? null;
  return { address: account.address, userId };
}

/** The steps on a lane mailbox's task. The done-check accepts the child issue of step 1. */
function laneSteps(row: MessageRow, lane: LaneHandOff): string[] {
  return [
    `**${lane.address} is a cold lane mailbox: Mailbox cannot draft or send from it.** A person answers this mail from Gmail, signed in as that address.`,
    "",
    `1. Open a child issue **assigned to a person**${lane.userId ? ` (assigneeUserId \`${lane.userId}\`, whose mailbox it is)` : " (the owner, unless someone else answers this mailbox)"}. Put the sender, the subject, the date and what the mail asks for in it, with a suggested answer if you have one. Never answer from another mailbox.`,
    `2. To read the mail: \`partnersinbiz.mailbox:get-message\` (messageId \`${row.id}\`). If you have no access to this mailbox, skip this: the person reads it in Gmail.`,
    "3. If no reply is needed, use `correct-triage` with needsReply false instead of a child issue. Phishing or a legal threat: say so on the child issue and suggest no answer.",
    "",
    "**Done when** a child issue opened after this mail arrived is assigned to a person, a reply was sent from Gmail, or `correct-triage` says no reply is needed. Closing checks it.",
  ];
}

export function followUpComment(row: MessageRow, reopened: boolean, sender?: SenderContactContext, inClientProject = false, lane: LaneHandOff | null = null): string {
  const from = row.from_addr ? `${row.from_addr.name ? `${row.from_addr.name} ` : ""}<${row.from_addr.email}>` : "unknown sender";
  return [
    `**New mail on this thread needs a reply**${reopened ? " (reopened)" : ""}.`,
    "",
    `- From: ${from}`,
    `- Subject: ${row.subject}`,
    `- Received: ${row.received_at ?? row.created_at}`,
    ...senderContactLines(sender, inClientProject),
    "",
    ...(lane ? laneSteps(row, lane) : [
      `1. Read it with \`partnersinbiz.mailbox:get-message\` (messageId \`${row.id}\`), then answer with \`create-draft\` (accountId \`${row.account_id}\`, replyToMessageId \`${row.id}\`), or \`correct-triage\` it if no reply is needed.`,
      `2. If this message asks for changes, fixes, builds, or new deliverables, **you must open an assigned child issue** with the full list of requested work (use \`partnersinbiz.crm:list-client-projects\` on the contact or company to find the project; assign it to the project lead, Engineering, or the Operator to route — never leave it unassigned or skip opening it).${(row.attachments ?? []).length ? " Copy the email's attachments onto the child issue with `partnersinbiz.mailbox:attach-to-issue`." : ""}`,
      "3. Never close this issue `done` with only a comment saying someone else should decide or escalate: if a decision is needed, call `partnersinbiz.cockpit:ask-owner` or open a child issue; if a tool fails, set status to `blocked`.",
    ]),
  ].join("\n");
}

export async function openReplyIssues(env: Env, loaded: LoadedConfig, account: AccountRow, rows: MessageRow[]): Promise<number> {
  if (!loaded.config.replyIssues) return 0;
  const mode = account.auto_tasks_mode ?? "company_default";
  if (mode === "off") return 0;
  let assignee: { assigneeAgentId?: string; assigneeUserId?: string } | null = null;
  const getAssignee = async (): Promise<{ assigneeAgentId?: string; assigneeUserId?: string }> => {
    if (assignee) return assignee;
    if (mode === "owner") {
      assignee = account.owner_user_id && !account.owner_user_id.startsWith("agent:") ? { assigneeUserId: account.owner_user_id } : {};
      return assignee;
    }
    assignee = await replyAssignee(env, loaded);
    return assignee;
  };
  if (mode === "owner" && (!account.owner_user_id || account.owner_user_id.startsWith("agent:"))) return 0;
  let opened = 0;
  const wanted = rows.filter(wantsReply);
  // Team mail (every sender and recipient is ours) opens no Reply-needed issue; it still shows in the inbox (PAR-17319).
  // Except a staff answer on a thread an agent wrote on: the agent's task waits on it (the 0.11.2 project hand-down).
  const own = wanted.length ? await env.store.listAccounts(account.company_id).then((list) => list.map((item) => item.address), () => [account.address]) : [];
  const agentWaits = async (row: MessageRow) => {
    try {
      const thread = row.gmail_thread_id ? await env.store.replyThread(account.company_id, row.gmail_thread_id) : [];
      return thread.some((item) => item.direction === "outbound" && item.status === "sent" && item.draft?.by?.kind === "agent");
    } catch {
      return false;
    }
  };
  const open: MessageRow[] = [];
  for (const row of wanted) if (!isInternalMail(row, own) || (await agentWaits(row))) open.push(row);
  // Newest first: several mails on one thread in a run act once, on the newest.
  const seen = new Set<string>();
  for (const row of open.sort((a, b) => receivedMs(b) - receivedMs(a))) {
    const threadId = row.gmail_thread_id ?? row.gmail_message_id!;
    if (seen.has(threadId)) continue;
    seen.add(threadId);
    try {
      const claimed = await env.store.claimThreadIssue(account.company_id, account.id, threadId);
      if (!claimed && (await handleFollowUp(env, loaded, account, row, threadId, getAssignee)) === "done") continue;
      await createReplyIssue(env, loaded, account, row, threadId, await getAssignee());
      opened += 1;
    } catch (error) {
      env.ctx.logger.info("Reply issue not created or updated", { messageId: row.id, error: errorMessage(error) });
    }
  }
  return opened;
}

export function replyIssueDescription(row: MessageRow, accountAddress: string, inClientProject = false, sender?: SenderContactContext, lane: LaneHandOff | null = null): string {
  const t = row.triage;
  const from = row.from_addr ? `${row.from_addr.name ? `${row.from_addr.name} ` : ""}<${row.from_addr.email}>` : "unknown sender";
  return [
    `New mail in **${accountAddress}** needs a reply.`,
    "",
    `- From: ${from}`,
    `- Subject: ${row.subject}`,
    `- Category: ${t?.category ?? "unknown"}${t?.clientName ? ` · client ${t.clientName}` : ""}`,
    `- Received: ${row.received_at ?? row.created_at}`,
    ...senderContactLines(sender, inClientProject),
    "",
    ...(lane ? laneSteps(row, lane) : [
      `1. Read it with \`partnersinbiz.mailbox:get-message\` (messageId \`${row.id}\`)${(row.attachments ?? []).length ? `; email attachments are auto-attached to this task (or copy them onto a child issue with \`partnersinbiz.mailbox:attach-to-issue\`)` : ""}.`,
      `2. Draft the answer with \`create-draft\` (accountId \`${row.account_id}\`, replyToMessageId \`${row.id}\`) and send it with \`send-draft\` when your delegation allows sending. Log it on the client in the CRM${row.client_ref ? ` (\`${row.client_kind ?? "company"}:${row.client_ref}\`)` : ""}.`,
      inClientProject
        ? `3. If it asks for work beyond a reply (a fix, a build, a change list, a publish), **open a child issue** with that work and **assign it** to the project lead (or Engineering / the Operator to route — never leave a child issue unassigned). This issue is in the client's own project; use another of the client's projects only if the work belongs there (\`partnersinbiz.crm:list-client-projects\`).${(row.attachments ?? []).length ? " Copy the email's attachments onto the child issue with `partnersinbiz.mailbox:attach-to-issue`." : ""}`
        : `3. If it asks for work beyond a reply (a fix, a build, a change list, a publish), **open a child issue** with that work in the project it belongs to and **assign it** to the project lead (or Engineering / the Operator to route — never leave a child issue unassigned): \`partnersinbiz.crm:list-client-projects\` lists a client's projects (for a contact or a company with no direct projects, it also shows projects on their other linked companies). The client shown above is a hint, so check it against what the mail is about. Platform work goes in the company's own platform project. Unsure which project: **still open the child issue** with no project, assign it to Engineering or the Operator to route, and say so on the child issue — do not guess, because the project decides the repository, and never skip opening the child issue.${(row.attachments ?? []).length ? " Copy the email's attachments onto the child issue with `partnersinbiz.mailbox:attach-to-issue`." : ""}`,
      "4. Mark this issue done with what you drafted or sent. Never answer phishing or legal threats: ask the owner instead (`partnersinbiz.cockpit:ask-owner`). Never close `done` with only a comment asking someone else to decide or escalate — open a child issue or call `ask-owner` (which routes non-hard-stops to the deciding seat), or set `blocked` if a tool fails.",
      "",
      "**Done when** the thread has your reply draft or a sent reply, any requested changes/work has an assigned child issue opened after the mail arrived (with email attachments copied onto it if present, or `correct-triage` set `asksForWork: false`), or `correct-triage` says no reply is needed (needsReply false). Closing checks it.",
      "",
      `No access to this mailbox? \`list-mailboxes\` shows your delegation. Ask the owner once (\`partnersinbiz.cockpit:ask-owner\`) to give you access in Mailbox → Mailboxes → Give an agent access.`,
    ]),
  ].join("\n");
}

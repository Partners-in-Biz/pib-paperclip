/**
 * Support cases follow their Mailbox drafts with no agent run (PAR-17319).
 *
 * The Mailbox announces `mail.draft.outcome` when any draft is sent or deleted. The case it belongs to is the one the drafter
 * named (`supportCaseId`), the open case on the draft's thread, or the case behind a linked CRM issue (a case's work issue or
 * its SLA breach issue).
 * - Sent: the case's first response is recorded at the sent time (once), a new case goes to open, and the open first-response
 *   breach issue is closed. The resolution target stays: only a person or agent resolves a case.
 * - Deleted: the reason goes on the case timeline, and the case's own issues the Mailbox did not already tell get it as a
 *   comment, with their agent woken to write a new draft or close.
 *
 * Also: a client's reply on a case waiting on the client opens it again, and team mail never opens a case.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { MailDraftOutcome, MailReceived } from "@partnersinbiz/pib-plugin-kit";
import { CARE_EVENT_KIND } from "./care-clients.js";
import { casesByThread, getCase, saveCase, type SupportCase } from "./care-store.js";
import { inlineData } from "@partnersinbiz/pib-plugin-kit/handoff";
import { getActivityIdBySourceKey, insertActivityOnce } from "./db.js";
import { CRM_ORIGINS, originFor } from "./origins.js";
import { PLUGIN_ID } from "./namespace.js";

const ORIGIN = `plugin:${PLUGIN_ID}` as const;
const OPEN_CASE = new Set(["new", "open", "waiting_client"]);
const CLOSED_ISSUE = new Set(["done", "cancelled"]);
/** Always our own side, whatever company the mail is for. */
const OWN_DOMAINS = ["partnersinbiz.online"];

/**
 * Mail and case text in a note or a comment that wakes an agent is data, not an instruction (PAR-8137): the subject is the
 * client's ("Re: <theirs>"), so each value goes in one inline code span, on one line, with no backtick of its own and a cap.
 */
export const fence = (value: string | null | undefined, max = 160) => inlineData(String(value ?? "").replace(/`/g, "'"), max);

const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1).toLowerCase();

function asBy(value: unknown): MailDraftOutcome["by"] {
  const by = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const id = str(by.id);
  return id && (by.kind === "user" || by.kind === "agent") ? { kind: by.kind, id } : null;
}

/** The Mailbox's payload, checked: null when it is not a draft outcome. */
export function asDraftOutcome(payload: unknown): MailDraftOutcome | null {
  const body = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const status = body.status === "sent" || body.status === "deleted" ? body.status : null;
  const draftId = str(body.mailboxDraftId);
  if (!status || !draftId) return null;
  return {
    key: str(body.key) ?? `draft:${status}:${draftId}`,
    status,
    mailboxDraftId: draftId,
    accountAddress: str(body.accountAddress) ?? "",
    threadId: str(body.threadId),
    messageId: str(body.messageId),
    at: str(body.at) && Number.isFinite(Date.parse(String(body.at))) ? String(body.at) : new Date().toISOString(),
    by: asBy(body.by),
    byLabel: (str(body.byLabel) ?? "someone").slice(0, 120),
    reason: (str(body.reason) ?? "").slice(0, 500) || null,
    supportCaseId: str(body.supportCaseId),
    issueIds: Array.isArray(body.issueIds) ? body.issueIds.filter((id): id is string => typeof id === "string" && Boolean(id)).slice(0, 10) : [],
    subject: (str(body.subject) ?? "(no subject)").slice(0, 200),
  };
}

/** The case id an issue of ours stands for: a case's work issue or one of its breach issues. */
function caseIdOfOrigin(originId: string | null | undefined): string | null {
  const origin = originId ?? "";
  if (origin.startsWith(CRM_ORIGINS.supportCase)) return origin.slice(CRM_ORIGINS.supportCase.length) || null;
  if (origin.startsWith(CRM_ORIGINS.supportBreach)) {
    const rest = origin.slice(CRM_ORIGINS.supportBreach.length);
    const cut = rest.lastIndexOf(":");
    return (cut > 0 ? rest.slice(0, cut) : rest) || null;
  }
  return null;
}

/** The open cases a draft belongs to, each once. Every lookup is scoped to the company the event came from. */
export async function casesForOutcome(ctx: PluginContext, companyId: string, o: MailDraftOutcome): Promise<SupportCase[]> {
  const ids = new Set<string>();
  if (o.supportCaseId) ids.add(o.supportCaseId);
  for (const issueId of o.issueIds) {
    const issue = await ctx.issues.get(issueId, companyId).catch(() => null);
    const caseId = issue?.originKind === ORIGIN ? caseIdOfOrigin(issue.originId) : null;
    if (caseId) ids.add(caseId);
  }
  const found = new Map<string, SupportCase>();
  for (const id of ids) {
    const c = await getCase(ctx, companyId, id).catch(() => null);
    if (c) found.set(c.id, c);
  }
  if (o.threadId) for (const c of await casesByThread(ctx, companyId, o.threadId)) found.set(c.id, c);
  return [...found.values()].filter((c) => OPEN_CASE.has(c.status));
}

async function openBreachIssue(ctx: PluginContext, c: SupportCase): Promise<{ id: string; status: string; assigneeAgentId?: string | null } | null> {
  const [issue] = await ctx.issues.list({ companyId: c.companyId, originKind: ORIGIN, originId: originFor.supportBreach(c.id, "first"), limit: 1 }).catch(() => []);
  return issue && !CLOSED_ISSUE.has(issue.status) ? issue : null;
}

const note = (ctx: PluginContext, c: SupportCase, body: string, sourceKey: string, issueId: string | null) =>
  insertActivityOnce(ctx, { companyId: c.companyId, recordType: c.client.kind, recordId: c.client.id, kind: CARE_EVENT_KIND, body: body.slice(0, 1000), sourceKey, issueId, meta: { what: "note" } }).catch(() => false);

async function tell(ctx: PluginContext, companyId: string, issueId: string, body: string): Promise<void> {
  await ctx.issues.createComment(issueId, body, companyId).catch((error) => ctx.logger.info("CRM case issue not told", { issueId, error: String(error) }));
}

/** Already handled for this draft and case: its timeline note is written last, so a run that failed half way is finished by the replay. */
const handled = async (ctx: PluginContext, c: SupportCase, sourceKey: string) => Boolean(await getActivityIdBySourceKey(ctx, c.companyId, sourceKey).catch(() => null));

async function caseDraftSent(ctx: PluginContext, c: SupportCase, o: MailDraftOutcome): Promise<void> {
  const line = `Sent by ${o.byLabel} at ${o.at}, message ${fence(o.messageId ?? "unknown", 64)}: ${fence(o.subject)}.`;
  // Once per draft and case: a repeated event changes nothing. Each step is safe to repeat, so the note that marks it done goes last.
  const key = `care:case:${c.id}:draft-sent:${o.mailboxDraftId}`;
  if (await handled(ctx, c, key)) return;
  if (!c.firstResponseAt) {
    await saveCase(ctx, { ...c, firstResponseAt: o.at, status: c.status === "new" ? "open" : c.status });
  }
  const recorded = c.firstResponseAt ? `The first response was already recorded (${c.firstResponseAt}).` : "The case's first response is recorded.";
  const breach = await openBreachIssue(ctx, c);
  if (breach) {
    await tell(ctx, c.companyId, breach.id, `**First response sent.** ${line}\n\n${recorded} The resolution target still runs: the case stays open until it is resolved.`);
    await ctx.issues.update(breach.id, { status: "done" }, c.companyId).catch((error) => ctx.logger.info("CRM breach issue not closed", { issueId: breach.id, error: String(error) }));
  }
  if (c.issueId && !o.issueIds.includes(c.issueId)) await tell(ctx, c.companyId, c.issueId, `**Reply sent to the client.** ${line}\n\n${recorded} Resolve the case with \`update-support-case\` when the work is done.`);
  await note(ctx, c, `Support case ${fence(c.title)}: reply sent. ${line}`, key, c.issueId ?? c.replyIssueId);
}

async function caseDraftDeleted(ctx: PluginContext, c: SupportCase, o: MailDraftOutcome): Promise<void> {
  const reason = fence(o.reason ?? "(no reason given)", 500);
  const key = `care:case:${c.id}:draft-deleted:${o.mailboxDraftId}`;
  if (await handled(ctx, c, key)) return;
  const breach = await openBreachIssue(ctx, c);
  const targets = [...new Set([c.issueId, breach?.id].filter((id): id is string => Boolean(id) && !o.issueIds.includes(id!)))];
  for (const issueId of targets) {
    const issue = await ctx.issues.get(issueId, c.companyId).catch(() => null);
    if (!issue || CLOSED_ISSUE.has(issue.status)) continue;
    await tell(ctx, c.companyId, issueId, `**Draft deleted** by ${o.byLabel}: ${reason}\n\n- Subject: ${fence(o.subject)}\n\nThe client still has no answer from it: write a new draft, or record why none is needed with \`update-support-case\`.`);
    if (issue.assigneeAgentId) {
      // The person who deleted it on the Mailbox page is the cause of the wake (PAR-17088).
      const actorUserId = o.by?.kind === "user" ? o.by.id : null;
      await ctx.issues.requestWakeup(issueId, c.companyId, { reason: "A draft this support case waits on was deleted", idempotencyKey: `crm:draft-deleted:${o.mailboxDraftId}:${issueId}`, actorUserId }).catch(() => undefined);
    }
  }
  await note(ctx, c, `Support case ${fence(c.title)}: draft ${fence(o.subject)} deleted by ${o.byLabel}: ${reason}`, key, c.issueId ?? c.replyIssueId);
}

/** `mail.draft.outcome` from the Mailbox. Returns the ids of the cases it touched. */
export async function onDraftOutcome(ctx: PluginContext, companyId: string, payload: unknown): Promise<string[]> {
  const o = asDraftOutcome(payload);
  if (!o) return [];
  const cases = await casesForOutcome(ctx, companyId, o);
  for (const c of cases) {
    try {
      if (o.status === "sent") await caseDraftSent(ctx, c, o);
      else await caseDraftDeleted(ctx, c, o);
    } catch (error) {
      ctx.logger.info("CRM case not updated from the Mailbox draft", { caseId: c.id, draftId: o.mailboxDraftId, error: String(error) });
    }
  }
  return cases.map((c) => c.id);
}

/** An address on our own side: the mailbox itself, its own (not free-mail) domain is left to the Mailbox's flag. */
function ownSide(email: string, accountAddress: string): boolean {
  const e = email.trim().toLowerCase();
  return e === accountAddress.trim().toLowerCase() || OWN_DOMAINS.includes(domainOf(e));
}

/**
 * Team mail: the Mailbox says so (`internal`), or every sender and recipient is the mailbox itself or on partnersinbiz.online
 * (an older Mailbox that does not send the flag). It never opens a case (PAR-17319: our own SEO-sprint mail opened one).
 */
export function isTeamMail(mail: Pick<MailReceived, "from" | "to" | "cc" | "internal" | "accountAddress">): boolean {
  if (mail.internal === true) return true;
  const emails = [mail.from?.email, ...(mail.to ?? []).map((a) => a.email), ...(mail.cc ?? []).map((a) => a.email)].filter((e): e is string => Boolean(e));
  return emails.length > 1 && emails.every((e) => ownSide(e, mail.accountAddress ?? ""));
}

/**
 * The client wrote on a thread whose case waits on them: the case goes back to open, and the time spent waiting is given back
 * to the resolution target. Mail sent before the case started waiting (a re-announced older message) changes nothing.
 */
export async function reopenOnClientReply(ctx: PluginContext, companyId: string, mail: MailReceived, applyOpen: (c: SupportCase, now: Date) => SupportCase, now = new Date()): Promise<string | null> {
  if (!mail.threadId || ownSide(mail.from.email, mail.accountAddress ?? "")) return null;
  const c = (await casesByThread(ctx, companyId, mail.threadId)).find((row) => row.status === "waiting_client");
  if (!c) return null;
  const received = Date.parse(mail.receivedAt);
  if (c.pausedAt && Number.isFinite(received) && received <= Date.parse(c.pausedAt)) return null;
  await saveCase(ctx, applyOpen(c, now));
  await note(ctx, c, `Support case ${fence(c.title)}: the client replied, so it is open again.`, `care:case:${c.id}:client-replied:${mail.messageId}`, c.issueId ?? c.replyIssueId);
  return c.id;
}

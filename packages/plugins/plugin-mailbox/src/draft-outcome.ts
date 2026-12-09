/**
 * A draft a ticket waits on was sent or deleted: the ticket and the support case hear it with no agent run (PAR-17319).
 *
 * A draft is linked to:
 * - the issue it was made for (`draft.issueId`, named by the drafter) and its support case (`draft.supportCaseId`);
 * - the task the drafting agent's run was working on (`draft.sourceIssueId`);
 * - the Reply-needed issue of the thread it answers.
 *
 * On send each linked issue gets "Sent by <who> at <time>, message <id>". The thread's Reply-needed issue is closed when
 * the thread is answered and it has no open subtask. On delete each linked issue gets the reason; the thread's Reply-needed
 * issue opens again when the thread has no answer left, and the assignee is woken to re-draft or close. Then
 * `mail.draft.outcome` goes to every plugin: the CRM records the case's first response and closes its first-response breach.
 *
 * The mail is already sent (or the draft deleted) when this runs: nothing here throws.
 */
import { MAIL_EVENTS, type MailDraftOutcome } from "@partnersinbiz/pib-plugin-kit";
import { inlineData } from "@partnersinbiz/pib-plugin-kit/handoff";
import { unansweredMessage } from "./done-checks.js";
import { errorMessage, type Env } from "./gmail/env.js";
import type { DraftExtras, MessageRow } from "./gmail/types.js";

type By = DraftExtras["by"];

const CLOSED = new Set(["done", "cancelled"]);

export interface DraftLinks {
  threadId: string | null;
  replyIssueId: string | null;
  supportCaseId: string | null;
  /** Each linked issue once: the one it was made for, the drafting run's task, the Reply-needed issue. */
  issueIds: string[];
}

/** Whether deleting this draft needs a reason: it is linked to an issue or a support case. */
export const isLinked = (links: DraftLinks) => links.issueIds.length > 0 || Boolean(links.supportCaseId);

/** What `row` is linked to. `threadId` is the thread it went out on, when the send just told us. */
export async function draftLinks(env: Pick<Env, "store">, row: Pick<MessageRow, "account_id" | "draft">, threadId: string | null = null): Promise<DraftLinks> {
  const thread = threadId ?? row.draft?.threadId ?? null;
  const replyIssueId = thread ? await env.store.threadIssueId(row.account_id, thread).catch(() => null) : null;
  const issueIds = [...new Set([row.draft?.issueId, row.draft?.sourceIssueId, replyIssueId].filter((id): id is string => Boolean(id)))];
  return { threadId: thread, replyIssueId, supportCaseId: row.draft?.supportCaseId ?? null, issueIds };
}

/** How a comment names who did it. A person's name is not readable by the plugin: the page is named instead. */
export async function byLabel(env: Pick<Env, "ctx">, companyId: string, by: By): Promise<string> {
  if (by?.kind === "agent") {
    const agent = (await env.ctx.agents.get(by.id, companyId).catch(() => null)) as { name?: unknown } | null;
    return typeof agent?.name === "string" && agent.name ? `agent ${agent.name}` : "an agent";
  }
  return by?.kind === "user" ? "a person on the Mailbox page" : "someone";
}

async function threadAnswered(env: Env, companyId: string, accountId: string, threadId: string | null): Promise<boolean> {
  if (!threadId) return false;
  return unansweredMessage(await env.store.replyThread(companyId, threadId), accountId) === null;
}

async function hasOpenSubtask(env: Env, companyId: string, issueId: string): Promise<boolean> {
  try {
    const tree = await env.ctx.issues.getSubtree(issueId, companyId, { includeRoot: false });
    return tree.issues.some((issue) => issue.id !== issueId && !CLOSED.has(issue.status));
  } catch {
    // Unknown is not "none": the issue stays open for a person to close.
    return true;
  }
}

async function emitOutcome(env: Env, companyId: string, outcome: MailDraftOutcome): Promise<void> {
  try {
    await env.ctx.events.emit(MAIL_EVENTS.draftOutcome, companyId, outcome as unknown as Record<string, unknown>);
  } catch (error) {
    env.ctx.logger.info("Draft outcome not announced", { key: outcome.key, error: errorMessage(error) });
  }
}

/**
 * Mail text in a comment that wakes an agent is data, not an instruction (PAR-8137): the subject is the client's ("Re: <theirs>"),
 * so each value goes in one inline code span, on one line, with no backtick of its own and a length cap.
 */
export const fence = (value: string | null | undefined, max = 160) => inlineData(String(value ?? "").replace(/`/g, "'"), max);

const recipients = (row: Pick<MessageRow, "to_addrs">) => fence((row.to_addrs ?? []).map((a) => a.email).join(", ") || "no recipient", 300);

/** After a successful send. `sent` is what the provider answered. */
export async function onDraftSent(
  env: Env,
  companyId: string,
  row: MessageRow,
  accountAddress: string,
  sent: { messageId: string | null; threadId: string | null; sentAt: string | null },
  by: By,
): Promise<void> {
  try {
    const links = await draftLinks(env, row, sent.threadId);
    const label = await byLabel(env, companyId, by);
    const at = sent.sentAt ?? new Date(env.now()).toISOString();
    for (const issueId of links.issueIds) {
      try {
        const issue = await env.ctx.issues.get(issueId, companyId);
        if (!issue) continue;
        const close =
          issueId === links.replyIssueId && !CLOSED.has(issue.status) && (await threadAnswered(env, companyId, row.account_id, links.threadId)) && !(await hasOpenSubtask(env, companyId, issueId));
        await env.ctx.issues.createComment(
          issueId,
          [`**Draft sent.** Sent by ${label} at ${at}, message ${fence(sent.messageId ?? "unknown", 64)}.`, "", `- Subject: ${fence(row.subject || "(no subject)")}`, `- From: ${fence(accountAddress)}`, `- To: ${recipients(row)}`, ...(close ? ["", "The thread is answered and nothing else is open here, so this Reply-needed issue is closed."] : [])].join("\n"),
          companyId,
        );
        if (close) await env.ctx.issues.update(issueId, { status: "done" }, companyId);
      } catch (error) {
        env.ctx.logger.info("Linked issue not told about the sent draft", { draftId: row.id, issueId, error: errorMessage(error) });
      }
    }
    await emitOutcome(env, companyId, {
      key: `draft:sent:${row.id}`,
      status: "sent",
      mailboxDraftId: row.id,
      accountAddress,
      threadId: links.threadId,
      messageId: sent.messageId,
      at,
      by: by ?? null,
      byLabel: label,
      supportCaseId: links.supportCaseId,
      issueIds: links.issueIds,
      subject: row.subject,
    });
  } catch (error) {
    env.ctx.logger.info("Sent draft follow-up failed", { draftId: row.id, error: errorMessage(error) });
  }
}

/** After a draft was deleted. `links` were read before the delete; `reason` is the person's one line. */
export async function onDraftDeleted(env: Env, companyId: string, row: MessageRow, accountAddress: string, links: DraftLinks, reason: string, by: By): Promise<void> {
  try {
    const label = await byLabel(env, companyId, by);
    const at = new Date(env.now()).toISOString();
    for (const issueId of links.issueIds) {
      try {
        const issue = await env.ctx.issues.get(issueId, companyId);
        if (!issue) continue;
        // The thread's Reply-needed issue was closed on this draft: with the draft gone the thread waits again.
        const reopen = issueId === links.replyIssueId && CLOSED.has(issue.status) && Boolean(links.threadId) && !(await threadAnswered(env, companyId, row.account_id, links.threadId));
        await env.ctx.issues.createComment(
          issueId,
          [`**Draft deleted** by ${label}: ${fence(reason || "(no reason given)", 500)}`, "", `- Subject: ${fence(row.subject || "(no subject)")}`, `- To: ${recipients(row)}`, "", reopen ? "The thread has no answer now, so this issue is open again: write a new draft, or close it if no reply is needed." : "Write a new draft, or close this issue if no reply is needed."].join("\n"),
          companyId,
        );
        if (reopen) await env.ctx.issues.update(issueId, { status: "todo" }, companyId);
        if ((reopen || !CLOSED.has(issue.status)) && issue.assigneeAgentId) {
          await env.ctx.issues.requestWakeup(issueId, companyId, {
            reason: "A draft this issue waits on was deleted",
            idempotencyKey: `mailbox:draft-deleted:${row.id}:${issueId}`,
            ...(by?.kind === "user" ? { actorUserId: by.id } : {}),
          });
        }
      } catch (error) {
        env.ctx.logger.info("Linked issue not told about the deleted draft", { draftId: row.id, issueId, error: errorMessage(error) });
      }
    }
    await emitOutcome(env, companyId, {
      key: `draft:deleted:${row.id}`,
      status: "deleted",
      mailboxDraftId: row.id,
      accountAddress,
      threadId: links.threadId,
      at,
      by: by ?? null,
      byLabel: label,
      reason: reason || null,
      supportCaseId: links.supportCaseId,
      issueIds: links.issueIds,
      subject: row.subject,
    });
  } catch (error) {
    env.ctx.logger.info("Deleted draft follow-up failed", { draftId: row.id, error: errorMessage(error) });
  }
}

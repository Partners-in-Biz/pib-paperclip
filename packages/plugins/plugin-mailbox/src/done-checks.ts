/**
 * Done-check for the "Reply needed" issues the Mailbox opens, one per Gmail
 * thread (origin `mailbox:reply:<accountId>:<threadId>`). The kit runs it when
 * an agent marks one done (`registerDoneChecks`); a person's close is never
 * checked.
 *
 * Done when the newest mail in the thread that still needs a reply has an
 * answer after it: a reply draft (`create-draft` with `replyToMessageId`,
 * also once queued or sent) or a sent message in the thread (sent from the
 * Mailbox or straight from Gmail). Also done when nothing in the thread needs
 * a reply any more: `correct-triage` set needsReply false or another category.
 *
 * The reconnect issue is a person's job (a Google sign-in) and has no check.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { RISK_THRESHOLDS, type DoneCheckIssue, type DoneCheckResult, type DoneCheckRule } from "@partnersinbiz/pib-plugin-kit";
import type { GmailStore } from "./db.js";
import { isPhishingMessage } from "./gmail/attachments.js";
import { opensReplyTask } from "./gmail/triage.js";
import type { MessageRow } from "./gmail/types.js";
import { isPrivateMail } from "./private-mail.js";

export const REPLY_ORIGIN_PREFIX = "mailbox:reply:";

/** `mailbox:reply:<accountId>:<threadId>`. */
export function replyOrigin(accountId: string, threadId: string): string {
  return `${REPLY_ORIGIN_PREFIX}${accountId}:${threadId}`;
}

export function parseReplyOrigin(originId: string | null | undefined): { accountId: string; threadId: string } | null {
  if (typeof originId !== "string" || !originId.startsWith(REPLY_ORIGIN_PREFIX)) return null;
  const rest = originId.slice(REPLY_ORIGIN_PREFIX.length);
  const cut = rest.indexOf(":");
  if (cut <= 0 || cut === rest.length - 1) return null;
  return { accountId: rest.slice(0, cut), threadId: rest.slice(cut + 1) };
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** When a message arrived or was sent; a draft counts from when it was saved. */
function timeOf(row: MessageRow): number {
  return Date.parse(row.received_at ?? row.created_at) || 0;
}

function timestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return Date.parse(value) || 0;
  return 0;
}

/** Inbound mail that still asks for a written reply: the same test that opened the issue. */
export function needsReply(row: MessageRow): boolean {
  if (row.direction !== "inbound") return false;
  const category = row.category ?? row.triage?.category ?? null;
  return opensReplyTask({ category, needsReply: num(row.needs_reply), phishing: num(row.phishing), bulk: Boolean(row.bulk), clientSource: row.triage?.clientSource, countOnly: row.triage?.countOnly });
}

/** Inbound mail that also asks for changes, fixes, builds, or project work beyond a reply. */
export function asksForWork(row: MessageRow): boolean {
  if (!needsReply(row)) return false;
  const score = row.triage?.asksForWork;
  return score != null && num(score) >= RISK_THRESHOLDS.update;
}

/** Our answer in the thread: a draft, queued or sent reply. */
function isAnswer(row: MessageRow): boolean {
  return row.direction === "outbound" && (row.status === "draft" || row.status === "queued" || row.status === "sent");
}

/**
 * The newest message of this mailbox's thread that still needs a reply and has
 * no answer after it, or null when the thread is answered or needs none.
 */
export function unansweredMessage(rows: MessageRow[], accountId: string): MessageRow | null {
  const waiting = rows.filter((row) => row.account_id === accountId && needsReply(row)).sort((a, b) => timeOf(b) - timeOf(a))[0];
  if (!waiting) return null;
  const since = timeOf(waiting);
  return rows.some((row) => isAnswer(row) && timeOf(row) >= since) ? null : waiting;
}

/**
 * The newest inbound message in this mailbox's thread that asks for changes/work
 * beyond a reply, or null when no message in the thread asks for work.
 */
export function newestWorkRequest(rows: MessageRow[], accountId: string): MessageRow | null {
  return rows.filter((row) => row.account_id === accountId && asksForWork(row)).sort((a, b) => timeOf(b) - timeOf(a))[0] ?? null;
}

function formatFrom(row: MessageRow): string {
  return row.from_addr ? (row.from_addr.name ? `${row.from_addr.name} <${row.from_addr.email}>` : row.from_addr.email) : "the sender";
}

export async function checkReplyThread(
  store: Pick<GmailStore, "replyThread">,
  issue: DoneCheckIssue,
  ctx?: Pick<PluginContext, "issues">,
): Promise<DoneCheckResult> {
  const ref = parseReplyOrigin(issue.originId);
  if (!ref) return { done: true };
  const rows = await store.replyThread(issue.companyId, ref.threadId);
  const missing: string[] = [];

  const waiting = unansweredMessage(rows, ref.accountId);
  if (waiting) {
    missing.push(
      `"${waiting.subject}" from ${formatFrom(waiting)} still has no reply: draft one with \`create-draft\` (accountId \`${waiting.account_id}\`, replyToMessageId \`${waiting.id}\`), or \`correct-triage\` it with needsReply false when no reply is needed.`,
    );
  }

  const workMsg = newestWorkRequest(rows, ref.accountId);
  if (workMsg && ctx?.issues) {
    type ChildSummary = {
      id: string;
      identifier?: string | null;
      status?: string | null;
      createdAt?: unknown;
      assigneeAgentId?: string | null;
      assigneeUserId?: string | null;
    };
    let children: ChildSummary[] | null = null;
    if (typeof ctx.issues.getSubtree === "function") {
      const subtree = await ctx.issues.getSubtree(issue.id, issue.companyId, { includeRoot: false }).catch(() => null);
      if (subtree && Array.isArray(subtree.issues)) children = subtree.issues as ChildSummary[];
    }
    if (children === null && typeof ctx.issues.list === "function") {
      const listed = await ctx.issues.list({ companyId: issue.companyId, limit: 200 }).catch(() => null);
      if (Array.isArray(listed)) {
        children = listed.filter((item) => (item as { parentId?: string | null }).parentId === issue.id) as ChildSummary[];
      }
    }
    if (children !== null) {
      const since = timeOf(workMsg) - 60_000;
      const activeChildren = children.filter((child) => {
        if (child.id === issue.id) return false;
        if (child.status === "cancelled") return false;
        const created = timestampMs(child.createdAt);
        // If the host omitted createdAt, accept any active child issue; otherwise require one created after the mail arrived.
        return created === 0 || created >= since;
      });
      if (activeChildren.length === 0) {
        missing.push(
          `"${workMsg.subject}" from ${formatFrom(workMsg)} asks for changes or work, but no child issue was opened after it arrived: open a child issue for the work and assign it to the project lead (or Engineering / the Operator to route — never leave it unassigned or skip it), or call \`correct-triage\` on \`${workMsg.id}\` with \`asksForWork: false\` if no work ticket is needed.`,
        );
      } else {
        const unassigned = activeChildren.filter(
          (child) => child.status !== "done" && !child.assigneeAgentId && !child.assigneeUserId,
        );
        if (unassigned.length > 0) {
          const labels = unassigned.map((child) => child.identifier ?? child.id).join(", ");
          missing.push(
            `Child work issue ${labels} has no assignee: assign it to the project lead (or Engineering / the Operator to route) so someone owns the work — never leave a work ticket unassigned.`,
          );
        }

        const expectedAttachments =
          (workMsg.attachments ?? []).length > 0 && !isPrivateMail(workMsg.sent_context) && !isPhishingMessage(workMsg);
        if (expectedAttachments && typeof ctx.issues.listAttachments === "function") {
          let anyChildHasAttachments = false;
          let checked = false;
          for (const child of activeChildren) {
            const atts = await ctx.issues.listAttachments(child.id, issue.companyId).catch(() => null);
            if (Array.isArray(atts)) {
              checked = true;
              if (atts.length > 0) {
                anyChildHasAttachments = true;
                break;
              }
            }
          }
          if (checked && !anyChildHasAttachments) {
            const first = activeChildren[0]!;
            const targetLabel = first.identifier ?? first.id;
            missing.push(
              `"${workMsg.subject}" has ${(workMsg.attachments ?? []).length} attachment(s), but none were copied to child work issue ${targetLabel}: call \`partnersinbiz.mailbox:attach-to-issue\` (messageId \`${workMsg.id}\`, issueId \`${first.id}\`) so the assigned agent has the files directly on the ticket.`,
            );
          }
        }
      }
    }
  }

  return missing.length === 0 ? { done: true } : { done: false, missing };
}

/** The Mailbox's one kind of agent work: answering a thread (and ticketing requested work). */
export function mailboxDoneChecks(store: Pick<GmailStore, "replyThread">): DoneCheckRule[] {
  return [{ originPrefix: REPLY_ORIGIN_PREFIX, label: "Reply needed", check: (issue, ctx) => checkReplyThread(store, issue, ctx) }];
}

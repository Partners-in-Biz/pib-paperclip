/**
 * 30-day retention of Google-derived mail text (PAR-20329 T2).
 *
 * Once a day (per UTC day, per company) the hourly housekeeping calls `runRetention`. Mail older than 30 days (received_at, else created_at)
 * loses what Google gave us: body, snippet, triage, category, scores, attachment list and (for settled sends) the stored draft. Sorting
 * decisions about a message are deleted. A Reply-needed issue whose newest mail is older than 30 days loses the quoted snippet in its
 * description. Ids, thread ids, addresses, subject, labels, direction, status, dates, client refs, send keys, `thread_issues` and
 * `send_requests` stay: the sync and the reply dedupe need them.
 *
 * It writes nothing unless `retention.dryRun` is explicitly `false` in the company's Mailbox settings. A missing setting is a dry run, which
 * only logs the counts. A settings read that throws (or a state read that throws) does nothing at all (PAR-9611). Never throws.
 *
 * What it does not touch: unsubscribe.ts (proxy proof: ok, time, a probe address) and esp/runtime.ts (provider state: a code and the provider's
 * own error text) hold no Gmail text.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { readConfig } from "@partnersinbiz/pib-plugin-kit";
import { SqlStore } from "./db.js";
import { errorMessage } from "./gmail/env.js";

export const RETENTION_DAYS = 30;
/** Replaces the quoted snippet of an issue description. Its presence is the "done" marker: the rewrite runs once. */
export const MAIL_TEXT_REMOVED = "Mail text removed after 30 days. Read it with get-message while the mail is in Gmail.";
/** Message statuses whose stored draft (the send's request copy) is cleared. An open draft (`draft`) is never touched. */
const SETTLED_STATUSES = "'synced','sent','queued','handed_to_gmail'";
const ISSUE_BATCH = 200;
const ISSUE_MAX_PER_RUN = 2000;

interface RetentionState {
  day: string;
  /** Issues whose newest mail is older than this were handled by an earlier real run. */
  issuesThrough: string | null;
}

export interface RetentionCounts {
  messages: number;
  decisions: number;
  issues: number;
}

const stateKey = (companyId: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "mailbox-retention", stateKey: "daily" });

/** The issue description with the quoted mail text replaced; null when there is nothing to replace or it was done already. */
export function ageIssueDescription(description: string | null | undefined): string | null {
  if (!description || description.includes(MAIL_TEXT_REMOVED)) return null;
  const quote = /(^|\n)> [^\n]*(?:\n(?!\n)[^\n]*)*?(?=\n\n1\. )/;
  if (!quote.test(description)) return null;
  return description.replace(quote, (_all, lead: string) => `${lead}${MAIL_TEXT_REMOVED}`);
}

export async function runRetention(ctx: PluginContext, companyId: string, nowMs: number): Promise<void> {
  try {
    let raw: Record<string, unknown>;
    let state: Partial<RetentionState> | null;
    try {
      raw = await readConfig(ctx, companyId);
      state = (await ctx.state.get(stateKey(companyId))) as Partial<RetentionState> | null;
    } catch (error) {
      ctx.logger.info("Mail retention skipped: settings or state unreadable", { companyId, error: errorMessage(error) });
      return;
    }
    const retention = raw?.retention;
    const dryRun = !(retention && typeof retention === "object" && !Array.isArray(retention) && (retention as Record<string, unknown>).dryRun === false);
    const day = new Date(nowMs).toISOString().slice(0, 10);
    if (state && typeof state === "object" && state.day === day) return;
    const through = state && typeof state.issuesThrough === "string" ? state.issuesThrough : null;

    const store = new SqlStore(ctx.db);
    const cutoff = new Date(nowMs - RETENTION_DAYS * 86_400_000).toISOString();
    const counts = dryRun ? await countRetention(store, companyId, cutoff, through) : await applyRetention(ctx, store, companyId, cutoff, through);
    ctx.logger.info(dryRun ? "Mail retention dry run: would change" : "Mail retention applied", { companyId, cutoff, ...counts.counts });
    await ctx.state.set(stateKey(companyId), { day, issuesThrough: dryRun ? through : counts.issuesThrough } satisfies RetentionState);
  } catch (error) {
    ctx.logger.info("Mail retention failed; the next day tries again", { companyId, error: errorMessage(error) });
  }
}

/** The rows an old message update would change: only those that still hold text, so a second run changes nothing. */
function staleMessages(store: SqlStore): string {
  return `FROM ${store.t("messages")}
    WHERE company_id = $1 AND status <> 'draft' AND COALESCE(received_at, created_at) < $2::timestamptz
      AND (body <> '' OR snippet IS NOT NULL OR triage IS NOT NULL OR category IS NOT NULL OR urgency IS NOT NULL OR needs_reply IS NOT NULL
           OR phishing IS NOT NULL OR attachments <> '[]'::jsonb OR (draft IS NOT NULL AND status IN (${SETTLED_STATUSES})))`;
}

function oldDecisions(store: SqlStore): string {
  return `FROM ${store.t("decisions")} WHERE company_id = $1 AND subject_kind = 'message' AND created_at < $2::timestamptz`;
}

/** Threads' issues whose newest mail is older than the cutoff, from the watermark on, oldest first. */
async function issueBatch(store: SqlStore, companyId: string, cutoff: string, after: { at: string | null; id: string }, limit: number) {
  return store.db.query<{ issue_id: string; newest: string }>(
    `SELECT ti.issue_id AS issue_id, max(COALESCE(m.received_at, m.created_at)) AS newest
       FROM ${store.t("thread_issues")} ti
       JOIN ${store.t("messages")} m ON m.account_id = ti.account_id AND m.gmail_thread_id = ti.gmail_thread_id
      WHERE ti.company_id = $1 AND ti.issue_id IS NOT NULL
      GROUP BY ti.issue_id
     HAVING max(COALESCE(m.received_at, m.created_at)) < $2::timestamptz
        AND (max(COALESCE(m.received_at, m.created_at)), ti.issue_id) > (COALESCE($3::timestamptz, '-infinity'::timestamptz), $4::text)
      ORDER BY newest, ti.issue_id
      LIMIT ${Math.trunc(limit)}`,
    [companyId, cutoff, after.at, after.id],
  );
}

async function countRetention(store: SqlStore, companyId: string, cutoff: string, through: string | null): Promise<{ counts: RetentionCounts; issuesThrough: string | null }> {
  const messages = await store.db.query<{ n: string | number }>(`SELECT count(*) AS n ${staleMessages(store)}`, [companyId, cutoff]);
  const decisions = await store.db.query<{ n: string | number }>(`SELECT count(*) AS n ${oldDecisions(store)}`, [companyId, cutoff]);
  const issues = await store.db.query<{ n: string | number }>(
    `SELECT count(*) AS n FROM (SELECT ti.issue_id FROM ${store.t("thread_issues")} ti
       JOIN ${store.t("messages")} m ON m.account_id = ti.account_id AND m.gmail_thread_id = ti.gmail_thread_id
      WHERE ti.company_id = $1 AND ti.issue_id IS NOT NULL GROUP BY ti.issue_id
     HAVING max(COALESCE(m.received_at, m.created_at)) < $2::timestamptz
        AND max(COALESCE(m.received_at, m.created_at)) >= COALESCE($3::timestamptz, '-infinity'::timestamptz)) x`,
    [companyId, cutoff, through],
  );
  return { counts: { messages: Number(messages[0]?.n ?? 0), decisions: Number(decisions[0]?.n ?? 0), issues: Number(issues[0]?.n ?? 0) }, issuesThrough: through };
}

async function applyRetention(ctx: PluginContext, store: SqlStore, companyId: string, cutoff: string, through: string | null): Promise<{ counts: RetentionCounts; issuesThrough: string | null }> {
  // Issues first: a failure here leaves the message text in place for the next day instead of losing the link between them.
  const issues = await ageIssues(ctx, store, companyId, cutoff, through);
  const blanked = await store.db.execute(
    `UPDATE ${store.t("messages")} SET body = '', snippet = NULL, triage = NULL, category = NULL, urgency = NULL, needs_reply = NULL, phishing = NULL,
            attachments = '[]'::jsonb, draft = CASE WHEN status IN (${SETTLED_STATUSES}) THEN NULL ELSE draft END
      WHERE id IN (SELECT id ${staleMessages(store)})`,
    [companyId, cutoff],
  );
  const decisions = await store.db.execute(`DELETE ${oldDecisions(store)}`, [companyId, cutoff]);
  return { counts: { messages: blanked.rowCount ?? 0, decisions: decisions.rowCount ?? 0, issues: issues.rewritten }, issuesThrough: issues.through };
}

async function ageIssues(ctx: PluginContext, store: SqlStore, companyId: string, cutoff: string, through: string | null): Promise<{ rewritten: number; through: string | null }> {
  let rewritten = 0;
  let seen = 0;
  let after = { at: through, id: "" };
  let watermark = through;
  while (seen < ISSUE_MAX_PER_RUN) {
    const batch = await issueBatch(store, companyId, cutoff, after, ISSUE_BATCH);
    for (const row of batch) {
      try {
        const issue = await ctx.issues.get(row.issue_id, companyId);
        const next = ageIssueDescription(issue?.description);
        if (next !== null) {
          await ctx.issues.update(row.issue_id, { description: next }, companyId);
          rewritten += 1;
        }
      } catch (error) {
        const text = errorMessage(error);
        // A gone issue has nothing to age; any other failure stops here, and the next day resumes at this issue.
        if (!/not found|no such|does not exist/i.test(text)) {
          ctx.logger.info("Mail retention: issue text not aged", { companyId, issueId: row.issue_id, error: text.slice(0, 160) });
          return { rewritten, through: watermark };
        }
      }
      watermark = row.newest;
      after = { at: row.newest, id: row.issue_id };
      seen += 1;
    }
    if (batch.length < ISSUE_BATCH) break;
  }
  return { rewritten, through: watermark };
}

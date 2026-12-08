/**
 * PAR-17319 backfill report: open support cases whose reply already went out, or whose draft is gone, from before the Mailbox
 * told the CRM about sent and deleted drafts. For PiB to clean up by hand. Writes nothing: one READ ONLY transaction.
 *
 *   DATABASE_URL=... packages/db/node_modules/.bin/tsx scripts/support-draft-backfill-report.ts [--company <id>] [--json]
 *
 * Each open case (new, open, waiting_client) is listed under the first finding that fits:
 * - sent_not_recorded: a reply went out on the case's thread after it opened, but no first response is recorded.
 * - breach_still_open: the first response is recorded, but the first-response SLA breach issue is still open.
 * - no_draft_left: no first response, no reply sent, and no open draft on the thread or for the case. The draft was deleted
 *   (before this change a deletion left no trace on the case) or never written.
 */
import { createRequire } from "node:module";
import { createDb } from "../packages/db/src/index.js";
import { pluginNamespace as crmNamespace } from "../packages/plugins/plugin-crm/src/namespace.js";
import { pluginNamespace as mailboxNamespace } from "../packages/plugins/plugin-mailbox/src/namespace.js";

const { sql } = createRequire(new URL("../server/package.json", import.meta.url))("drizzle-orm");

const args = process.argv.slice(2);
const companyArg = args.includes("--company") ? args[args.indexOf("--company") + 1] ?? null : null;
const asJson = args.includes("--json");

type Row = {
  case_id: string;
  company_id: string;
  company: string | null;
  title: string;
  status: string;
  thread_id: string | null;
  opened_at: string;
  first_response_at: string | null;
  last_sent_at: string | null;
  open_drafts: number;
  breach_issue: string | null;
  case_issue: string | null;
};

function rowsOf(result: unknown): Record<string, unknown>[] {
  return Array.isArray(result) ? (result as Record<string, unknown>[]) : ((result as { rows?: Record<string, unknown>[] }).rows ?? []);
}

function finding(r: Row): string | null {
  if (!r.first_response_at && r.last_sent_at) return "sent_not_recorded";
  if (r.first_response_at && r.breach_issue) return "breach_still_open";
  if (!r.first_response_at && !r.last_sent_at && Number(r.open_drafts) === 0) return "no_draft_left";
  return null;
}

const NEXT: Record<string, string> = {
  sent_not_recorded: "Record the first response (update-support-case firstResponse true) and close the first-response breach issue.",
  breach_still_open: "Close the first-response breach issue: the response is recorded.",
  no_draft_left: "Check the case: write a new reply, or resolve it with what happened.",
};

async function main() {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("Set DATABASE_URL");
  const crm = crmNamespace();
  const mailbox = mailboxNamespace();
  const db = createDb(url);
  const rows = await db.transaction(async (tx: { execute: (query: unknown) => Promise<unknown> }) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    return rowsOf(await tx.execute(sql`
      SELECT c.id AS case_id, c.company_id, co.name AS company, c.title, c.status, c.thread_id,
             c.created_at::text AS opened_at, c.first_response_at::text AS first_response_at,
             (SELECT max(coalesce(m.received_at, m.created_at))::text FROM ${sql.raw(`"${mailbox}".messages`)} m
               WHERE m.company_id = c.company_id AND c.thread_id IS NOT NULL AND m.gmail_thread_id = c.thread_id
                 AND m.direction = 'outbound' AND m.status = 'sent' AND coalesce(m.received_at, m.created_at) >= c.created_at) AS last_sent_at,
             (SELECT count(*)::int FROM ${sql.raw(`"${mailbox}".messages`)} m
               WHERE m.company_id = c.company_id AND m.direction = 'outbound' AND m.status IN ('draft', 'queued')
                 AND ((c.thread_id IS NOT NULL AND m.draft ->> 'threadId' = c.thread_id) OR m.draft ->> 'supportCaseId' = c.id)) AS open_drafts,
             (SELECT coalesce(i.identifier, i.id::text) FROM issues i
               WHERE i.company_id::text = c.company_id AND i.origin_id = 'crm:support-breach:' || c.id || ':first'
                 AND i.status NOT IN ('done', 'cancelled') LIMIT 1) AS breach_issue,
             (SELECT coalesce(i.identifier, i.id::text) FROM issues i
               WHERE i.company_id::text = c.company_id AND i.id::text = coalesce(c.issue_id, c.reply_issue_id) LIMIT 1) AS case_issue
        FROM ${sql.raw(`"${crm}".support_cases`)} c
        LEFT JOIN companies co ON co.id::text = c.company_id
       WHERE c.status IN ('new', 'open', 'waiting_client')
         AND (${companyArg}::text IS NULL OR c.company_id = ${companyArg})
       ORDER BY c.company_id, c.created_at`)) as unknown as Row[];
  });
  const report = rows.map((r) => ({ ...r, finding: finding(r) })).filter((r) => r.finding);
  if (asJson) return console.log(JSON.stringify(report, null, 2));
  console.log(`# Open support cases to clean up (PAR-17319 backfill, read-only, ${new Date().toISOString()})\n`);
  console.log(`${rows.length} open case(s) checked, ${report.length} need a look.\n`);
  for (const kind of Object.keys(NEXT)) {
    const list = report.filter((r) => r.finding === kind);
    if (!list.length) continue;
    console.log(`## ${kind} (${list.length})\n\n${NEXT[kind]}\n`);
    console.log("| Company | Case | Title | Status | Opened | Last reply sent | Case issue | Breach issue |");
    console.log("|---|---|---|---|---|---|---|---|");
    for (const r of list) {
      console.log(`| ${r.company ?? r.company_id} | \`${r.case_id.slice(0, 8)}\` | ${r.title.replace(/\|/g, "/").slice(0, 80)} | ${r.status} | ${r.opened_at.slice(0, 16)} | ${r.last_sent_at?.slice(0, 16) ?? "-"} | ${r.case_issue ?? "-"} | ${r.breach_issue ?? "-"} |`);
    }
    console.log("");
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);

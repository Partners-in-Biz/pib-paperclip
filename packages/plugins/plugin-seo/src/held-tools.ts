/**
 * What an agent may still call on a paused or archived sprint (PAR-15785, plan F6). A paused sprint goes fully still: an agent's
 * tool call that names it (by `sprintId`, or by the id of one of its rows: task, keyword, backlink, content, finding, optimization,
 * playbook change) is refused unless the tool only reads, or changes the sprint's status. A call that names no sprint (a site check
 * by url only, a company-wide playbook change) is not held. Every tool in SEO_TOOL_DECLARATIONS is classified here; tests/held-tools.spec.ts fails on a tool that is
 * missing, so a new tool has to be placed on one side on purpose.
 */
import * as db from "./db.js";
import { isFrozenSprint } from "./engine/sprint.js";
import type { Env, Params } from "./service/common.js";

export type HeldClass = "allowed" | "refused";

export const HELD_TOOLS: Readonly<Record<string, HeldClass>> = {
  // Sprints: reads, and the status changes themselves (pause again with parkIssues, resume, archive).
  "list-sprints": "allowed",
  "create-sprint": "refused",
  "get-sprint": "allowed",
  "get-switches": "allowed",
  today: "allowed",
  "set-autopilot": "refused",
  "update-sprint": "refused",
  "change-plan": "refused",
  "pause-sprint": "allowed",
  "resume-sprint": "allowed",
  "archive-sprint": "allowed",
  "post-digest": "refused",
  // The site-live gate: a held sprint must stay checkable; marking live is a person's call (the tool refuses an agent itself).
  "check-site-live": "allowed",
  "mark-site-live": "allowed",
  // Tasks
  "list-tasks": "allowed",
  "start-task": "refused",
  "complete-task": "refused",
  "block-task": "refused",
  "compact-task-thread": "refused",
  "split-task": "refused",
  "skip-task": "refused",
  "attach-task-issue": "refused",
  "add-task": "refused",
  "request-build": "refused",
  "start-tasks-now": "refused",
  "approve-page-apply": "refused",
  "revoke-page-apply": "refused",
  // Previews and client facts
  "create-preview": "refused",
  "review-preview": "refused",
  "draft-progress-report": "refused",
  "propose-client-facts": "refused",
  "get-client-facts": "allowed",
  "confirm-client-facts": "refused",
  "list-previews": "allowed",
  "city-page-check": "refused",
  "cancel-previews": "refused",
  "set-rehearsal-preview": "refused",
  // Keywords, backlinks, content
  "list-keywords": "allowed",
  "add-keywords": "refused",
  "update-keyword": "refused",
  "retire-keyword": "refused",
  "record-position": "refused",
  "keyword-history": "allowed",
  "discover-keywords": "refused",
  "list-backlinks": "allowed",
  "add-backlink": "refused",
  "update-backlink": "refused",
  "list-content": "allowed",
  "add-content": "refused",
  "update-content": "refused",
  "link-social-post": "refused",
  // Site checks (they fetch the site)
  "check-robots": "refused",
  "check-sitemap": "refused",
  "check-meta": "refused",
  "page-diff": "refused",
  "page-for-keyword": "refused",
  "check-canonical": "refused",
  "validate-schema": "refused",
  "internal-link-audit": "refused",
  "crawler-sim": "refused",
  "check-soft404": "refused",
  "check-thin-content": "refused",
  "check-byline": "refused",
  "run-pagespeed": "refused",
  // Google, IndexNow and Bing
  "gsc-connect-url": "refused",
  "gsc-verification-token": "refused",
  "gsc-verify-site": "refused",
  "gsc-check-access": "refused",
  "gsc-properties": "refused",
  "gsc-set-property": "refused",
  "gsc-pull": "refused",
  "gsc-query": "refused",
  "gsc-submit-sitemap": "refused",
  "gsc-inspect-url": "refused",
  "indexnow-key": "refused",
  "request-indexing": "refused",
  "bing-add-site": "refused",
  "bing-verify-site": "refused",
  "bing-submit": "refused",
  "bing-report": "refused",
  "record-bing-ai-report": "refused",
  // Site link
  "list-site-projects": "allowed",
  "link-site": "refused",
  "get-site-link": "allowed",
  "check-change-scope": "refused",
  // Needs you
  "needs-you": "allowed",
  "needs-you-add": "refused",
  "needs-you-resolve": "refused",
  "setup-checklist": "allowed",
  // Audits, AI search, Analytics, optimizations, playbook
  "run-audit-snapshot": "refused",
  "record-finding": "refused",
  "resolve-finding": "refused",
  "audit-summary": "allowed",
  "record-gbp-snapshot": "refused",
  "gbp-check": "refused",
  "geo-audit": "refused",
  "probe-ai-visibility": "refused",
  "record-ai-mentions": "refused",
  "list-ai-mentions": "allowed",
  "connect-ga4": "refused",
  "list-ga4-summary": "allowed",
  "run-ga4-realtime": "refused",
  "detect-signals": "refused",
  "list-optimizations": "allowed",
  "approve-optimization": "refused",
  "reject-optimization": "refused",
  "get-playbook": "allowed",
  "propose-playbook-change": "refused",
  "decide-playbook-change": "refused",
  // Outreach ledger & Growth Scout (0.56.0)
  "list-outreach-targets": "allowed",
  "add-outreach-target": "refused",
  "update-outreach-target": "refused",
  "verify-outreach-live": "refused",
  "list-scout-ideas": "allowed",
  "record-scout-ideas": "refused",
  "update-scout-idea": "refused",
  "set-competitors": "refused",
  // Semantic SEO Topical Map (0.57.0)
  "get-topical-map": "allowed",
  "set-topical-map": "refused",
  "audit-topical-map": "refused",
};

const idParam = (params: Params, key: string): string => (typeof params[key] === "string" ? String(params[key]).trim() : "");

/**
 * Where a row id param leads to its sprint, for tools that name no sprintId (update-keyword, resolve-finding, ...). A playbook change
 * with no sprint is company-wide and is not held.
 */
const ROW_SPRINT: ReadonlyArray<[string, (env: Env, companyId: string, id: string) => Promise<string | null>]> = [
  ["taskId", async (env, c, id) => (await db.getTask(env.ctx.db, c, id))?.sprintId ?? null],
  ["keywordId", async (env, c, id) => (await db.getKeyword(env.ctx.db, c, id))?.sprintId ?? null],
  ["backlinkId", async (env, c, id) => (await db.getBacklink(env.ctx.db, c, id))?.sprintId ?? null],
  ["contentId", async (env, c, id) => (await db.getContent(env.ctx.db, c, id))?.sprintId ?? null],
  ["optimizationId", async (env, c, id) => (await db.getOptimization(env.ctx.db, c, id))?.sprintId ?? null],
  ["changeId", async (env, c, id) => (await db.getPlaybookChange(env.ctx.db, c, id))?.sprintId ?? null],
  [
    "findingId",
    async (env, c, id) => {
      const rows = await env.ctx.db.query(`SELECT sprint_id FROM ${db.t("audits")} WHERE id = $1 AND company_id = $2 LIMIT 1`, [id, c]);
      return rows[0]?.sprint_id ? String(rows[0].sprint_id) : null;
    },
  ],
];

/** The sprint a tool call names: `sprintId`, else the sprint of the first row id it carries. Null when it names none (or the id is unknown). */
async function namedSprint(env: Env, companyId: string, params: Params): Promise<db.Sprint | null> {
  const sprintId = idParam(params, "sprintId");
  if (sprintId) return db.getSprint(env.ctx.db, companyId, sprintId);
  for (const [key, sprintOf] of ROW_SPRINT) {
    const id = idParam(params, key);
    if (!id) continue;
    const owner = await sprintOf(env, companyId, id);
    return owner ? db.getSprint(env.ctx.db, companyId, owner) : null;
  }
  return null;
}

/**
 * The refusal for an agent's call of `tool` on a paused or archived sprint, or null when it may run. A tool missing from
 * HELD_TOOLS counts as refused. Lookups that fail let the call through to its own checks (dispatch refuses unknown ids).
 */
export async function heldSprintRefusal(env: Env, companyId: string, tool: string, params: Params): Promise<string | null> {
  if (HELD_TOOLS[tool] === "allowed") return null;
  const sprint = await namedSprint(env, companyId, params).catch(() => null);
  if (!sprint || !isFrozenSprint(sprint)) return null;
  if (sprint.status === "archived") return "This sprint is archived. Nothing runs until it is resumed.";
  return `This sprint is paused${sprint.pausedReason ? ` (${sprint.pausedReason})` : ""}. Nothing runs until it is resumed.`;
}

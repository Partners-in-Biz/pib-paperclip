/**
 * What an agent may still call on a paused or archived sprint (PAR-15785, plan F6). A paused sprint goes fully still: an agent's
 * tool call that names it (by `sprintId`, or by a `taskId` of one of its tasks) is refused unless the tool only reads, or changes
 * the sprint's status. Every tool in SEO_TOOL_DECLARATIONS is classified here; tests/held-tools.spec.ts fails on a tool that is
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
  "geo-audit": "refused",
  "record-ai-mentions": "refused",
  "list-ai-mentions": "allowed",
  "connect-ga4": "refused",
  "list-ga4-summary": "allowed",
  "detect-signals": "refused",
  "list-optimizations": "allowed",
  "approve-optimization": "refused",
  "reject-optimization": "refused",
  "get-playbook": "allowed",
  "propose-playbook-change": "refused",
  "decide-playbook-change": "refused",
};

/** The sprint a tool call names: `sprintId`, else the sprint of `taskId`. Null when it names none (or the id is unknown). */
async function namedSprint(env: Env, companyId: string, params: Params): Promise<db.Sprint | null> {
  const sprintId = typeof params.sprintId === "string" ? params.sprintId.trim() : "";
  if (sprintId) return db.getSprint(env.ctx.db, companyId, sprintId);
  const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
  if (!taskId) return null;
  const task = await db.getTask(env.ctx.db, companyId, taskId);
  return task ? db.getSprint(env.ctx.db, companyId, task.sprintId) : null;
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

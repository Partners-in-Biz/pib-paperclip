/**
 * Social's side of the kit growth ports that are not storage: the approval
 * issue and scope resolution. The service takes them from `GrowthEnv`, else
 * builds these from the plugin context.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createWorkIssue, type ApprovalIssuePort, type ScopeResolver } from "@partnersinbiz/pib-plugin-kit";
import { formatClientParam, scopeFromParams, type ResolvedScope } from "../clients.js";
import { createIssueSafely } from "../issues.js";

const OPEN_ISSUE = new Set(["backlog", "todo", "in_progress", "in_review", "blocked"]);

type CreateApproval = Parameters<typeof createIssueSafely>[1];

export type SocialApprovalIssuePort = ApprovalIssuePort<CreateApproval>;
export type SocialScopeResolver = ScopeResolver<Record<string, unknown>, ResolvedScope>;

export function socialApprovalIssues(ctx: PluginContext): SocialApprovalIssuePort {
  return {
    // A named approver the host refuses (a person who left) falls back to the usual person, never to nobody.
    createApproval: async (input) => {
      const { fallbackAssigneeUserId, ...issue } = input as CreateApproval & { fallbackAssigneeUserId?: string };
      if (!fallbackAssigneeUserId || fallbackAssigneeUserId === issue.assigneeUserId) return createIssueSafely(ctx, issue);
      try {
        return await createWorkIssue(ctx, issue);
      } catch (error) {
        ctx.logger.info("Named approver refused; the approval goes to the usual person", { title: issue.title, error: error instanceof Error ? error.message : String(error) });
        // The usual person is not his: he stays out of the responsible seat too.
        const { responsibleUserId: _responsible, systemOpened: _system, ...plain } = issue as typeof issue & { responsibleUserId?: string; systemOpened?: boolean };
        return createIssueSafely(ctx, { ...plain, assigneeUserId: fallbackAssigneeUserId });
      }
    },
    async isOpen(companyId, issueId) {
      try {
        const issue = await ctx.issues.get(issueId, companyId);
        return Boolean(issue && OPEN_ISSUE.has(String(issue.status)));
      } catch {
        return false;
      }
    },
    async setStatus(companyId, issueId, status) {
      await ctx.issues.update(issueId, { status }, companyId);
    },
    async comment(companyId, issueId, body) {
      await ctx.issues.createComment(issueId, body, companyId);
    },
  };
}

export function socialScopes(ctx: PluginContext): SocialScopeResolver {
  return {
    fromParams: (companyId, params) => scopeFromParams(ctx, companyId, params),
    toParam: formatClientParam,
  };
}

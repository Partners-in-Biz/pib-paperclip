/**
 * Who reviews a company's posts. The roles copy is only re-sent hourly, so a Reviewer it shows as paused or failing may have
 * recovered since: the agent's live status is checked before it is dropped (PAR-23020).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { readCompanyRoles, roleAgentUsable } from "@partnersinbiz/pib-plugin-kit";

export interface ReviewerLookup {
  /** The Reviewer to route to, or null. */
  agentId: string | null;
  /** Why a Reviewer that is (or may be) set cannot be used. Null when there is a usable one, or none is set by design. */
  problem: string | null;
}

export async function lookupReviewer(ctx: PluginContext, companyId: string): Promise<ReviewerLookup> {
  const { roles, error } = await readCompanyRoles(ctx, companyId);
  if (error) return { agentId: null, problem: `the company's roles could not be read (${error})` };
  if (!roles?.reviewOutward || !roles.reviewerAgentId) return { agentId: null, problem: null };
  const agentId = roles.reviewerAgentId;
  if (roleAgentUsable(roles.reviewerStatus)) return { agentId, problem: null };
  let status = String(roles.reviewerStatus);
  try {
    const agent = await ctx.agents.get(agentId, companyId);
    status = agent ? String(agent.status) : "removed";
    if (agent && roleAgentUsable(status)) return { agentId, problem: null };
  } catch (failure) {
    ctx.logger.warn("Social could not read the Reviewer's live status", { companyId, agentId, error: failure instanceof Error ? failure.message : String(failure) });
  }
  return { agentId: null, problem: `the Reviewer agent ${agentId} cannot take work (status: ${status})` };
}

/**
 * Safety net for unassigned `todo` issues created by agents.
 *
 * When an agent opens an actionable `todo` issue (not `backlog`) with neither
 * `assigneeAgentId` nor `assigneeUserId`, nobody is woken up to do the work.
 * This listener routes it immediately to:
 *   1. The issue's project lead (`project.leadAgentId`), if active; else
 *   2. The company's Operator (`getRoles().operatorAgentId`), if active; else
 *   3. The company's active CEO agent (`role === "ceo"`).
 *
 * Human-created issues and non-`todo` statuses (`backlog`, etc.) are untouched.
 */

import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { isModuleEnabled, wakeIssue } from "@partnersinbiz/pib-plugin-kit";
import { PLUGIN_KEY } from "./constants.js";
import { getRoles } from "./db.js";
import type { Env } from "./env.js";

type AgentSummary = {
  id: string;
  name?: string | null;
  role?: string | null;
  status?: string | null;
};

function isActiveAgent(agent: AgentSummary | null | undefined): agent is AgentSummary {
  if (!agent?.id) return false;
  return agent.status !== "terminated" && agent.status !== "paused";
}

export async function routeUnassignedAgentTodo(
  env: Env,
  event: PluginEvent,
): Promise<{ assigned: boolean; agentId?: string; reason?: string }> {
  if (event.actorType !== "agent") return { assigned: false };
  const companyId = event.companyId;
  const issueId = event.entityId;
  if (!companyId || !issueId) return { assigned: false };

  if (!(await isModuleEnabled(env.ctx, companyId, PLUGIN_KEY).catch(() => true))) {
    return { assigned: false };
  }

  const issue = await env.ctx.issues.get(issueId, companyId).catch(() => null);
  if (!issue) return { assigned: false };
  if (issue.status !== "todo") return { assigned: false };
  if (issue.assigneeAgentId || issue.assigneeUserId) return { assigned: false };

  const agents = (await env.ctx.agents.list({ companyId }).catch(() => [])) as AgentSummary[];
  const byId = new Map(agents.map((a) => [a.id, a]));

  let target: AgentSummary | null = null;
  let reason = "";

  if (issue.projectId && typeof env.ctx.projects?.get === "function") {
    const project = await env.ctx.projects.get(issue.projectId, companyId).catch(() => null);
    const leadId = (project as { leadAgentId?: string | null } | null)?.leadAgentId ?? null;
    if (leadId) {
      const lead = byId.get(leadId) ?? ((await env.ctx.agents.get(leadId, companyId).catch(() => null)) as AgentSummary | null);
      if (isActiveAgent(lead)) {
        target = lead;
        reason = "project lead";
      }
    }
  }

  if (!target) {
    const roles = await getRoles(env.ctx, companyId).catch(() => null);
    const operatorId = roles?.operatorAgentId ?? null;
    if (operatorId) {
      const op = byId.get(operatorId) ?? ((await env.ctx.agents.get(operatorId, companyId).catch(() => null)) as AgentSummary | null);
      if (isActiveAgent(op)) {
        target = op;
        reason = "Operator";
      }
    }
  }

  if (!target) {
    const ceo = agents.find((a) => a.role === "ceo" && isActiveAgent(a));
    if (ceo) {
      target = ceo;
      reason = "CEO";
    }
  }

  if (!target) return { assigned: false };

  await env.ctx.issues.update(issue.id, { assigneeAgentId: target.id }, companyId);
  const label = target.name?.trim() || target.id;
  await env.ctx.issues
    .createComment(
      issue.id,
      `Auto-assigned to **${label}** (${reason}) because this \`todo\` issue was created without an assignee. Reassign if another owner should take it.`,
      companyId,
    )
    .catch(() => undefined);
  const payload =
    event.payload && typeof event.payload === "object"
      ? (event.payload as Record<string, unknown>)
      : null;
  const actorRunId =
    typeof payload?.runId === "string" && payload.runId.trim()
      ? payload.runId.trim()
      : undefined;
  const actorAgentId =
    typeof event.actorId === "string" && event.actorId.trim()
      ? event.actorId.trim()
      : typeof payload?.agentId === "string" && payload.agentId.trim()
        ? payload.agentId.trim()
        : undefined;
  const wakeActor = actorRunId
    ? { actorRunId, ...(actorAgentId ? { actorAgentId } : {}) }
    : actorAgentId
      ? { actorAgentId }
      : undefined;
  await wakeIssue(env.ctx, issue.id, companyId, "Unassigned todo auto-routed", wakeActor).catch(() => undefined);

  return { assigned: true, agentId: target.id, reason };
}

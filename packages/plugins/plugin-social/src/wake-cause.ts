import type { WakeActor } from "@partnersinbiz/pib-plugin-kit";

/** Who acts: a member (a person), an agent run, or neither (a job, or an external party such as a client). */
export interface WakeCauseSource {
  isAgent?: boolean;
  userId?: string | null;
  agentId?: string | null;
  runId?: string | null;
}

/**
 * The actor a wake names (PAR-17088). A person's click names the person. An agent's tool call names the agent AND its run
 * (never an agent without its run). A job, or an external party such as a client's reply, has no actor: undefined.
 */
export function wakeCauseOf(source: WakeCauseSource): WakeActor | undefined {
  if (source.isAgent) return source.agentId && source.runId ? { actorAgentId: source.agentId, actorRunId: source.runId } : undefined;
  return source.userId ? { actorUserId: source.userId } : undefined;
}

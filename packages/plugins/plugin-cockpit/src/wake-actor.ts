/**
 * Who caused a wake (PAR-17088). The host runs a wake that names no actor as the agent service, so a wake a person's
 * click or an agent run's tool call caused must name that cause. Jobs and timers name nobody.
 */
import type { WakeActor } from "@partnersinbiz/pib-plugin-kit";

/** A person's id as the cause of a wake, or none (a job, a timer, an agent). */
export function personWakeActor(userId: string | null | undefined): WakeActor | undefined {
  const id = typeof userId === "string" ? userId.trim() : "";
  return id ? { actorUserId: id } : undefined;
}

/** A plugin event's cause: a person's event names the person; an agent's or the system's names no one (events carry no run id). */
export function eventWakeActor(event: { actorType?: string; actorId?: string }): WakeActor | undefined {
  return event.actorType === "user" ? personWakeActor(event.actorId) : undefined;
}

/** An agent run's tool call is the cause of the wake: that run and its agent. */
export function runWakeActor(run: { runId: string; agentId: string }): WakeActor {
  return { actorRunId: run.runId, actorAgentId: run.agentId };
}

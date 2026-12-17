import { PLANNING_CANVAS_FLOW_ERROR_CODES as CODES } from "@paperclipai/shared";
import { ApiError } from "@/api/client";

export type FlowRunProblem = { kind: "changed" | "off" | "rate_limited" | "agent" | "error"; message: string };

/** Turn a run refusal into the message the dialog shows. `changed` makes the dialog reload and ask again. */
export function flowRunProblem(err: unknown): FlowRunProblem {
  if (err instanceof ApiError) {
    if (err.code === CODES.changed) return { kind: "changed", message: "The flow changed since you opened this. Review the steps below, then run again." };
    if (err.code === CODES.disabled) return { kind: "off", message: "Flows are switched off." };
    if (err.code === CODES.rateLimited) return { kind: "rate_limited", message: "Too many flow runs this hour. Wait a little, then run again." };
    if (err.code === CODES.agentRequired || err.code === CODES.unknownAgent) return { kind: "agent", message: "Pick an agent to run this flow." };
    if (err.code === CODES.notFlow || err.code === CODES.invalid) return { kind: "error", message: "This flow can no longer be run. Check that it still has steps." };
    return { kind: "error", message: err.message };
  }
  return { kind: "error", message: err instanceof Error ? err.message : "Could not run the flow." };
}

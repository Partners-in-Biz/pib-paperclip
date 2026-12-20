import { PLANNING_CANVAS_FLOW_ERROR_CODES as CODES } from "@paperclipai/shared";
import { ApiError } from "@/api/client";

export type FlowRunProblem = { kind: "changed" | "off" | "rate_limited" | "agent" | "error"; message: string };

/** The flow routes answer `{ error: <message>, details: { code } }`; `err.code` is the message, so read `details.code` first. */
function flowErrorCode(err: ApiError): string | null {
  const details = err.body && typeof err.body === "object" ? (err.body as { details?: unknown }).details : undefined;
  const code = details && typeof details === "object" ? (details as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : err.code;
}

/** Turn a run refusal into the message the dialog shows. `changed` makes the dialog reload and ask again. */
export function flowRunProblem(err: unknown): FlowRunProblem {
  if (err instanceof ApiError) {
    const code = flowErrorCode(err);
    if (code === CODES.changed) return { kind: "changed", message: "The flow changed since you opened this. Review the steps below, then run again." };
    if (code === CODES.disabled) return { kind: "off", message: "Flows are switched off." };
    if (code === CODES.rateLimited) return { kind: "rate_limited", message: "Too many flow runs this hour. Wait a little, then run again." };
    if (code === CODES.agentRequired || code === CODES.unknownAgent) return { kind: "agent", message: "Pick an agent to run this flow." };
    if (code === CODES.notFlow || code === CODES.invalid) return { kind: "error", message: "This flow can no longer be run. Check that it still has steps." };
    return { kind: "error", message: err.message };
  }
  return { kind: "error", message: err instanceof Error ? err.message : "Could not run the flow." };
}

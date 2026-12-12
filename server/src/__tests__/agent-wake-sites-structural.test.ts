import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findAgentWakeGaps, scanAgentWakeGaps, type AgentWakeGap } from "./helpers/agent-wake-sites.js";

/**
 * PAR-17662 structural spec (change 4, in the style of PAR-17366): a wake
 * whose requester can be an agent carries that agent's proven run
 * (`causingRunId: provenActorRunId(...)`) or an explicit causing actor. A site
 * that names an agent requester without either fails this test: wire it, or
 * list it here with the census reason it cannot name a run.
 */

const SERVER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const LISTED: Record<string, string> = {
  // The requester is never an agent; the scanner cannot see the type.
  "services/chat-channels/inbound/wakeups.ts > createInboundWakeups > processInboundWakeup > assignment_wakeup":
    "requester is \"user\" | \"system\", checked by wakeup-authorization.ts before the wake",
  "services/chat-channels/inbound/wakeups.ts > createInboundWakeups > assignment_wakeup":
    "requester is \"user\" | \"system\", checked by wakeup-authorization.ts before the wake",
  "services/chat-channels/failed-run-retry.ts > createChatFailedRunRetry > claimFailedChatRunRetry > actor_ref":
    "FailedChatRetrySource.requestedByActorType is \"user\" | \"system\"",
  "services/planning-canvas-blueprints.ts > planningCanvasBlueprintsService > apply > assignment_wakeup":
    "caller is always the signed-in person (`type: \"user\" as const`)",
  "services/routines.ts > routineService > dispatchRoutineRun > assignment_wakeup":
    "\"system\" or no requester; routine runs stay `person` (plan rev 4, PAR-17662 ruling)",
  // An agent requester with no Paperclip run to name (census PAR-17662, change 3).
  "modules/external-agents/dot.ts > createBroker > requestWork > agent_literal":
    "external Dot agent asks to wake itself over MCP; no Paperclip run caused it, so runId null is on purpose",
  "modules/external-agents/muse.ts > createMuseBroker > requestWork > agent_literal":
    "external Muse agent asks to wake itself over MCP; no Paperclip run caused it, so runId null is on purpose",
  // Census follow-ups: an agent requester whose run is not proven at this site yet.
  "services/chat-channels/interactions/continuations.ts > createChatInteractionContinuations > processPendingInteractionWakeups > actor_ref":
    "stored chat interaction payload; its sourceRunId is not proven (follow-up)",
  "services/heartbeat/scheduling.ts > createHeartbeatScheduling > performIssueMonitorRecovery > actor_ref":
    "monitor \"check now\" passes the request header run, not a proven run (follow-up)",
  "services/heartbeat/scheduling.ts > createHeartbeatScheduling > dispatchClaimedIssueMonitor > actor_ref":
    "monitor \"check now\" passes the request header run, not a proven run (follow-up)",
};

const key = (gap: AgentWakeGap) => `${gap.file} > ${gap.functionName} > ${gap.kind}`;

describe("agent-caused wake sites carry the causing run (PAR-17662)", () => {
  it("every agent wake site in server/src names the run or is listed with a reason", () => {
    const gaps = scanAgentWakeGaps(SERVER_SRC);
    const unlisted = gaps.filter((gap) => !LISTED[key(gap)]).map((gap) => `${gap.file}:${gap.line} ${key(gap)}`);
    expect(unlisted).toEqual([]);
    const stale = Object.keys(LISTED).filter((listed) => !gaps.some((gap) => key(gap) === listed));
    expect(stale).toEqual([]);
  });

  it("fails on a seeded unwired assignment wake and passes once it is wired", () => {
    const unwired = `
      export async function seeded(req, actor, heartbeat, issue) {
        await queueIssueAssignmentWakeup({ heartbeat, issue, reason: "issue_assigned", mutation: "create",
          contextSource: "seed", requestedByActorType: actor.actorType, requestedByActorId: actor.actorId });
      }`;
    expect(findAgentWakeGaps("routes/seed.ts", unwired)).toEqual([
      { file: "routes/seed.ts", line: 3, functionName: "seeded", kind: "assignment_wakeup" },
    ]);
    const wired = unwired.replace("requestedByActorId: actor.actorId", "requestedByActorId: actor.actorId, causingRunId: provenActorRunId(req.actor)");
    expect(findAgentWakeGaps("routes/seed.ts", wired)).toEqual([]);
  });

  it("flags an agent cause without a run and a spread input, but not a person or system requester", () => {
    const source = `
      function a() { return wake(id, { causingActor: { type: "agent", agentId: id, runId: null } }); }
      function b(x) { return wake(id, { causingActor: wakeCausingActorFromActorRef({ actorType: x.type, actorId: x.id }, "unattributed") }); }
      function c(input) { return queueIssueAssignmentWakeup({ ...input }); }
      function d(u) { return queueIssueAssignmentWakeup({ requestedByActorType: u ? "user" : "system", requestedByActorId: "x" }); }
      function e(x) { return wake(id, { causingActor: wakeCausingActorFromActorRef({ actorType: "user", actorId: x }, "unattributed") }); }
      function f(x) { return wake(id, { causingActor: { type: "agent", agentId: id, runId: x.runId } }); }`;
    expect(findAgentWakeGaps("services/seed.ts", source).map((gap) => `${gap.functionName}:${gap.kind}`)).toEqual([
      "a:agent_literal",
      "b:actor_ref",
      "c:assignment_wakeup",
    ]);
  });
});

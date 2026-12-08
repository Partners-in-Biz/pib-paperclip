import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findAgentTaskWriteCalls, scanAgentTaskWriteCalls, type AgentTaskWriteCall } from "./helpers/agent-task-writers.js";

/**
 * PAR-17491 structural spec (plan PAR-16697 rev 4, "Target design" 2; review
 * of PR #1645): every `issueService` task write in `server/src/{routes,
 * services,modules}` that names an agent actor (`createdByAgentId`,
 * `actorAgentId`, `agentId`) passes `agentWrite`, so the touched task gets a
 * run link or an unproven write row. A call without it fails this test unless
 * its function is listed here, with the number of such calls and the reason
 * the call records nothing.
 */

const SERVER_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const RUNS_OWN_TASK = "core writes for the run it executes, on the run's own task; the run is linked to it at classing (F21) or checkout (F3)";
const FUNNELLED = "the interaction answer in the same transaction already records the agent write on this task (resolveTaskInteraction)";

/** `file > function > method`: the number of calls without `agentWrite`, and why. */
const NO_AGENT_WRITE: Record<string, { calls: number; reason: string }> = {
  // Core finalizers and runner protocol writes on the run's own task.
  "services/heartbeat/run-completion.ts > createHeartbeatRunCompletion > completeRun > addComment": { calls: 1, reason: RUNS_OWN_TASK },
  "services/heartbeat/run-lifecycle.ts > createHeartbeatLifecycle > addContinuationExhaustedCommentOnce > addComment": {
    calls: 1, reason: RUNS_OWN_TASK,
  },
  "services/native-runtime/native-run-finalizer.ts > materializeNativeReviewResponse > addComment": { calls: 1, reason: RUNS_OWN_TASK },
  "services/native-runtime/native-run-finalizer.ts > recoverCommittedNativeChatResponseInScope > addComment": { calls: 3, reason: RUNS_OWN_TASK },
  "services/native-runtime/status-decision-committer.ts > commitNativeStatusDecision > addComment": { calls: 2, reason: RUNS_OWN_TASK },
  "services/native-runtime/chat-attachment-reuse.ts > prepareReusedChatAttachment > addComment": { calls: 1, reason: RUNS_OWN_TASK },
  "services/native-runtime/native-runner-file-handoff.ts > prepareNativeRunnerFileHandoff > addComment": { calls: 1, reason: RUNS_OWN_TASK },
  // Interaction answers: the funnel records the write on the same task.
  "services/issue-thread-interactions.ts > issueThreadInteractionService > acceptRequestConfirmation > update": { calls: 3, reason: FUNNELLED },
  "services/issue-thread-interactions.ts > issueThreadInteractionService > rejectRequestConfirmation > update": { calls: 1, reason: FUNNELLED },
  // No agent reaches these with an agent actor of its own.
  "services/issue-thread-interactions.ts > completeOnboardingTaskMovedToChat > update": {
    calls: 1, reason: "system close of the onboarding task after its interview moved to chat; the agent id is attribution only",
  },
  "routes/issues.ts > issueRoutes > addComment": {
    calls: 1, reason: "server-seeded onboarding greeting in the assignee's name, written while a person creates the task",
  },
  "services/case-handoffs.ts > caseHandoffService > apply > update": {
    calls: 1, reason: "delivery worker applies an accepted handoff; handoff/acceptTerminal recorded the agent write on this task",
  },
  "services/execution-workspaces.ts > executionWorkspaceService > reconcileExecutionWorkspaceBranch > update": {
    calls: 1, reason: "board-only route (assertBoard) or the system workspace runtime (agentId null)",
  },
  "services/execution-workspaces.ts > executionWorkspaceService > reconcileExecutionWorkspaceBranch > addComment": {
    calls: 1, reason: "board-only route (assertBoard) or the system workspace runtime (agentId null)",
  },
  "services/issue-tree-control.ts > issueTreeControlService > cancelIssueStatusesForHold > update": {
    calls: 1, reason: "board-only tree hold route (assertBoard); the hold's creator is attribution only",
  },
  "services/summary-slots.ts > summarySlotService > generate > create": {
    calls: 1, reason: "board-only generate route (assertCanGenerateSummary refuses an agent)",
  },
};

function keyOf(call: AgentTaskWriteCall) {
  return `${call.file} > ${call.functionName} > ${call.method}`;
}

function violations(calls: AgentTaskWriteCall[], listed: Record<string, { calls: number; reason: string }> = NO_AGENT_WRITE) {
  const unwired = new Map<string, AgentTaskWriteCall[]>();
  for (const call of calls.filter((entry) => !entry.hasAgentWrite)) {
    unwired.set(keyOf(call), [...(unwired.get(keyOf(call)) ?? []), call]);
  }
  const out: string[] = [];
  for (const [key, found] of unwired) {
    const allowed = listed[key]?.calls ?? 0;
    if (found.length > allowed) {
      out.push(`${found.map((call) => `${call.file}:${call.line}`).join(", ")} ${found[0]!.functionName} ${found[0]!.method}: `
        + `${found.length} agent write(s) without agentWrite, ${allowed} listed`);
    }
  }
  return out;
}

describe("agent task writes pass agentWrite (PAR-17491, PAR-16697 stage 1b structural spec)", () => {
  it("every agent-actor create, createChild, addComment and update in routes, services and modules passes agentWrite or is listed", () => {
    const calls = scanAgentTaskWriteCalls(SERVER_SRC);
    expect(calls.filter((call) => call.hasAgentWrite).length).toBeGreaterThan(30);
    expect(violations(calls)).toEqual([]);
    // A listed function whose unwired calls are fewer than listed is stale: lower or remove the entry.
    const unwired = new Map<string, number>();
    for (const call of calls.filter((entry) => !entry.hasAgentWrite)) unwired.set(keyOf(call), (unwired.get(keyOf(call)) ?? 0) + 1);
    expect(Object.entries(NO_AGENT_WRITE).filter(([key, entry]) => unwired.get(key) !== entry.calls).map(([key]) => key)).toEqual([]);
  });

  it("finds the caller shapes the sweep found: inline service, bound name, typed dependency, actor in a variable", () => {
    const seeded = `
      import { issueService } from "./issues.js";
      type Deps = { issuesSvc: ReturnType<typeof issueService> };
      export function routes(db: any, deps: Deps, actor: any) {
        const svc = issueService(db);
        async function inline(tx: any) {
          await issueService(tx as any).create("c", { title: "t", createdByAgentId: actor.agentId });
        }
        async function bound() {
          await svc.addComment("i", "b", { agentId: actor.agentId ?? undefined, runId: actor.runId });
        }
        async function typed() {
          await deps.issuesSvc.update("i", { status: "done", actorAgentId: actor.agentId });
        }
        async function variable() {
          const input = { title: "t", actorAgentId: actor.agentId };
          await svc.createChild("p", { ...input });
        }
        async function wired() {
          await svc.addComment("i", "b", { agentId: actor.agentId, agentWrite: null });
        }
        async function personOnly() {
          await svc.create("c", { title: "t", createdByAgentId: null, createdByUserId: "u" });
        }
      }
    `;
    expect(violations(findAgentTaskWriteCalls("services/seeded.ts", seeded))).toEqual([
      "services/seeded.ts:7 routes > inline create: 1 agent write(s) without agentWrite, 0 listed",
      "services/seeded.ts:10 routes > bound addComment: 1 agent write(s) without agentWrite, 0 listed",
      "services/seeded.ts:13 routes > typed update: 1 agent write(s) without agentWrite, 0 listed",
      "services/seeded.ts:17 routes > variable createChild: 1 agent write(s) without agentWrite, 0 listed",
    ]);
  });

  it("a listed function with one more unwired call than listed fails it", () => {
    const seeded = `
      import { issueService } from "./issues.js";
      export async function commitNativeStatusDecision(tx: any, input: any) {
        await issueService(tx).addComment(input.issueId, "a", { agentId: input.agentId, runId: input.runId });
        await issueService(tx).addComment(input.issueId, "b", { agentId: input.agentId, runId: input.runId });
        await issueService(tx).addComment(input.issueId, "c", { agentId: input.agentId, runId: input.runId });
      }
    `;
    expect(violations(findAgentTaskWriteCalls("services/native-runtime/status-decision-committer.ts", seeded))).toEqual([
      "services/native-runtime/status-decision-committer.ts:4, services/native-runtime/status-decision-committer.ts:5, "
        + "services/native-runtime/status-decision-committer.ts:6 commitNativeStatusDecision addComment: 3 agent write(s) without agentWrite, 2 listed",
    ]);
  });

  it("an unrelated service's method of the same name is not an issueService write", () => {
    const seeded = `
      import { approvalService } from "./approvals.js";
      export async function approve(db: any, actor: any) {
        const svc = approvalService(db);
        await svc.addComment("a", "b", { agentId: actor.agentId });
      }
    `;
    expect(findAgentTaskWriteCalls("routes/approvals.ts", seeded)).toEqual([]);
  });
});

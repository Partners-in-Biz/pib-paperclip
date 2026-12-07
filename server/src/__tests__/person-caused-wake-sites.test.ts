// PAR-17088 (plan PAR-16697 rev 11b59a5d, "Target design" 1, "Sites where a
// person can be the cause"; census PAR-16710 table 1a): each core site a person
// can cause passes the user or the acting run, so the run it starts is never
// `agent_service`. Without a person the site falls back to a refused origin.
import { describe, expect, it, vi } from "vitest";
import {
  isAgentServiceWakeOrigin,
  type ClassedWakeCausingActor,
} from "../services/heartbeat/causing-actor.js";
import { deliverAgentUnblockNotification } from "../services/routable-blocked.js";
import { mergedConfirmationWakeCause } from "../services/issue-thread-interactions.js";
import { chatCompletionWakeCause } from "../services/chat-completion-delivery.js";

/** A cause whose run cannot be agent service: a user (rule 2), an agent run (rule 5), or a refused origin. */
function expectNeverAgentService(cause: ClassedWakeCausingActor) {
  if (cause.type === "system") expect(isAgentServiceWakeOrigin(cause.origin)).toBe(false);
  if (cause.type === "agent") expect(cause.runId).toBeTruthy();
}

describe("person-caused wake sites (PAR-17088)", () => {
  describe("census 1a #21: unblock owner wake from PATCH /issues/:id (routable-blocked.ts)", () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const issue = {
      id: "issue-1", companyId: "company-1", status: "blocked" as const,
      blockedTransitionAt: now, blockedOwnerNotifiedAt: null,
      unblockDescriptor: { owner: { agentId: "agent-owner" }, action: "merge the PR" },
    } as unknown as Parameters<typeof deliverAgentUnblockNotification>[0]["issue"];

    it("a member who moves the issue to blocked is the cause of the owner's wake", async () => {
      const wakeup = vi.fn(async (_agentId: string, _options: { causingActor: ClassedWakeCausingActor }) => ({ id: "run-1" }));
      await deliverAgentUnblockNotification({
        issue, wakeup, markNotified: async () => undefined, now: () => now,
        causingActor: { type: "user", userId: "member-1" },
      });
      const cause = wakeup.mock.calls[0]![1].causingActor;
      expect(cause).toEqual({ type: "user", userId: "member-1" });
      expectNeverAgentService(cause);
    });

    it("an agent run that blocks the issue is the cause; no actor is refused, not service", async () => {
      const wakeup = vi.fn(async (_agentId: string, _options: { causingActor: ClassedWakeCausingActor }) => ({ id: "run-1" }));
      await deliverAgentUnblockNotification({
        issue, wakeup, markNotified: async () => undefined, now: () => now,
        causingActor: { type: "agent", agentId: "agent-2", runId: "run-2" },
      });
      await deliverAgentUnblockNotification({ issue, wakeup, markNotified: async () => undefined, now: () => now });
      expect(wakeup.mock.calls.map((call) => call[1].causingActor)).toEqual([
        { type: "agent", agentId: "agent-2", runId: "run-2" },
        { type: "system", origin: "unblock_request" },
      ]);
      for (const call of wakeup.mock.calls) expectNeverAgentService(call[1].causingActor);
    });
  });

  describe("census 1a #26: continuation wake after a merged-PR confirmation (issue-thread-interactions.ts)", () => {
    it("a person who resolved the confirmation is the cause", () => {
      const cause = mergedConfirmationWakeCause({ resolvedByUserId: "member-1", createdByAgentId: "agent-1", sourceRunId: "run-1" });
      expect(cause).toEqual({ type: "user", userId: "member-1" });
      expectNeverAgentService(cause);
    });

    it("otherwise the run that asked for it, so the continuation keeps that run's class", () => {
      const cause = mergedConfirmationWakeCause({ resolvedByUserId: null, createdByAgentId: "agent-1", sourceRunId: "run-1" });
      expect(cause).toEqual({ type: "agent", agentId: "agent-1", runId: "run-1" });
      expectNeverAgentService(cause);
    });

    it("with neither, refused (`interaction_resolved`), never agent service", () => {
      for (const interaction of [{}, { createdByAgentId: "agent-1", sourceRunId: null }, { createdByAgentId: null, sourceRunId: "run-1" }]) {
        const cause = mergedConfirmationWakeCause(interaction);
        expect(cause).toEqual({ type: "system", origin: "interaction_resolved" });
        expectNeverAgentService(cause);
      }
    });
  });

  describe("census 1a #27: chat completion back to the conversation agent (chat-completion-delivery.ts)", () => {
    it("the conversation's person is the cause", () => {
      const cause = chatCompletionWakeCause({ conversationUserId: "member-1" });
      expect(cause).toEqual({ type: "user", userId: "member-1" });
      expectNeverAgentService(cause);
    });

    it("an agent-to-agent conversation or a missing source is refused", () => {
      for (const source of [{ conversationUserId: null }, null, undefined]) {
        const cause = chatCompletionWakeCause(source);
        expect(cause).toEqual({ type: "system", origin: "chat_completion" });
        expectNeverAgentService(cause);
      }
    });
  });
});

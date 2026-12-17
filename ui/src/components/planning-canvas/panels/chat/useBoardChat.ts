import { useCallback, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PLANNING_CANVAS_CHAT_ERROR_CODES, type IssueAssigneeAdapterOverrides, type PlanningCanvasChatMessageResult } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { planningCanvasesApi } from "@/api/planningCanvases";
import { useSessionUserId } from "@/components/planning-canvas/panels/sharing/useSessionUserId";

const THREAD_ORIGIN_KIND = "planning_canvas";
const POLL_MS = 4000;

/** Keys only, never node text: the server checks them against the board. */
export type ChatContext = { itemKeys: string[]; frameKey?: string };

export type ChatNotice = { kind: "off" | "rate_limited" | "no_access" | "read_only" | "revoked" | "error"; message: string };

/**
 * A3 (PAR-15441): why the agent cannot take the message, and the next step. Nothing was sent, so the draft stays.
 * Exported for the panel test and the UI evidence harness.
 */
export const CHAT_AGENT_ACCESS_NOTICES = {
  [PLANNING_CANVAS_CHAT_ERROR_CODES.agentNoAccess]: {
    kind: "no_access",
    message:
      "This agent cannot open this board, so nothing was sent. On a personal board, agent access must be switched on " +
      "for this workspace; or share the board under Share, or pick another agent.",
  },
  [PLANNING_CANVAS_CHAT_ERROR_CODES.agentReadOnly]: {
    kind: "read_only",
    message:
      "This agent can only read this board, so it cannot put an answer on it. Nothing was sent. " +
      "Give it edit access under Share, or pick another agent.",
  },
  [PLANNING_CANVAS_CHAT_ERROR_CODES.agentAccessRevoked]: {
    kind: "revoked",
    message:
      "You removed this agent's access to the board, so nothing was sent. " +
      "To chat again, open Share and choose Allow again next to the agent.",
  },
} as const satisfies Record<string, ChatNotice>;

function noticeFor(err: unknown): ChatNotice {
  if (err instanceof ApiError) {
    if (err.code === PLANNING_CANVAS_CHAT_ERROR_CODES.disabled) return { kind: "off", message: "Board chat is switched off." };
    const access = err.code ? (CHAT_AGENT_ACCESS_NOTICES as Record<string, ChatNotice>)[err.code] : undefined;
    if (access) return access;
    if (err.code === PLANNING_CANVAS_CHAT_ERROR_CODES.rateLimited) {
      return { kind: "rate_limited", message: "You have sent a lot of messages. Wait a little, then send again." };
    }
    return { kind: "error", message: err.message };
  }
  return { kind: "error", message: err instanceof Error ? err.message : "Could not send the message." };
}

/**
 * Board chat state (PAR-14277): the asker's thread with one agent on one board (found by its origin, or taken
 * from the last send), its comments, and the run state of the issue. The thread is an ordinary issue.
 */
export function useBoardChat(companyId: string | null, boardId: string | undefined, agentId: string | null, open: boolean) {
  const client = useQueryClient();
  const userId = useSessionUserId();
  const [sentThread, setSentThread] = useState<{ agentId: string; issueId: string } | null>(null);
  const [notice, setNotice] = useState<ChatNotice | null>(null);
  const [off, setOff] = useState(false);
  // One id per draft: a double click, or a retry after a failure, sends the same id and the server writes it once.
  const requestId = useRef<string | null>(null);
  const inFlight = useRef(false);

  const enabled = Boolean(open && companyId && boardId && agentId && userId);
  const threads = useQuery({
    queryKey: ["planning-canvas-chat", companyId, boardId, agentId, "thread"],
    queryFn: () =>
      issuesApi.list(companyId!, { originKind: THREAD_ORIGIN_KIND, originId: `${boardId}:chat`, assigneeAgentId: agentId!, limit: 20 }),
    enabled,
  });
  const foundIssue = useMemo(
    () => threads.data?.find((i) => i.createdByUserId === userId && !["cancelled"].includes(i.status)) ?? null,
    [threads.data, userId],
  );
  const threadId = sentThread && sentThread.agentId === agentId ? sentThread.issueId : (foundIssue?.id ?? null);
  const thread = foundIssue && foundIssue.id === threadId ? foundIssue : null;

  const comments = useQuery({
    queryKey: ["planning-canvas-chat", companyId, boardId, agentId, "comments", threadId],
    queryFn: () => issuesApi.listComments(threadId!, { order: "asc", limit: 100 }),
    enabled: open && Boolean(threadId),
    refetchInterval: POLL_MS,
  });
  const runs = useQuery({
    queryKey: ["planning-canvas-chat", companyId, boardId, agentId, "runs", threadId],
    queryFn: () => heartbeatsApi.liveRunsForIssue(threadId!),
    enabled: open && Boolean(threadId),
    refetchInterval: POLL_MS,
  });
  const liveRun = runs.data?.find((r) => r.status === "running" || r.status === "queued") ?? null;

  const mutation = useMutation({
    mutationFn: ({
      body,
      context,
      assigneeAdapterOverrides,
      sidekickId,
    }: {
      body: string;
      context?: ChatContext;
      assigneeAdapterOverrides?: IssueAssigneeAdapterOverrides | null;
      sidekickId?: string | null;
    }) =>
      planningCanvasesApi.sendChat(companyId!, boardId!, {
        agentId: agentId!,
        body,
        ...(context ? { context } : {}),
        ...(sidekickId ? { sidekickId } : {}),
        ...(assigneeAdapterOverrides !== undefined ? { assigneeAdapterOverrides } : {}),
        clientRequestId: requestId.current!,
      }),
  });

  const send = useCallback(
    async (
      body: string,
      context?: ChatContext,
      assigneeAdapterOverrides?: IssueAssigneeAdapterOverrides | null,
      sidekickId?: string | null,
    ): Promise<boolean> => {
      const text = body.trim();
      if (!text || !companyId || !boardId || !agentId || off || inFlight.current) return false;
      inFlight.current = true;
      requestId.current ??= crypto.randomUUID();
      setNotice(null);
      try {
        const result: PlanningCanvasChatMessageResult = await mutation.mutateAsync({
          body: text,
          context,
          assigneeAdapterOverrides,
          sidekickId,
        });
        requestId.current = null;
        setSentThread({ agentId, issueId: result.threadIssueId });
        void client.invalidateQueries({ queryKey: ["planning-canvas-chat", companyId, boardId, agentId] });
        return true;
      } catch (err) {
        const n = noticeFor(err);
        if (n.kind === "off") setOff(true);
        setNotice(n);
        return false;
      } finally {
        inFlight.current = false;
      }
    },
    [companyId, boardId, agentId, off, mutation, client],
  );

  const stop = useCallback(async () => {
    if (!liveRun) return;
    await heartbeatsApi.cancel(liveRun.id);
    void client.invalidateQueries({ queryKey: ["planning-canvas-chat", companyId, boardId, agentId, "runs"] });
  }, [liveRun, client, companyId, boardId, agentId]);

  return {
    userId,
    threadId,
    thread,
    comments: comments.data ?? [],
    loading: enabled && (threads.isLoading || (Boolean(threadId) && comments.isLoading)),
    loadError: threads.error ?? comments.error,
    liveRun,
    sending: mutation.isPending,
    notice,
    off,
    send,
    stop,
  };
}

import { useQuery, type QueryClient } from "@tanstack/react-query";
import type { PlanningCanvasAccessLevel } from "@paperclipai/shared";
import { isEngageOff, planningCanvasEngageApi } from "@/api/planning-canvas-engage";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";

type Board = CanvasController["activeBoard"];

export const engageKeys = {
  reactions: (boardId: string) => ["planning-canvas-engage", boardId, "reactions"] as const,
  results: (boardId: string, sessionId: string) => ["planning-canvas-engage", boardId, "results", sessionId] as const,
};

/** Comment access and up may answer and react; view reads. Mirrors `canEditBoard`. */
export function canCommentBoard(board: Board): boolean {
  if (!board) return false;
  if (canEditBoard(board)) return true;
  const level: PlanningCanvasAccessLevel | undefined = board.access;
  if (level) return level === "comment";
  const member = board.scope && board.scope !== "personal" ? (board.memberAccess ?? "view") : "edit";
  return member === "comment";
}

/**
 * The board's reactions. The route also answers "switched off" (403), which is how the UI learns the switch:
 * `off` hides the tools and turns poll and timer nodes into placeholders. Refetched on `engage.changed`, never polled.
 */
export function useEngageBoard(companyId: string | null | undefined, boardId: string | null | undefined) {
  const q = useQuery({
    queryKey: engageKeys.reactions(boardId ?? ""),
    queryFn: () => planningCanvasEngageApi.reactions(companyId!, boardId!),
    enabled: Boolean(companyId && boardId),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  return { reactions: q.data?.reactions ?? [], off: isEngageOff(q.error), ready: q.isSuccess };
}

/** One session's results (pass `undefined` until the switch probe is `ready`, so a switched-off board makes no results call). Refetched once per `engage.changed` for the session, never polled. */
export function useEngageResults(companyId: string | null | undefined, boardId: string | null | undefined, sessionId: string | undefined) {
  return useQuery({
    queryKey: engageKeys.results(boardId ?? "", sessionId ?? ""),
    queryFn: () => planningCanvasEngageApi.results(companyId!, boardId!, sessionId!),
    enabled: Boolean(companyId && boardId && sessionId),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}

/** The socket's `engage.changed` carries only a session id or an item key: refetch exactly that. */
export function applyEngageChanged(queryClient: QueryClient, boardId: string, change: { sessionId?: string; itemKey?: string }) {
  if (change.sessionId) void queryClient.invalidateQueries({ queryKey: engageKeys.results(boardId, change.sessionId) });
  else void queryClient.invalidateQueries({ queryKey: engageKeys.reactions(boardId) });
}

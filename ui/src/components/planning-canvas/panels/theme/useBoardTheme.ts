import { useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PlanningCanvasTheme } from "@paperclipai/shared";
import { planningCanvasesApi, type PlanningCanvasBoardWithItems } from "@/api/planningCanvases";
import { queryKeys } from "@/lib/queryKeys";
import { validCanvasTheme, withBoardTheme } from "@/lib/planning-canvas-theme";

/**
 * The open board's own theme and the effective palette, from the board read the op store already
 * holds (same key, no extra request). Both pass the shared validator first: a bad stored value is
 * ignored, never rendered (Q-10).
 */
export function useBoardTheme(companyId: string | null | undefined, boardId: string | null | undefined) {
  const queryClient = useQueryClient();
  const key = queryKeys.planningCanvases.detail(companyId ?? "", boardId ?? "");
  const { data } = useQuery({
    queryKey: key,
    queryFn: () => planningCanvasesApi.get(companyId!, boardId!),
    enabled: !!companyId && !!boardId,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    select: (board) => ({ theme: board.theme, palette: board.palette }),
  });
  const apply = useCallback(
    (theme: unknown, palette: unknown) =>
      queryClient.setQueryData<PlanningCanvasBoardWithItems>(key, (board) => withBoardTheme(board, theme, palette)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queryClient, companyId, boardId],
  );
  return {
    theme: validCanvasTheme(data?.theme) as PlanningCanvasTheme | null,
    palette: validCanvasTheme(data?.palette) as PlanningCanvasTheme | null,
    apply,
  };
}

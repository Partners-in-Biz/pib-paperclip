import { useQuery } from "@tanstack/react-query";
import { Users } from "lucide-react";
import type { PlanningCanvasSharedWithUs } from "@paperclipai/shared";
import { planningCanvasesApi } from "@/api/planningCanvases";
import { MOBILE_TAP_H } from "@/components/planning-canvas/canvas-constants";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { queryKeys } from "@/lib/queryKeys";

/** The "Shared with us" group of the Canvases switcher: boards linked partner companies shared with this company. */
export function SharedWithUsMenu({ companyId, activeId, onOpen }: { companyId: string; activeId?: string; onOpen: (board: PlanningCanvasSharedWithUs) => void }) {
  const { data = [], isLoading, error } = useQuery({
    queryKey: queryKeys.planningCanvases.sharedWithUs(companyId),
    queryFn: () => planningCanvasesApi.sharedWithUs(companyId),
  });
  return <SharedWithUsList boards={data} loading={isLoading} failed={Boolean(error)} activeId={activeId} onOpen={onOpen} />;
}

/** The popover itself, without data loading. */
export function SharedWithUsList({
  boards,
  loading,
  failed,
  activeId,
  onOpen,
}: {
  boards: PlanningCanvasSharedWithUs[];
  loading: boolean;
  failed: boolean;
  activeId?: string;
  onOpen: (board: PlanningCanvasSharedWithUs) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" size="xs" variant="outline" className={MOBILE_TAP_H} aria-label="Shared with us" title={`Shared with us (${boards.length})`}>
          <Users className="size-3.5" />
          <span className="max-xl:sr-only">Shared with us ({boards.length})</span>
          {boards.length > 0 ? <span className="text-[10px] font-medium xl:hidden">{boards.length}</span> : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-72 flex-col gap-1 p-2" data-testid="planning-canvas-shared-with-us">
        <div className="px-1 py-0.5 text-xs font-semibold text-muted-foreground">Shared with us</div>
        {loading ? <p className="px-1 text-xs text-muted-foreground">Loading…</p> : null}
        {failed ? <p role="alert" className="px-1 text-xs text-destructive">Could not load shared boards.</p> : null}
        {!loading && !failed && boards.length === 0 ? <p className="px-1 text-xs text-muted-foreground">No partner has shared a board with you.</p> : null}
        {boards.map((board) => (
          <button
            key={board.id}
            type="button"
            aria-current={board.id === activeId}
            onClick={() => onOpen(board)}
            className="flex flex-col rounded-md px-2 py-1.5 text-left hover:bg-accent"
          >
            <span className="truncate text-xs font-medium text-foreground">{board.title}</span>
            <span className="truncate text-xs text-muted-foreground">
              {board.companyName} · {board.access}
            </span>
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

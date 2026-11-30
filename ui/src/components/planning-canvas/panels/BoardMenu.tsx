import { useMutation } from "@tanstack/react-query";
import { FolderKanban, MoreHorizontal, Trash2 } from "lucide-react";
import { planningCanvasesApi, type PlanningCanvasListItem } from "@/api/planningCanvases";
import { MOBILE_TAP_H } from "@/components/planning-canvas/canvas-constants";
import { type CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Board menu: rename, add to a project, delete. Replaces the always-visible title box so the bar
 * keeps its room; the picker already shows the title. A project board is shared with that project's
 * people (same rule as Share): a personal board keeps its edit access when it joins one.
 */
export function BoardMenu({ c }: { c: CanvasController }) {
  const { selectedCompanyId, activeBoard, boards, projects, boardTitle, setBoardTitle, setDirty, deleteBoardMutation, queryClient, pushToast } = c;
  const board = activeBoard as PlanningCanvasListItem | null;
  const projectId = board?.scope === "project" ? (board.projectId ?? "") : "";
  const projectName = projects.find((p) => p.id === projectId)?.name ?? null;

  const setProject = useMutation({
    mutationFn: (next: string) =>
      planningCanvasesApi.setSharing(
        selectedCompanyId!,
        board!.id,
        next
          ? { scope: "project", projectId: next, memberAccess: board!.scope === "personal" ? "edit" : (board!.memberAccess ?? "edit") }
          : { scope: "personal" },
      ),
    onSuccess: async (_res, next) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.planningCanvases.list(selectedCompanyId!) });
      pushToast({ title: next ? "Board added to the project" : "Board is private again", tone: "success" });
    },
    onError: (e) => pushToast({ title: e instanceof Error ? e.message : "The change was refused.", tone: "error" }),
  });

  if (!board || !selectedCompanyId) return null;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" size="xs" variant="outline" className={MOBILE_TAP_H} aria-label="Board menu" title="Rename, project, delete">
          {projectName ? <FolderKanban className="size-3.5 text-blue-500" /> : <MoreHorizontal className="size-3.5" />}
          {projectName ? <span className="max-w-28 truncate">{projectName}</span> : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-64 flex-col gap-3 rounded-xl p-3">
        <label className="grid gap-1 text-xs text-muted-foreground">
          Name
          <input
            type="text"
            aria-label="Board title"
            value={boardTitle}
            onChange={(e) => {
              setBoardTitle(e.target.value);
              setDirty(true);
            }}
            className="h-8 rounded-md border border-border bg-background px-2 text-sm font-medium text-foreground outline-none focus:border-ring"
          />
        </label>
        <label className="grid gap-1 text-xs text-muted-foreground">
          Project
          <select
            aria-label="Board project"
            value={projectId}
            disabled={setProject.isPending}
            onChange={(e) => setProject.mutate(e.target.value)}
            className="h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground outline-none focus:border-ring"
          >
            <option value="">No project (only me)</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {boards.length > 1 ? (
          <Button type="button" size="xs" variant="ghost" className="justify-start text-destructive" onClick={() => deleteBoardMutation.mutate(board.id)}>
            <Trash2 className="size-3.5" />
            Delete board
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

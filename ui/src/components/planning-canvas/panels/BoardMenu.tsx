import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { FolderKanban, MoreHorizontal, Palette, Save, Trash2 } from "lucide-react";
import { planningCanvasesApi, type PlanningCanvasListItem } from "@/api/planningCanvases";
import { OptionSelect } from "@/components/OptionSelect";
import { MOBILE_TAP_H } from "@/components/planning-canvas/canvas-constants";
import { type CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { BoardThemeDialog } from "@/components/planning-canvas/panels/theme/BoardThemeDialog";
import { SaveTemplateDialog } from "@/components/planning-canvas/panels/templates/SaveTemplateDialog";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Board menu: rename, add to a project, delete. Replaces the always-visible title box so the bar
 * keeps its room; the picker already shows the title. A project board is shared with that project's
 * people (same rule as Share): a personal board keeps its edit access when it joins one.
 */
export function BoardMenu({ c }: { c: CanvasController }) {
  const { selectedCompanyId, activeBoard, boards, projects, boardTitle, setBoardTitle, setDirty, deleteBoardMutation, queryClient, pushToast, primarySelectedNode } = c;
  const [templateFor, setTemplateFor] = useState<"board" | "frame" | null>(null);
  const [themeOpen, setThemeOpen] = useState(false);
  const frame = primarySelectedNode?.kind === "frame" ? primarySelectedNode : null;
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
    <>
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" size="xs" variant="outline" className={MOBILE_TAP_H} aria-label="Board menu" title={projectName ? `${projectName} — Rename, project, delete` : "Rename, project, delete"}>
          {projectName ? <FolderKanban className="size-3.5 text-blue-500" /> : <MoreHorizontal className="size-3.5" />}
          {projectName ? <span className="max-w-20 truncate lg:max-w-24">{projectName}</span> : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-64 flex-col gap-3 rounded-xl p-3">
        <label className="grid min-w-0 gap-1 text-xs text-muted-foreground">
          Name
          <input
            type="text"
            aria-label="Board title"
            value={boardTitle}
            onChange={(e) => {
              setBoardTitle(e.target.value);
              setDirty(true);
            }}
            className="h-8 w-full min-w-0 rounded-md border border-border bg-background px-2 text-sm font-medium text-foreground outline-none focus:border-ring"
          />
        </label>
        <div className="grid min-w-0 gap-1 text-xs text-muted-foreground">
          <span>Project</span>
          <OptionSelect
            ariaLabel="Board project"
            items={projects.map((p) => ({ value: p.id, label: p.name }))}
            value={projectId}
            disabled={setProject.isPending}
            onChange={(next) => {
              if (next !== projectId) setProject.mutate(next);
            }}
            emptyLabel="No project (only me)"
            placeholder="No project (only me)"
            searchPlaceholder="Search projects…"
            className="min-w-0"
            triggerClassName="h-8 px-2 text-sm font-normal"
          />
        </div>
        <Button type="button" size="xs" variant="ghost" className="justify-start" onClick={() => setTemplateFor("board")}>
          <Save className="size-3.5" />
          Save board as template
        </Button>
        <Button type="button" size="xs" variant="ghost" className="justify-start" onClick={() => setThemeOpen(true)}>
          <Palette className="size-3.5" />
          Board theme…
        </Button>
        {frame ? (
          <Button type="button" size="xs" variant="ghost" className="justify-start" onClick={() => setTemplateFor("frame")}>
            <Save className="size-3.5" />
            Save selected frame as template
          </Button>
        ) : null}
        {boards.length > 1 ? (
          <Button type="button" size="xs" variant="ghost" className="justify-start text-destructive" onClick={() => deleteBoardMutation.mutate(board.id)}>
            <Trash2 className="size-3.5" />
            Delete board
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
    {themeOpen ? (
      <BoardThemeDialog
        open
        onOpenChange={setThemeOpen}
        companyId={selectedCompanyId}
        boardId={board.id}
        onToast={(title, tone) => pushToast({ title, tone })}
      />
    ) : null}
    <SaveTemplateDialog
      open={templateFor !== null}
      onOpenChange={(open) => !open && setTemplateFor(null)}
      companyId={selectedCompanyId}
      boardId={board.id}
      boardTitle={board.title}
      boardScope={board.scope ?? "personal"}
      frame={templateFor === "frame" && frame ? { key: frame.id, title: frame.title ?? "" } : null}
      onSaved={(name) => pushToast({ title: `Template "${name}" saved`, tone: "success" })}
    />
    </>
  );
}

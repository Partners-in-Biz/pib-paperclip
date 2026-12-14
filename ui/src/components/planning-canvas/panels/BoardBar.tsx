import { MOBILE_TAP_H, MOBILE_TAP_SIZE } from "@/components/planning-canvas/canvas-constants";
import { cardTitle } from "@/components/planning-canvas/nodes/typed-meta";
import { Check, CloudOff, FileDown, Grid2x2, LayoutTemplate, Loader2, Menu, NotebookPen, Plus, Presentation, Redo2, Search, TriangleAlert, Undo2 } from "lucide-react";
import { PresenceAvatars } from "@/components/planning-canvas/realtime/PresenceAvatars";
import { BoardVoiceSessionControls } from "@/components/planning-canvas/voice/BoardVoiceSessionControls";
import { type CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { useOptionalSidebar } from "@/context/SidebarContext";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { BoardSelect } from "@/components/planning-canvas/panels/sharing/BoardSections";
import { BoardMenu } from "@/components/planning-canvas/panels/BoardMenu";
import { SharedWithUsMenu } from "@/components/planning-canvas/partner/SharedWithUsMenu";
import { ShareControls } from "@/components/planning-canvas/panels/sharing/ShareControls";
import { CANVAS_BOARD_TEMPLATES } from "@/lib/planning-canvas-helpers";

/** Save state (plan F): Saved, Saving…, Offline, retrying, or Not saved after a refusal. */
function SaveStatus({ state, titlePending }: { state: CanvasController["opStore"]["saveState"]; titlePending: boolean }) {
  const shown = state === "saved" && titlePending ? "saving" : state;
  const label =
    shown === "saving"
      ? "Saving…"
      : shown === "offline"
        ? "Offline, retrying"
        : shown === "failed"
          ? "Not saved"
          : "Saved";
  return (
    <span
      role="status"
      aria-live="polite"
      data-testid="planning-canvas-save-state"
      data-state={shown}
      title={label}
      className="ml-0.5 inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
    >
      {shown === "saving" ? (
        <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
      ) : shown === "offline" ? (
        <CloudOff className="size-3 text-amber-500" />
      ) : shown === "failed" ? (
        <TriangleAlert className="size-3 text-destructive" />
      ) : (
        <Check className="size-3 text-emerald-500" />
      )}
      <span className="max-lg:sr-only">{label}</span>
    </span>
  );
}

export function BoardBar({ c }: { c: CanvasController }) {
  const sidebar = useOptionalSidebar();
  const {
    pushToast,
    boards,
    personalNotes,
    setActiveBoardId,
    setPartnerBoard,
    selectedCompanyId,
    activeBoard,
    nodes,
    setViewport,
    dirty,
    snapEnabled,
    setSnapEnabled,
    notesDrawerOpen,
    setNotesDrawerOpen,
    templatesOpen,
    setTemplatesOpen,
    setBlueprintsOpen,
    setPresentOpen,
    boardSearch,
    setBoardSearch,
    createBoardMutation,
    saveTitleMutation,
    opStore,
    exportBoardAsNoteMutation,
    focusNodeOnBoard,
    commitCanvasChange,
    handleUndo,
    handleRedo,
  } = c;
  const activeNoteCount = personalNotes.filter((n) => !n.archived).length;
  return (
    <div className="z-20 flex flex-nowrap items-center justify-between gap-1.5 border-b border-border bg-background/95 px-2.5 py-1 backdrop-blur-xs max-md:overflow-x-auto max-md:px-2 max-md:backdrop-blur-none max-md:[scrollbar-width:none] max-md:[&::-webkit-scrollbar]:hidden">
      <div className="flex min-w-0 shrink-0 flex-nowrap items-center gap-1">
        {sidebar?.isMobile ? (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className={MOBILE_TAP_SIZE}
            onClick={sidebar.toggleSidebar}
            aria-label="Open sidebar"
          >
            <Menu className="size-4" />
          </Button>
        ) : null}

        <BoardSelect boards={boards} activeId={activeBoard?.id ?? ""} onSelect={setActiveBoardId} />

        <BoardMenu c={c} />

        {selectedCompanyId ? <SharedWithUsMenu companyId={selectedCompanyId} onOpen={setPartnerBoard} /> : null}

        <Button
          type="button"
          size="xs"
          className={MOBILE_TAP_H}
          variant="outline"
          title="New board"
          onClick={() =>
            createBoardMutation.mutate({
              title: `Board ${boards.length + 1}`,
              data: { nodes: [], connectors: [], viewport: { x: 40, y: 40, zoom: 1 } },
            })
          }
        >
          <Plus className="size-3" />
          <span className="max-lg:sr-only">New board</span>
        </Button>

        <Button
          type="button"
          size="xs"
          variant="outline"
          className={MOBILE_TAP_H}
          title="Blueprints"
          onClick={() => setBlueprintsOpen(true)}
        >
          <LayoutTemplate className="size-3" />
          <span className="max-xl:sr-only">Blueprints</span>
        </Button>

        <ShareControls c={c} />
      </div>

      <div className="flex shrink-0 flex-nowrap items-center gap-1">
        {/* Quick Search & Jump on Board */}
        <div className="relative hidden md:block">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            data-canvas-find
            value={boardSearch}
            onChange={(e) => setBoardSearch(e.target.value)}
            placeholder="Find on board…"
            className="h-7 w-24 rounded-md border border-border bg-background pl-7 pr-2 text-xs text-foreground outline-none transition-all focus:w-44 focus:border-ring xl:w-36"
          />
          {boardSearch.trim() ? (
            <div className="absolute right-0 top-8 z-40 max-h-56 w-64 overflow-y-auto rounded-xl border border-border bg-popover p-1 shadow-lg">
              {nodes
                .filter((n) => {
                  const q = boardSearch.trim().toLowerCase();
                  return `${n.title} ${n.content}`.toLowerCase().includes(q);
                })
                .slice(0, 8)
                .map((hit) => (
                  <button
                    key={hit.id}
                    type="button"
                    onClick={() => focusNodeOnBoard(hit)}
                    className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent"
                  >
                    <span className="truncate font-medium text-foreground">
                      {cardTitle(hit.title) || hit.content || "(Untitled)"}
                    </span>
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] capitalize text-muted-foreground">
                      {hit.kind}
                    </span>
                  </button>
                ))}
            </div>
          ) : null}
        </div>

        <Button
          type="button"
          size="xs"
          className={MOBILE_TAP_H}
          variant="outline"
          disabled={nodes.length === 0 || exportBoardAsNoteMutation.isPending}
          onClick={() => exportBoardAsNoteMutation.mutate()}
          title="Export this entire canvas board into a structured Personal Note"
        >
          <FileDown className="size-3.5 text-emerald-500" />
          <span className="max-xl:sr-only">
            {exportBoardAsNoteMutation.isPending ? "Exporting…" : "Save as Note"}
          </span>
        </Button>

        <Popover open={templatesOpen} onOpenChange={setTemplatesOpen}>
          <PopoverTrigger asChild>
            <Button type="button" size="xs" variant="outline" className={MOBILE_TAP_H} title="Templates">
              <LayoutTemplate className="size-3.5 text-violet-500" />
              <span className="max-xl:sr-only">Templates</span>
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-64 rounded-xl p-1.5">
            <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Insert Miro-style template
            </div>
            {CANVAS_BOARD_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                onClick={() => {
                  const built = tpl.build();
                  commitCanvasChange(built.nodes, built.connectors);
                  setViewport(built.viewport);
                  setTemplatesOpen(false);
                  pushToast({ title: `Applied “${tpl.label}” template`, tone: "success" });
                }}
                className="flex w-full flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-accent"
              >
                <span className="text-xs font-medium text-foreground">{tpl.label}</span>
                <span className="text-[11px] text-muted-foreground">{tpl.description}</span>
              </button>
            ))}
          </PopoverContent>
        </Popover>

        <Button
          type="button"
          size="xs"
          className={MOBILE_TAP_H}
          variant="outline"
          title="Present frames as slides"
          disabled={!activeBoard}
          onClick={() => setPresentOpen(true)}
        >
          <Presentation className="size-3.5" />
          <span className="max-lg:sr-only">Present</span>
        </Button>

        <Button
          type="button"
          size="xs"
          className={MOBILE_TAP_H}
          variant={notesDrawerOpen ? "secondary" : "outline"}
          title={`My Notes (${activeNoteCount})`}
          onClick={() => setNotesDrawerOpen((v) => !v)}
        >
          <NotebookPen className="size-3.5 text-blue-500" />
          <span className="max-lg:sr-only">My Notes ({activeNoteCount})</span>
          {activeNoteCount > 0 ? <span className="text-[10px] font-medium lg:hidden">{activeNoteCount}</span> : null}
        </Button>

        <div className="mx-0.5 h-4 w-px bg-border" />

        <Button
          type="button"
          size="icon-sm"
          className={MOBILE_TAP_SIZE}
          variant="ghost"
          disabled={!opStore.canUndo}
          title="Undo (⌘Z)"
          aria-label="Undo"
          onClick={handleUndo}
        >
          <Undo2 className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          className={MOBILE_TAP_SIZE}
          variant="ghost"
          disabled={!opStore.canRedo}
          title="Redo (⇧⌘Z)"
          aria-label="Redo"
          onClick={handleRedo}
        >
          <Redo2 className="size-3.5" />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          className={MOBILE_TAP_SIZE}
          variant={snapEnabled ? "secondary" : "ghost"}
          title={snapEnabled ? "Snap to grid: ON" : "Snap to grid: OFF"}
          aria-label="Toggle snap to grid"
          onClick={() => setSnapEnabled((s) => !s)}
        >
          <Grid2x2 className="size-3.5" />
        </Button>

        <SaveStatus state={opStore.saveState} titlePending={dirty || saveTitleMutation.isPending} />
        <div className="mx-0.5 h-4 w-px bg-border" />
        <BoardVoiceSessionControls c={c} />
        <PresenceAvatars c={c} />
      </div>
    </div>
  );
}

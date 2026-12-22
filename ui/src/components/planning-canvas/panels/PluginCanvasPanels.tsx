import { useEffect, useState } from "react";
import { Library, PanelRightClose, PanelRightOpen, X } from "lucide-react";
import { PluginSlotMount, usePluginSlots } from "@/plugins/slots";
import { useCompany } from "@/context/CompanyContext";
import type { PluginCanvasTheme } from "@paperclipai/plugin-sdk/ui";
import { planningCanvasThemeApi } from "@/api/planning-canvas-theme";
import { useBoardTheme } from "@/components/planning-canvas/panels/theme/useBoardTheme";
import { useCanvasPluginProps } from "@/components/planning-canvas/nodes/useCanvasPluginProps";
import type { CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** True when the host may hand a plugin `setBoardTheme`. */
export function canSetBoardTheme(accessLevel: "view" | "comment" | "edit", capabilities: readonly string[] | undefined) {
  return accessLevel === "edit" && (capabilities ?? []).includes("canvas.theme.write");
}

function setBoardThemeFor(
  companyId: string | null | undefined,
  boardId: string,
  pluginKey: string,
  apply: (theme: unknown, palette: unknown) => unknown,
) {
  return async (theme: PluginCanvasTheme) => {
    if (!companyId || !boardId) throw new Error("No board is open");
    const written = await planningCanvasThemeApi.putBoardTheme(companyId, boardId, theme, `plugin:${pluginKey}`);
    apply(written.theme, written.palette);
  };
}

const COLLAPSE_STORAGE_KEY = "paperclip.canvas.pluginPanelsCollapsed";

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean) {
  try {
    localStorage.setItem(COLLAPSE_STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

/**
 * Plugin `canvasPanel` slots, mounted in the board's side area. Nothing renders without one.
 * From md up it is a collapsible side column; below md it is a bottom sheet opened by a "Library"
 * button, so a phone can reach the same panels (e.g. Studio's Place on board).
 */
export function PluginCanvasPanels({ c }: { c: CanvasController }) {
  const { slots } = usePluginSlots({ slotTypes: ["canvasPanel"], companyId: c.selectedCompanyId });
  const board = useCanvasPluginProps(c);
  const { apply } = useBoardTheme(c.selectedCompanyId, board.boardId);
  // Plugin links (`useHostNavigation`) need the prefix: without it they open "Organization not found".
  const companyPrefix = useCompany().selectedCompany?.issuePrefix ?? null;
  const [sheetOpen, setSheetOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed);

  useEffect(() => {
    writeCollapsed(collapsed);
  }, [collapsed]);

  if (slots.length === 0 || !board.boardId) return null;
  const panelLabel = slots.length === 1 && slots[0]?.displayName ? slots[0].displayName : "Library";

  return (
    <>
      {sheetOpen ? null : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label="Open plugin panels"
          data-testid="canvas-plugin-panels-open"
          className="pointer-events-auto absolute right-3 bottom-28 z-30 bg-background shadow-md md:hidden"
          onClick={() => setSheetOpen(true)}
        >
          <Library className="size-3.5" />
          Library
        </Button>
      )}
      {collapsed ? (
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-label={`Expand ${panelLabel}`}
          title={`Show ${panelLabel}`}
          data-testid="canvas-plugin-panels-expand"
          className="pointer-events-auto absolute right-3 top-3 z-30 hidden bg-background/95 shadow-sm backdrop-blur-xs md:right-full md:mr-3 md:inline-flex"
          onClick={() => setCollapsed(false)}
        >
          <PanelRightOpen className="size-3.5" />
          {panelLabel}
        </Button>
      ) : null}
      <aside
        aria-label="Plugin panels"
        data-testid="canvas-plugin-panels"
        className={cn(
          "relative pointer-events-auto z-30 flex w-72 shrink-0 flex-col overflow-y-auto border-l border-border bg-background/95",
          collapsed && "md:hidden",
          sheetOpen
            ? "max-md:absolute max-md:inset-x-0 max-md:bottom-0 max-md:z-40 max-md:h-1/2 max-md:w-full max-md:border-l-0 max-md:border-t max-md:shadow-xl"
            : "max-md:hidden",
        )}
      >
        <div className="flex items-center justify-between border-b border-border px-3 py-2 md:hidden">
          <div className="text-xs font-semibold text-foreground">{panelLabel}</div>
          <Button type="button" size="icon-sm" variant="ghost" aria-label="Close plugin panels" onClick={() => setSheetOpen(false)}>
            <X className="size-3.5" />
          </Button>
        </div>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={`Collapse ${panelLabel}`}
          title={`Collapse ${panelLabel}`}
          data-testid="canvas-plugin-panels-collapse"
          className="absolute right-2 top-2 z-10 hidden size-7 text-muted-foreground hover:text-foreground md:inline-flex"
          onClick={() => setCollapsed(true)}
        >
          <PanelRightClose className="size-4" />
        </Button>
        {slots.map((slot) => (
          <PluginSlotMount
            key={`${slot.pluginKey}:${slot.id}`}
            slot={slot}
            context={{ companyId: c.selectedCompanyId, companyPrefix, projectId: board.boardProjectId, entityId: board.boardId }}
            componentProps={{
              ...board,
              // Edit level AND a plugin that declares `canvas.theme.write`; undefined otherwise (Q-11).
              // The host closes over this board; the plugin names none. The server checks both again.
              ...(canSetBoardTheme(board.accessLevel, slot.pluginCapabilities)
                ? { setBoardTheme: setBoardThemeFor(c.selectedCompanyId, board.boardId, slot.pluginKey, apply) }
                : {}),
            }}
          />
        ))}
      </aside>
    </>
  );
}

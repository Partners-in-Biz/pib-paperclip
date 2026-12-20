import { planningCanvasThemeApi } from "@/api/planning-canvas-theme";
import { PaletteEditor } from "@/components/planning-canvas/panels/theme/PaletteEditor";
import { useBoardTheme } from "@/components/planning-canvas/panels/theme/useBoardTheme";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface BoardThemeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  boardId: string;
  onToast: (title: string, tone: "success" | "error") => void;
}

/** Board settings: the board's own palette. "Reset to default theme" clears it, so a plugin-applied theme can go without the plugin. */
export function BoardThemeDialog({ open, onOpenChange, companyId, boardId, onToast }: BoardThemeDialogProps) {
  const { theme, apply } = useBoardTheme(companyId, boardId);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-dvh overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Board theme</DialogTitle>
          <DialogDescription>Colours for the seven note, frame and shape tokens, and a heading and body font. Empty uses the company palette.</DialogDescription>
        </DialogHeader>
        {/* Keyed on the stored theme so a remote change (plugin, another tab) refreshes the fields. */}
        <PaletteEditor
          key={JSON.stringify(theme)}
          label="Board"
          theme={theme}
          onSave={async (next) => {
            const written = await planningCanvasThemeApi.putBoardTheme(companyId, boardId, next, "settings");
            apply(written.theme, written.palette);
            onToast("Board theme saved", "success");
          }}
          onReset={async () => {
            const written = await planningCanvasThemeApi.resetBoardTheme(companyId, boardId);
            apply(written.theme, written.palette);
            onToast("Board theme reset", "success");
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

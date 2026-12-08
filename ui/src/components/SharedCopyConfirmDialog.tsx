import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface SharedCopyBlock {
  label: string;
  /** Shown exactly as it will be stored: raw, monospace, no markdown. */
  text: string;
}

/**
 * The one confirmation before text reaches a partner (M4 U2, plan 5.7): it shows
 * the text exactly as stored, never rendered. `update` is the same question
 * asked again after the task text changed.
 */
export function SharedCopyConfirmDialog({
  open,
  onOpenChange,
  mode,
  blocks,
  pending = false,
  error = null,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "share" | "update" | "comment";
  blocks: SharedCopyBlock[];
  pending?: boolean;
  error?: string | null;
  onConfirm: () => void;
}) {
  const heading =
    mode === "comment" ? "Share this comment with partners?" : mode === "update" ? "Update the shared copy?" : "Share this task with partners?";
  const confirmLabel = mode === "update" ? "Update shared copy" : "Share with partners";
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
      <DialogContent className="flex max-h-screen min-w-0 flex-col sm:max-w-xl" data-testid="shared-copy-confirm">
        <DialogHeader>
          <DialogTitle>{heading}</DialogTitle>
          <DialogDescription>
            Partners of this project will read exactly this text. Later edits stay internal until you update the shared copy.
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto">
          {blocks.map((block) => (
            <div key={block.label} className="min-w-0 space-y-1">
              <p className="text-xs font-medium text-muted-foreground">{block.label}</p>
              <pre
                data-testid="shared-copy-raw"
                className="max-h-60 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-2 font-mono text-xs text-foreground"
              >
                {block.text === "" ? "(empty)" : block.text}
              </pre>
            </div>
          ))}
        </div>
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <DialogFooter className="flex-row justify-between gap-2 sm:justify-between">
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={pending}>Cancel</Button>
          <Button onClick={onConfirm} disabled={pending}>{pending ? "Saving…" : confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

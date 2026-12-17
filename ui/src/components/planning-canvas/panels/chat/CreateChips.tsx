import { useRef } from "react";
import { Loader2, Paperclip } from "lucide-react";
import { PLANNING_CANVAS_SIDEKICK_FORMATS, type PlanningCanvasSidekickFormat } from "@paperclipai/shared";
import { cn } from "@/lib/utils";

export const CLUSTER_INSTRUCTION =
  "Cluster the selected stickies by theme. Follow the create recipe: add one frame per theme and move each sticky into its frame. Do not change sticky text.";
export const SUMMARISE_INSTRUCTION =
  "Summarise the selected stickies in a short markdown node next to them, connected from each sticky. Do not change sticky text.";

/** The chosen chip prefixes the message (plan D 2a); the recipe tells the agent what each format means. */
export function withFormatPrefix(body: string, format: PlanningCanvasSidekickFormat | null): string {
  return format ? `Format: ${format}\n\n${body}` : body;
}

const chipClass = (on: boolean) =>
  cn(
    "shrink-0 rounded-full border px-2.5 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
    "max-md:h-11",
    on ? "border-blue-500 bg-blue-500/10 text-foreground" : "border-border bg-muted text-muted-foreground hover:text-foreground",
  );

/**
 * Create with AI (PAR-19777; plan D 2a, E 2a/12/13): format chips, upload a document, and Cluster / Summarise
 * for a sticky selection. Presentational: the panel owns sending, so a chip never sends twice and, with chat off,
 * `disabled` keeps everything inert.
 */
export function CreateChips({
  format,
  onFormat,
  disabled,
  canUpload,
  uploading,
  onUpload,
  uploadError,
  stickyCount,
  onCluster,
  onSummarise,
}: {
  format: PlanningCanvasSidekickFormat | null;
  onFormat: (f: PlanningCanvasSidekickFormat | null) => void;
  disabled: boolean;
  canUpload: boolean;
  uploading: boolean;
  onUpload: (file: File) => void;
  uploadError: string | null;
  stickyCount: number;
  onCluster: () => void;
  onSummarise: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div data-testid="canvas-create-chips" className="flex min-w-0 flex-col gap-1 border-b border-border px-3 py-2 max-md:shrink-0 max-md:flex-row max-md:items-center max-md:border-b-0 max-md:py-1">
      <div role="group" aria-label="Format" className="flex min-w-0 flex-wrap gap-1 max-md:shrink-0 max-md:flex-nowrap">
        {PLANNING_CANVAS_SIDEKICK_FORMATS.map((f) => (
          <button
            key={f}
            type="button"
            aria-pressed={format === f}
            disabled={disabled}
            className={chipClass(format === f)}
            onClick={() => onFormat(format === f ? null : f)}
          >
            {f}
          </button>
        ))}
      </div>
      <div className="flex min-w-0 flex-wrap gap-1 max-md:shrink-0 max-md:flex-nowrap">
        {canUpload ? (
          <>
            <button type="button" disabled={disabled || uploading} className={cn(chipClass(false), "inline-flex items-center gap-1")} onClick={() => input.current?.click()}>
              {uploading ? <Loader2 className="size-3 animate-spin" /> : <Paperclip className="size-3" />}
              Upload a document
            </button>
            <input
              ref={input}
              type="file"
              aria-label="Document"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) onUpload(file);
              }}
            />
          </>
        ) : null}
        {stickyCount > 0 ? (
          <>
            <button type="button" disabled={disabled || stickyCount < 2} className={chipClass(false)} onClick={onCluster}>
              Cluster
            </button>
            <button type="button" disabled={disabled} className={chipClass(false)} onClick={onSummarise}>
              Summarise
            </button>
          </>
        ) : null}
      </div>
      {uploadError ? (
        <p role="alert" data-testid="canvas-chat-upload-error" className="min-w-0 break-words text-xs text-destructive max-md:w-56 max-md:shrink-0">
          {uploadError}
        </p>
      ) : null}
    </div>
  );
}

import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { PLANNING_CANVAS_LIMITS } from "@paperclipai/shared";
import { MarkdownBody } from "@/components/MarkdownBody";
import { MOBILE_TAP_SIZE } from "@/components/planning-canvas/canvas-constants";
import { cn } from "@/lib/utils";

const MAX = PLANNING_CANVAS_LIMITS.markdownMaxLength;

/**
 * Full-page view of a markdown node (PAR-19778; plan D 12a). Editors get the source and a live preview;
 * everyone else reads the rendered page. The text is untrusted, so it only ever goes through `MarkdownBody`
 * (no raw HTML). The 50,000-character limit is always shown. Esc closes. It is portalled to `body`, so the
 * canvas transform does not move it, and it stops key and pointer events so canvas shortcuts stay quiet.
 */
export function DocView({
  title,
  markdown,
  editable,
  onChange,
  onClose,
}: {
  title: string;
  markdown: string;
  editable: boolean;
  onChange: (markdown: string) => void;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const atLimit = markdown.length >= MAX;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey, true);
    if (!editable) closeRef.current?.focus();
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose, editable]);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Document: ${title || "Markdown"}`}
      data-testid="canvas-doc-view"
      className="pointer-events-auto fixed inset-0 z-50 flex min-w-0 flex-col bg-background"
      onKeyDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
        <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">{title || "Markdown"}</h2>
        <div className="flex shrink-0 items-center gap-3">
          <span
            data-testid="canvas-doc-count"
            className={cn("text-xs tabular-nums", atLimit ? "font-medium text-destructive" : "text-muted-foreground")}
          >
            {markdown.length.toLocaleString("en-US")} / {MAX.toLocaleString("en-US")}
          </span>
          <button
            ref={closeRef}
            type="button"
            aria-label="Close document"
            title="Close (Esc)"
            onClick={onClose}
            className={cn("flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground", MOBILE_TAP_SIZE)}
          >
            <X className="size-4" />
          </button>
        </div>
      </div>
      {atLimit ? (
        <p role="alert" data-testid="canvas-doc-limit" className="border-b border-border px-4 py-1.5 text-xs text-destructive">
          This document is at the {MAX.toLocaleString("en-US")}-character limit. Shorten it to keep writing.
        </p>
      ) : null}
      {editable ? (
        <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-2 md:grid-cols-2 md:grid-rows-1">
          <textarea
            autoFocus
            aria-label="Markdown source"
            data-testid="canvas-doc-source"
            className="min-h-0 min-w-0 resize-none border-b border-border bg-transparent p-4 font-mono text-xs text-foreground outline-none md:border-r md:border-b-0"
            value={markdown}
            maxLength={MAX}
            onChange={(e) => onChange(e.target.value)}
          />
          <div data-testid="canvas-doc-preview" className="min-h-0 min-w-0 overflow-auto p-4 text-sm wrap-break-word">
            {markdown.trim() ? <MarkdownBody mediaMode="render">{markdown}</MarkdownBody> : <p className="text-xs text-muted-foreground">Nothing to preview.</p>}
          </div>
        </div>
      ) : (
        <div data-testid="canvas-doc-read" className="min-h-0 min-w-0 flex-1 overflow-auto p-4 text-sm wrap-break-word">
          <div className="mx-auto max-w-3xl">
            {markdown.trim() ? <MarkdownBody mediaMode="render">{markdown}</MarkdownBody> : <p className="text-xs text-muted-foreground">This document is empty.</p>}
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}

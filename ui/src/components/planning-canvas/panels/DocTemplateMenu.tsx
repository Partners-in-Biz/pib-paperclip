import { X } from "lucide-react";
import { PLANNING_CANVAS_DOC_TEMPLATES } from "@paperclipai/shared";

/** The four built-in doc templates (PAR-19778; plan D 12a): picking one adds a markdown node with its text. */
export function DocTemplateMenu({
  onPick,
  onClose,
}: {
  onPick: (seed: { title: string; markdown: string }) => void;
  onClose: () => void;
}) {
  return (
    <div
      role="dialog"
      aria-label="Doc templates"
      data-testid="planning-canvas-doc-templates"
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
      className="pointer-events-auto absolute left-16 top-1/2 z-30 flex w-72 -translate-y-1/2 flex-col gap-1 rounded-xl border border-border bg-popover p-2 shadow-lg max-md:inset-x-2 max-md:bottom-36 max-md:left-2 max-md:top-auto max-md:z-40 max-md:w-auto max-md:translate-y-0"
    >
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Doc templates</span>
        <button type="button" aria-label="Close" onClick={onClose} className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground max-md:size-11">
          <X className="size-3.5" />
        </button>
      </div>
      {PLANNING_CANVAS_DOC_TEMPLATES.map((t) => (
        <button
          key={t.id}
          type="button"
          onClick={() => {
            onPick({ title: t.name, markdown: t.markdown });
            onClose();
          }}
          className="flex min-w-0 flex-col rounded-lg px-2 py-1.5 text-left hover:bg-accent max-md:min-h-11"
        >
          <span className="truncate text-sm font-medium text-foreground">{t.name}</span>
          <span className="text-xs wrap-break-word text-muted-foreground">{t.description}</span>
        </button>
      ))}
    </div>
  );
}

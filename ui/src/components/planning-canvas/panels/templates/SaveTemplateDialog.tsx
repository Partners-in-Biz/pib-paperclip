import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { PLANNING_CANVAS_TEMPLATE_LIMITS, type PlanningCanvasTemplateScope } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { planningCanvasTemplatesApi } from "@/api/planning-canvas-templates";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

const L = PLANNING_CANVAS_TEMPLATE_LIMITS;
const SCOPE_OPTIONS: { value: PlanningCanvasTemplateScope; label: string }[] = [
  { value: "personal", label: "Only me" },
  { value: "company", label: "Everyone in the company" },
];
const FIELD = "rounded-md border border-border bg-background px-2 text-sm text-foreground outline-none focus:border-ring";

export function parseTemplateTags(text: string): string[] {
  const seen = new Set<string>();
  for (const raw of text.split(",")) {
    const tag = raw.trim().slice(0, L.tagMaxLength);
    if (tag) seen.add(tag);
  }
  return [...seen].slice(0, L.tagsMax);
}

/** Mirrors the server's `caller.admin`: owner or admin of the company, instance admin, or the local operator. */
export function useCanSaveCompanyTemplate(companyId: string | null, enabled: boolean) {
  const access = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled: enabled && Boolean(companyId),
  });
  const data = access.data;
  const role = data?.memberships?.find((m) => m.companyId === companyId && m.status === "active")?.membershipRole;
  return data?.source === "local_implicit" || data?.isInstanceAdmin === true || role === "owner" || role === "admin";
}

export interface SaveTemplateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  boardId: string;
  boardTitle: string;
  /** A project board never offers the company scope (the server refuses it as well). */
  boardScope: string;
  /** Set to save one frame; null saves the whole board. */
  frame: { key: string; title: string } | null;
  onSaved: (name: string) => void;
}

/** Save the board, or one frame, as a personal or company template. Server refusals show as messages. */
export function SaveTemplateDialog({ open, onOpenChange, companyId, boardId, boardTitle, boardScope, frame, onSaved }: SaveTemplateDialogProps) {
  const isAdmin = useCanSaveCompanyTemplate(companyId, open);
  const canCompany = isAdmin && boardScope !== "project";
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [scope, setScope] = useState<PlanningCanvasTemplateScope>("personal");

  const save = useMutation({
    mutationFn: () =>
      planningCanvasTemplatesApi.saveFromBoard(companyId, boardId, {
        scope: canCompany ? scope : "personal",
        name: name.trim(),
        description: description.trim(),
        tags: parseTemplateTags(tags),
        ...(frame ? { frameKey: frame.key } : {}),
      }),
    onSuccess: (template) => {
      onSaved(template.name);
      onOpenChange(false);
    },
  });

  useEffect(() => {
    if (!open) return;
    setName((frame?.title || boardTitle || "").slice(0, L.nameMaxLength));
    setDescription("");
    setTags("");
    setScope("personal");
    save.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, frame?.key]);

  return (
    <Dialog open={open} onOpenChange={(next) => !save.isPending && onOpenChange(next)}>
      <DialogContent className="max-h-dvh max-w-md overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{frame ? "Save frame as template" : "Save board as template"}</DialogTitle>
          <DialogDescription>
            {frame ? "The frame and the nodes inside it are copied." : "The board is copied."} Comments, links and files stay behind.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex min-w-0 flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && !save.isPending) save.mutate();
          }}
        >
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-foreground">
            Name
            <input type="text" aria-label="Template name" value={name} maxLength={L.nameMaxLength} onChange={(e) => setName(e.target.value)} className={`h-8 min-w-0 ${FIELD}`} />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-foreground">
            Description
            <textarea aria-label="Template description" rows={3} value={description} maxLength={L.descriptionMaxLength} onChange={(e) => setDescription(e.target.value)} className={`min-w-0 py-1 ${FIELD}`} />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-foreground">
            Tags
            <input type="text" aria-label="Template tags" value={tags} placeholder="Comma separated" onChange={(e) => setTags(e.target.value)} className={`h-8 min-w-0 ${FIELD}`} />
          </label>
          <div className="flex min-w-0 flex-col gap-1 text-xs font-medium text-foreground">
            Who can use it
            <div role="radiogroup" aria-label="Template scope" className="flex min-w-0 flex-wrap gap-2">
              {SCOPE_OPTIONS.filter((o) => o.value === "personal" || canCompany).map((o) => (
                <button
                  key={o.value}
                  type="button"
                  role="radio"
                  aria-checked={(canCompany ? scope : "personal") === o.value}
                  onClick={() => setScope(o.value)}
                  className={cn("min-w-0 rounded-md border px-2.5 py-1.5 text-left text-xs", (canCompany ? scope : "personal") === o.value ? "border-ring bg-accent/40" : "border-border hover:bg-accent/30")}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </div>
          {save.error ? (
            <p role="alert" className="break-words text-xs text-destructive">
              {save.error instanceof Error ? save.error.message : "Could not save the template."}
            </p>
          ) : null}
          <DialogFooter className="sm:justify-between">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={save.isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={save.isPending || !name.trim()}>
              {save.isPending ? "Saving…" : "Save template"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

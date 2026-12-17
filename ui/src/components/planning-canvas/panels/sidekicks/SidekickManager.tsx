import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  PLANNING_CANVAS_SIDEKICK_FORMATS,
  PLANNING_CANVAS_SIDEKICK_ICONS,
  PLANNING_CANVAS_SIDEKICK_LIMITS,
  type PlanningCanvasSidekick,
  type PlanningCanvasSidekickFormat,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { planningCanvasSidekicksApi } from "@/api/planning-canvas-sidekicks";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const L = PLANNING_CANVAS_SIDEKICK_LIMITS;
const FIELD = "w-full min-w-0 rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring";
const key = (companyId: string) => ["planning-canvas-sidekicks", companyId] as const;

type Draft = { id: string | null; name: string; icon: string; instruction: string; defaultFormat: PlanningCanvasSidekickFormat | "" };
const EMPTY: Draft = { id: null, name: "", icon: PLANNING_CANVAS_SIDEKICK_ICONS[0], instruction: "", defaultFormat: "" };

/** Company presets: create, edit, archive (admins only; the server enforces it). Everything shows as plain text. */
export function SidekickManager({ companyId, open, onOpenChange }: { companyId: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const client = useQueryClient();
  const list = useQuery({ queryKey: key(companyId), queryFn: () => planningCanvasSidekicksApi.list(companyId) });
  const presets = (list.data?.sidekicks ?? []).filter((s) => !s.builtIn);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: (d: Draft) => {
      const body = { name: d.name.trim(), icon: d.icon as (typeof PLANNING_CANVAS_SIDEKICK_ICONS)[number], instruction: d.instruction.trim(), defaultFormat: d.defaultFormat || null };
      return d.id ? planningCanvasSidekicksApi.update(companyId, d.id, body) : planningCanvasSidekicksApi.create(companyId, body);
    },
    onSuccess: () => {
      setDraft(null);
      setError(null);
      void client.invalidateQueries({ queryKey: key(companyId) });
    },
    onError: (err) => setError(err instanceof ApiError || err instanceof Error ? err.message : "Could not save the preset."),
  });
  const archive = useMutation({
    mutationFn: (id: string) => planningCanvasSidekicksApi.archive(companyId, id),
    onSuccess: () => void client.invalidateQueries({ queryKey: key(companyId) }),
    onError: (err) => setError(err instanceof Error ? err.message : "Could not archive the preset."),
  });

  const edit = (s: PlanningCanvasSidekick) =>
    setDraft({ id: s.id, name: s.name, icon: s.icon, instruction: s.instruction, defaultFormat: s.defaultFormat ?? "" });
  const valid = draft !== null && draft.name.trim().length > 0 && draft.instruction.trim().length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="canvas-sidekick-manager" className="max-h-dvh max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Sidekick presets</DialogTitle>
          <DialogDescription>A preset is saved text sent with your message to the agent you pick. It adds no agent and no access.</DialogDescription>
        </DialogHeader>

        {draft ? (
          <form
            className="flex min-w-0 flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (valid) save.mutate(draft);
            }}
          >
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Name
              <input className={FIELD} value={draft.name} maxLength={L.nameMaxLength} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Instruction
              <textarea className={FIELD} rows={5} value={draft.instruction} maxLength={L.instructionMaxLength} onChange={(e) => setDraft({ ...draft, instruction: e.target.value })} />
            </label>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Icon
                <select className={FIELD} value={draft.icon} onChange={(e) => setDraft({ ...draft, icon: e.target.value })}>
                  {PLANNING_CANVAS_SIDEKICK_ICONS.map((i) => (
                    <option key={i} value={i}>{i}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                Default format
                <select className={FIELD} value={draft.defaultFormat} onChange={(e) => setDraft({ ...draft, defaultFormat: e.target.value as Draft["defaultFormat"] })}>
                  <option value="">None</option>
                  {PLANNING_CANVAS_SIDEKICK_FORMATS.map((f) => (
                    <option key={f} value={f}>{f}</option>
                  ))}
                </select>
              </label>
            </div>
            {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
            <DialogFooter className="flex-row justify-between gap-2 sm:justify-between">
              <Button type="button" variant="ghost" onClick={() => { setDraft(null); setError(null); }}>Cancel</Button>
              <Button type="submit" disabled={!valid || save.isPending}>{draft.id ? "Save" : "Create"}</Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="flex min-w-0 flex-col gap-2">
            {list.isLoading ? <p className="text-xs text-muted-foreground">Loading…</p> : null}
            {!list.isLoading && presets.length === 0 ? <p className="text-xs text-muted-foreground">No company presets yet.</p> : null}
            <ul className="flex min-w-0 flex-col gap-2">
              {presets.map((s) => (
                <li key={s.id} data-testid="canvas-sidekick-row" className="flex min-w-0 items-start justify-between gap-2 rounded-md border border-border p-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium break-words">{s.name}</div>
                    <div className="line-clamp-2 text-xs text-muted-foreground break-words">{s.instruction}</div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <Button type="button" size="sm" variant="outline" onClick={() => edit(s)}>Edit</Button>
                    <Button type="button" size="sm" variant="outline" disabled={archive.isPending} onClick={() => archive.mutate(s.id)}>Archive</Button>
                  </div>
                </li>
              ))}
            </ul>
            {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
            <DialogFooter className="flex-row justify-between gap-2 sm:justify-between">
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Close</Button>
              <Button type="button" onClick={() => { setError(null); setDraft(EMPTY); }}>New preset</Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

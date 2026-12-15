import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { LayoutTemplate, Search, Sparkles } from "lucide-react";
import {
  PLANNING_CANVAS_BLUEPRINTS,
  PLANNING_CANVAS_CHAT_ERROR_CODES,
  PLANNING_CANVAS_BLUEPRINT_ISSUES_PER_CALL_MAX,
  type PlanningCanvasBlueprint,
} from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { planningCanvasTemplatesApi } from "@/api/planning-canvas-templates";
import { planningCanvasesApi } from "@/api/planningCanvases";
import type { PlanningCanvasBoard } from "@paperclipai/shared";
import { BlueprintPreview } from "@/components/planning-canvas/panels/blueprints/BlueprintPreview";
import {
  GALLERY_FILTERS,
  buildGalleryEntries,
  filterGalleryEntries,
  type GalleryFilter,
} from "@/components/planning-canvas/panels/blueprints/gallery-search";
import { type CanvasController } from "@/components/planning-canvas/state/useCanvasController";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { createCanvasId } from "@/lib/planning-canvas-helpers";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

/** `crypto.randomUUID` only exists on secure origins; the key only has to be unique per attempt. */
function newIdempotencyKey() {
  return globalThis.crypto?.randomUUID?.() ?? `${createCanvasId("blueprint")}-${Date.now().toString(36)}`;
}

/** Set once a send answers `canvas_chat_disabled`; the gallery then hides "Fill with AI" for the session. */
const CHAT_OFF_KEY = ["planning-canvas-gallery", "chat-off"] as const;

/** The server sends `{ error: <text>, code, details: { code } }`; `ApiError.code` holds the text, so read the body too. */
function isChatDisabled(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  const disabled = PLANNING_CANVAS_CHAT_ERROR_CODES.disabled;
  const body = err.body as { code?: unknown; details?: { code?: unknown } } | null;
  return err.code === disabled || body?.code === disabled || body?.details?.code === disabled;
}

function nodeTitles(blueprint: PlanningCanvasBlueprint) {
  const titles = new Map<string, string>();
  for (const item of blueprint.items) if (item.itemType === "node") titles.set(item.key, item.title || item.key);
  return titles;
}

/**
 * One gallery (plan PAR-14257 D 7b): the seven built-in blueprints and the saved personal and company
 * templates, with filter chips and a search over name, description and tags. A blueprint has a to-scale
 * preview and an apply step where each marked node can be switched on or off as an issue and given an
 * assignee; a template creates a board as it was saved. Both open the new board. The same `idempotencyKey`
 * replays, so a double click or a retry creates nothing twice. "Fill with AI" creates the board, then
 * posts one board chat message (the whole board is the context) to the chosen agent.
 */
export function BlueprintsDialog({ c }: { c: CanvasController }) {
  const { blueprintsOpen, setBlueprintsOpen, selectedCompanyId, agents, pushToast, queryClient, setActiveBoardId } = c;
  const [entryId, setEntryId] = useState<string>(`blueprint:${PLANNING_CANVAS_BLUEPRINTS[0]!.id}`);
  const [filter, setFilter] = useState<GalleryFilter>("all");
  const [search, setSearch] = useState("");
  const [prompt, setPrompt] = useState("");
  const [fillAgentId, setFillAgentId] = useState("");
  const [title, setTitle] = useState("");
  const [parentIssue, setParentIssue] = useState(true);
  const [enabled, setEnabled] = useState<Record<string, boolean>>({});
  const [assignees, setAssignees] = useState<Record<string, string>>({});
  const [idempotencyKey, setIdempotencyKey] = useState(() => newIdempotencyKey());
  const [chatRequestId, setChatRequestId] = useState(() => newIdempotencyKey());

  const templates = useQuery({
    queryKey: [...queryKeys.planningCanvases.list(selectedCompanyId ?? ""), "templates"],
    queryFn: () => planningCanvasTemplatesApi.list(selectedCompanyId!),
    enabled: blueprintsOpen && Boolean(selectedCompanyId),
  });
  const chatOff = useQuery({ queryKey: CHAT_OFF_KEY, queryFn: () => false, initialData: false, staleTime: Infinity }).data;
  const entries = useMemo(() => buildGalleryEntries(PLANNING_CANVAS_BLUEPRINTS, templates.data?.templates ?? []), [templates.data]);
  const visible = useMemo(() => filterGalleryEntries(entries, filter, search), [entries, filter, search]);
  const entry = entries.find((e) => e.id === entryId) ?? entries[0]!;
  const blueprint = entry.kind === "blueprint" ? entry.blueprint : null;
  const template = entry.kind === "blueprint" ? null : entry.template;
  const titles = useMemo(() => (blueprint ? nodeTitles(blueprint) : new Map<string, string>()), [blueprint]);
  const shownKeys = blueprint ? blueprint.issueKeys.slice(0, PLANNING_CANVAS_BLUEPRINT_ISSUES_PER_CALL_MAX) : [];
  const chosen = shownKeys.filter((key) => enabled[key] !== false);
  const issueCount = blueprint ? chosen.length + (parentIssue ? 1 : 0) : 0;
  const activeAgents = agents.filter((agent) => agent.status !== "terminated");
  const canFill = !chatOff && activeAgents.length > 0;
  const fillAgent = activeAgents.find((a) => a.id === fillAgentId)?.id ?? activeAgents[0]?.id ?? "";

  const inFlight = useRef(false);
  const apply = useMutation({
    mutationFn: (fill: boolean) => createAndFill(fill),
    onSettled: () => {
      inFlight.current = false;
    },
    onSuccess: ({ board, toastTitle, toastBody, fillError }) => {
      pushToast({ title: toastTitle, body: toastBody, tone: "success" });
      if (fillError) pushToast({ title: "The board was created, but the AI message was not sent", body: fillError, tone: "error" });
      setActiveBoardId(board.id);
      setBlueprintsOpen(false);
    },
  });

  /** One create at a time, even for two clicks before the pending state renders. */
  function run(fill: boolean) {
    if (inFlight.current) return;
    inFlight.current = true;
    apply.mutate(fill);
  }

  async function createAndFill(fill: boolean) {
    const companyId = selectedCompanyId!;
    let board: PlanningCanvasBoard;
    let toastTitle: string;
    let toastBody: string | undefined;
    if (blueprint) {
      const result = await planningCanvasesApi.fromBlueprint(companyId, {
        blueprintId: blueprint.id,
        idempotencyKey,
        ...(title.trim() ? { title: title.trim() } : {}),
        parentIssue,
        issues: chosen.map((key) => (assignees[key] ? { key, assigneeAgentId: assignees[key] } : { key })),
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.planningCanvasRefs.all(companyId) });
      const made = result.issues.length + (result.parentIssue ? 1 : 0);
      board = result.board;
      toastTitle = result.replayed ? "Board already created" : `Board created with ${made} issue${made === 1 ? "" : "s"}`;
      toastBody = [result.parentIssue, ...result.issues].map((issue) => issue?.identifier).filter(Boolean).join(", ") || undefined;
    } else {
      const result = await planningCanvasTemplatesApi.createBoard(companyId, { templateId: template!.id, idempotencyKey });
      board = result.board;
      toastTitle = result.replayed ? "Board already created" : "Board created from template";
    }
    queryClient.setQueryData<PlanningCanvasBoard[]>(queryKeys.planningCanvases.list(companyId), (prev) => {
      const rest = (prev ?? []).filter((b) => b.id !== board.id);
      return [board, ...rest];
    });
    // The board exists now. A failed message must not undo it or leave the dialog open on a replay.
    let fillError: string | null = null;
    if (fill) {
      try {
        await planningCanvasesApi.sendChat(companyId, board.id, {
          agentId: fillAgent,
          body: prompt.trim(),
          context: { itemKeys: [] },
          clientRequestId: chatRequestId,
        });
      } catch (err) {
        if (isChatDisabled(err)) {
          queryClient.setQueryData(CHAT_OFF_KEY, true);
          fillError = "Board chat is switched off.";
        } else {
          fillError = err instanceof Error ? err.message : "Could not send the message.";
        }
      }
    }
    return { board, toastTitle, toastBody, fillError };
  }

  // A new pick or a fresh open starts clean: every marked node on, nobody assigned, a new key.
  useEffect(() => {
    setEnabled({});
    setAssignees({});
    setTitle("");
    setParentIssue(true);
    setIdempotencyKey(newIdempotencyKey());
    setChatRequestId(newIdempotencyKey());
    apply.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blueprintsOpen, entryId]);

  return (
    <Dialog open={blueprintsOpen} onOpenChange={(open) => !apply.isPending && setBlueprintsOpen(open)}>
      <DialogContent className="max-h-dvh max-w-4xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Start from a blueprint or template</DialogTitle>
          <DialogDescription>Pick a layout. It opens as a new board; for a blueprint, the nodes you tick become issues.</DialogDescription>
        </DialogHeader>
        <div className="grid min-w-0 gap-4 md:grid-cols-3">
          <div className="flex min-w-0 flex-col gap-2">
            <label className="relative flex items-center">
              <Search className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground" aria-hidden />
              <input
                type="search"
                value={search}
                aria-label="Search the gallery"
                placeholder="Search name, description, tag"
                onChange={(e) => setSearch(e.target.value)}
                className="h-8 w-full min-w-0 rounded-md border border-border bg-background pl-7 pr-2 text-sm text-foreground outline-none focus:border-ring"
              />
            </label>
            <div className="flex flex-wrap gap-1" role="group" aria-label="Filter the gallery">
              {GALLERY_FILTERS.map((chip) => (
                <Button
                  key={chip.id}
                  type="button"
                  size="xs"
                  variant={filter === chip.id ? "secondary" : "outline"}
                  aria-pressed={filter === chip.id}
                  onClick={() => setFilter(chip.id)}
                >
                  {chip.label}
                </Button>
              ))}
            </div>
            <div className="flex max-h-72 min-w-0 flex-col gap-1.5 overflow-y-auto md:max-h-96" role="radiogroup" aria-label="Blueprint or template">
              {visible.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={option.id === entry.id}
                  onClick={() => setEntryId(option.id)}
                  className={cn(
                    "flex min-w-0 flex-col gap-0.5 rounded-lg border p-2.5 text-left transition-colors",
                    option.id === entry.id ? "border-ring bg-accent/40" : "border-border hover:bg-accent/30",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{option.name}</span>
                    {option.kind !== "blueprint" ? (
                      <span className="shrink-0 rounded-full border border-border px-1.5 text-xs text-muted-foreground">
                        {option.kind === "company" ? "Company" : "Mine"}
                      </span>
                    ) : null}
                  </span>
                  <span className="line-clamp-2 break-words text-xs text-muted-foreground">{option.description}</span>
                </button>
              ))}
              {visible.length === 0 ? (
                <p role="status" className="text-xs text-muted-foreground">
                  Nothing matches. Clear the search or pick another filter.
                </p>
              ) : null}
              {templates.isError ? (
                <p role="alert" className="break-words text-xs text-destructive">
                  {templates.error instanceof Error ? templates.error.message : "Could not load templates."}
                </p>
              ) : null}
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-3 md:col-span-2">
            {blueprint ? (
              <>
                <BlueprintPreview blueprint={blueprint} issueKeys={new Set(chosen)} className="max-h-72" />
                <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
                  Board title
                  <input
                    type="text"
                    value={title}
                    maxLength={160}
                    placeholder={blueprint.title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground outline-none focus:border-ring"
                  />
                </label>
                <label className="flex items-center gap-2 text-xs text-foreground">
                  <Checkbox checked={parentIssue} onCheckedChange={(v) => setParentIssue(v === true)} aria-label="Create a parent issue" />
                  Create a parent issue; the issues below become its children
                </label>
                <ul className="flex flex-col gap-1.5" aria-label="Issues to create">
                  {shownKeys.map((key) => (
                    <li key={key} className="flex flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1.5">
                      <label className="flex min-w-0 flex-1 items-center gap-2 text-xs font-medium text-foreground">
                        <Checkbox
                          checked={enabled[key] !== false}
                          onCheckedChange={(v) => setEnabled((prev) => ({ ...prev, [key]: v === true }))}
                          aria-label={`Create an issue for ${titles.get(key) ?? key}`}
                        />
                        <span className="truncate">{titles.get(key) ?? key}</span>
                      </label>
                      <NativeSelect
                        value={assignees[key] ?? ""}
                        disabled={enabled[key] === false}
                        onChange={(e) => setAssignees((prev) => ({ ...prev, [key]: e.target.value }))}
                        aria-label={`Assign ${titles.get(key) ?? key} to`}
                        className="w-40 max-w-full"
                      >
                        <option value="">Unassigned</option>
                        {activeAgents.map((agent) => (
                          <option key={agent.id} value={agent.id}>
                            {agent.name}
                          </option>
                        ))}
                      </NativeSelect>
                    </li>
                  ))}
                </ul>
              </>
            ) : template ? (
              <section aria-label="Template details" className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3">
                <h3 className="break-words text-sm font-semibold text-foreground">{template.name}</h3>
                {template.description ? <p className="break-words text-xs text-muted-foreground">{template.description}</p> : null}
                <p className="text-xs text-muted-foreground">
                  {template.itemCount} item{template.itemCount === 1 ? "" : "s"} · {template.scope === "company" ? "Company template" : "Your template"}
                </p>
                {template.tags.length > 0 ? (
                  <ul aria-label="Tags" className="flex flex-wrap gap-1">
                    {template.tags.map((tag) => (
                      <li key={tag} className="max-w-full truncate rounded-full border border-border px-2 text-xs text-muted-foreground">
                        {tag}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ) : null}
            {canFill ? (
              <section aria-label="Fill with AI" className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border p-3">
                <label htmlFor="gallery-fill-prompt" className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Sparkles className="size-3.5" aria-hidden />
                  Fill with AI
                </label>
                <Textarea
                  id="gallery-fill-prompt"
                  value={prompt}
                  maxLength={4000}
                  placeholder="Tell the agent what this board is for. It gets the whole board."
                  onChange={(e) => setPrompt(e.target.value)}
                />
                <NativeSelect value={fillAgent} onChange={(e) => setFillAgentId(e.target.value)} aria-label="Agent to fill the board" className="max-w-full">
                  {activeAgents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                    </option>
                  ))}
                </NativeSelect>
              </section>
            ) : null}
            {apply.error ? (
              <p role="alert" className="text-xs text-destructive">
                {apply.error instanceof Error ? apply.error.message : "Could not create the board."}
              </p>
            ) : null}
          </div>
        </div>
        <DialogFooter className="sm:justify-between">
          <Button type="button" variant="ghost" onClick={() => setBlueprintsOpen(false)} disabled={apply.isPending}>
            Cancel
          </Button>
          <div className="flex min-w-0 flex-wrap justify-end gap-2">
            {canFill ? (
              <Button type="button" variant="outline" onClick={() => run(true)} disabled={apply.isPending || !selectedCompanyId || !prompt.trim()}>
                <Sparkles className="size-3.5" />
                Fill with AI
              </Button>
            ) : null}
            <Button type="button" onClick={() => run(false)} disabled={apply.isPending || !selectedCompanyId}>
              <LayoutTemplate className="size-3.5" />
              {apply.isPending ? "Creating…" : `Create board${issueCount ? ` and ${issueCount} issue${issueCount === 1 ? "" : "s"}` : ""}`}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

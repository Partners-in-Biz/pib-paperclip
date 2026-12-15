import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { PlanningCanvasBoard } from "@paperclipai/shared";
import { planningCanvasTemplatesApi } from "@/api/planning-canvas-templates";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { createCanvasId } from "@/lib/planning-canvas-helpers";
import { queryKeys } from "@/lib/queryKeys";

function newKey() {
  return globalThis.crypto?.randomUUID?.() ?? `${createCanvasId("template")}-${Date.now().toString(36)}`;
}

/** Minimal "from template" list for the blueprints dialog: a new personal board from a saved template. */
export function TemplateStarter({
  companyId,
  open,
  onCreated,
}: {
  companyId: string | null;
  open: boolean;
  onCreated: (board: PlanningCanvasBoard, replayed: boolean) => void;
}) {
  const [templateId, setTemplateId] = useState("");
  const [key, setKey] = useState(newKey);
  const list = useQuery({
    queryKey: [...queryKeys.planningCanvases.list(companyId ?? ""), "templates"],
    queryFn: () => planningCanvasTemplatesApi.list(companyId!),
    enabled: open && Boolean(companyId),
  });
  const templates = list.data?.templates ?? [];
  const chosen = templateId || templates[0]?.id || "";

  const create = useMutation({
    mutationFn: () => planningCanvasTemplatesApi.createBoard(companyId!, { templateId: chosen, idempotencyKey: key }),
    onSuccess: (res) => {
      setKey(newKey());
      onCreated(res.board, res.replayed);
    },
  });

  if (list.isError) {
    return <p role="alert" className="text-xs text-destructive">{list.error instanceof Error ? list.error.message : "Could not load templates."}</p>;
  }
  if (templates.length === 0) return null;
  return (
    <section aria-label="From a saved template" className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border p-2.5">
      <h3 className="text-xs font-semibold text-foreground">From a saved template</h3>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <NativeSelect
          aria-label="Saved template"
          value={chosen}
          onChange={(e) => {
            setTemplateId(e.target.value);
            setKey(newKey());
          }}
          className="min-w-0 flex-1"
        >
          {templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} ({t.scope === "company" ? "company" : "mine"})
            </option>
          ))}
        </NativeSelect>
        <Button type="button" size="sm" variant="outline" disabled={create.isPending || !chosen} onClick={() => create.mutate()}>
          {create.isPending ? "Creating…" : "New board from template"}
        </Button>
      </div>
      {create.error ? (
        <p role="alert" className="break-words text-xs text-destructive">
          {create.error instanceof Error ? create.error.message : "Could not create the board."}
        </p>
      ) : null}
    </section>
  );
}

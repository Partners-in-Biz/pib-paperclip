import { memo, useState } from "react";
import { History, Play, Plus, Workflow, X } from "lucide-react";
import { PLANNING_CANVAS_FLOW_LIMITS as LIMITS, type PlanningCanvasFlowData } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { useLatestCanvas } from "@/components/planning-canvas/nodes/canvas-context";
import { RefCard } from "@/components/planning-canvas/nodes/RefCard";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import { FlowRunDialog } from "@/components/planning-canvas/panels/flows/FlowRunDialog";
import { FlowHistory } from "@/components/planning-canvas/panels/flows/FlowHistory";

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
const INPUT = "min-w-0 flex-1 bg-transparent px-1 py-0.5 text-xs text-foreground outline-none focus:bg-accent/40";

/** A step input keeps its text locally and commits on blur or Enter: the server refuses an empty step. Empty on commit removes the step, except the last one: the server needs at least one step, so the old text comes back. */
function StepInput({ index, value, onCommit, onRemove }: { index: number; value: string; onCommit: (text: string) => void; onRemove: (() => void) | null }) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);
  const shown = focused ? draft : value;
  const commit = () => {
    setFocused(false);
    const text = draft.trim();
    if (!text) onRemove?.();
    else if (text !== value) onCommit(text);
  };
  return (
    <input
      aria-label={`Step ${index + 1}`}
      className={INPUT}
      value={shown}
      maxLength={LIMITS.stepMaxLength}
      onFocus={() => { setDraft(value); setFocused(true); }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
    />
  );
}

/**
 * A flow node (plan D 6): title, numbered steps and the agent. Editors edit steps inline as ordinary node ops.
 * Run (edit access only, hidden once the server says flows are off) opens the confirm dialog; History lists the runs.
 */
export const FlowNode = memo(function FlowNode({ nodeKey, data, title }: { nodeKey: string; data: PlanningCanvasFlowData; title: string }) {
  const latest = useLatestCanvas();
  const c = latest.current;
  const board = c.activeBoard;
  const companyId = c.selectedCompanyId;
  const canEdit = Boolean(board && canEditBoard(board));
  const [off, setOff] = useState(false);
  const [runOpen, setRunOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const edit = (next: PlanningCanvasFlowData) => c.opStore.setNodeData(nodeKey, next);
  const setStep = (i: number, text: string) => edit({ ...data, steps: data.steps.map((s, j) => (j === i ? text : s)) });
  const removeStep = (i: number) => edit({ ...data, steps: data.steps.filter((_, j) => j !== i) });
  const agent = data.agentId ? c.agents.find((a) => a.id === data.agentId) : null;
  const showRun = canEdit && !off && Boolean(board && companyId);
  const heading = data.title || title || "Untitled flow";

  return (
    <RefCard label="Flow" icon={<Workflow className="size-3.5" />}>
      <p className="truncate text-sm font-medium text-foreground">{heading}</p>
      <div className="min-h-0 flex-1 overflow-auto" onPointerDown={stop} onDoubleClick={stop} data-canvas-scroll="">
        <ol className="flex flex-col gap-0.5" aria-label="Steps">
          {data.steps.map((step, i) => (
            <li key={i} className="flex items-start gap-1 text-xs text-muted-foreground">
              <span className="w-4 shrink-0 pt-0.5 text-right">{i + 1}.</span>
              {canEdit ? (
                <>
                  <StepInput index={i} value={step} onCommit={(text) => setStep(i, text)} onRemove={data.steps.length > 1 ? () => removeStep(i) : null} />
                  {data.steps.length > 1 ? (
                    <button type="button" aria-label={`Remove step ${i + 1}`} className="px-1 pt-0.5 hover:text-foreground" onClick={() => removeStep(i)}>
                      <X className="size-3" />
                    </button>
                  ) : null}
                </>
              ) : (
                <span className="min-w-0 flex-1 wrap-break-word text-foreground">{step}</span>
              )}
            </li>
          ))}
        </ol>
        {canEdit && data.steps.length < LIMITS.stepsMax ? (
          <button type="button" className="mt-1 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground" onClick={() => edit({ ...data, steps: [...data.steps, "New step"] })}>
            <Plus className="size-3" /> Add step
          </button>
        ) : null}
        {historyOpen && board && companyId ? (
          <div className="mt-2"><FlowHistory companyId={companyId} boardId={board.id} itemKey={nodeKey} /></div>
        ) : null}
      </div>
      <div className="flex min-w-0 items-center gap-1" onPointerDown={stop} onDoubleClick={stop}>
        <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground" data-testid="flow-agent">
          {data.agentId ? `Agent: ${agent?.name ?? "unknown"}` : "No agent yet"}
        </p>
        <Button type="button" size="xs" variant="ghost" aria-pressed={historyOpen} aria-label="Run history" onClick={() => setHistoryOpen((o) => !o)}>
          <History className="size-3" /> History
        </Button>
        {showRun ? (
          <Button type="button" size="xs" aria-label="Run flow" onClick={() => setRunOpen(true)}>
            <Play className="size-3" /> Run
          </Button>
        ) : null}
      </div>
      {canEdit && board && companyId && runOpen ? (
        <FlowRunDialog
          open
          onOpenChange={setRunOpen}
          companyId={companyId}
          boardId={board.id}
          itemKey={nodeKey}
          agents={c.agents.filter((a) => a.status !== "terminated")}
          flush={() => c.opStore.flush()}
          onOff={() => setOff(true)}
        />
      ) : null}
    </RefCard>
  );
});

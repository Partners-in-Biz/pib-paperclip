import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { PlanningCanvasFlowData } from "@paperclipai/shared";
import { planningCanvasesApi } from "@/api/planningCanvases";
import { planningCanvasFlowsApi } from "@/api/planning-canvas-flows";
import { AgentPicker, type AgentPickerAgent } from "@/components/AgentPicker";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Link } from "@/lib/router";
import { flowRunProblem, type FlowRunProblem } from "./flow-errors";

type Loaded = { version: number; data: PlanningCanvasFlowData };

export interface FlowRunDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  boardId: string;
  itemKey: string;
  agents: readonly AgentPickerAgent[];
  /** Send this tab's unsent edits first, so the steps shown are the steps the server has. */
  flush: () => Promise<unknown> | void;
  /** Called when the server says flows are switched off. */
  onOff?: () => void;
}

/**
 * Confirm and run (plan D 6): the exact steps at the node's current server version, the agent, and what a run means.
 * Confirm posts that version and one `clientRequestId` per confirmation (a retry sends the same id). When the flow
 * changed, the dialog reloads the steps and asks again.
 */
export function FlowRunDialog({ open, onOpenChange, companyId, boardId, itemKey, agents, flush, onOff }: FlowRunDialogProps) {
  const client = useQueryClient();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [agentId, setAgentId] = useState("");
  const [problem, setProblem] = useState<FlowRunProblem | null>(null);
  const [pending, setPending] = useState(false);
  const [started, setStarted] = useState<{ id: string; identifier: string | null } | null>(null);
  const requestId = useRef<string | null>(null);
  const flushRef = useRef(flush);
  flushRef.current = flush;

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      await flushRef.current();
      const board = await planningCanvasesApi.get(companyId, boardId);
      const item = board.items.find((i) => i.key === itemKey && !i.deletedAt);
      // The board API returns the node's own fields under `item.data.data` (`item.data` is the item's jsonb row).
      const data = (item?.data as unknown as { data?: PlanningCanvasFlowData } | undefined)?.data;
      if (!item || !Array.isArray(data?.steps)) throw new Error("not a flow");
      setLoaded({ version: item.version, data });
      requestId.current = null;
    } catch {
      setLoaded(null);
      setLoadError(true);
    }
  }, [companyId, boardId, itemKey]);

  useEffect(() => {
    if (!open) return;
    setProblem(null);
    setStarted(null);
    setAgentId("");
    setLoaded(null);
    void load();
  }, [open, load]);

  const nodeAgent = loaded?.data.agentId ?? "";
  const chosen = nodeAgent || agentId;
  const agentName = agents.find((a) => a.id === chosen)?.name;
  const noSteps = loaded ? loaded.data.steps.length === 0 : false;

  const confirm = async () => {
    if (!loaded || pending || !chosen) return;
    setPending(true);
    setProblem(null);
    requestId.current ??= crypto.randomUUID();
    try {
      const result = await planningCanvasFlowsApi.run(companyId, boardId, itemKey, {
        baseVersion: loaded.version,
        clientRequestId: requestId.current,
        ...(nodeAgent ? {} : { agentId: chosen }),
      });
      requestId.current = null;
      setStarted({ id: result.runIssueId, identifier: result.runIdentifier });
      void client.invalidateQueries({ queryKey: ["planning-canvas-flow-runs", companyId, boardId, itemKey] });
    } catch (err) {
      const p = flowRunProblem(err);
      setProblem(p);
      if (p.kind === "off") onOff?.();
      if (p.kind === "changed") await load();
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-screen w-full max-w-lg overflow-y-auto" data-testid="flow-run-dialog">
        <DialogHeader>
          <DialogTitle className="wrap-break-word">Run {loaded?.data.title || "this flow"}?</DialogTitle>
          <DialogDescription>The run works for you: it acts with your access, not more.</DialogDescription>
        </DialogHeader>
        {loadError ? <p role="alert" className="text-sm text-destructive">Could not load the flow. Close this and try again.</p> : null}
        {!loaded && !loadError ? <p className="text-sm text-muted-foreground">Loading the steps…</p> : null}
        {loaded ? (
          <div className="flex min-w-0 flex-col gap-3">
            <ol data-testid="flow-run-steps" className="flex list-decimal flex-col gap-1 pl-5 text-sm text-foreground">
              {loaded.data.steps.map((step, i) => (
                <li key={i} className="wrap-break-word whitespace-pre-wrap">{step}</li>
              ))}
            </ol>
            {nodeAgent ? (
              <p className="text-sm">Agent: <span className="font-medium">{agentName ?? "Unknown agent"}</span></p>
            ) : (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Agent</span>
                <AgentPicker agents={agents} value={agentId} onChange={setAgentId} placeholder="Pick an agent…" ariaLabel="Agent to run the flow" />
              </div>
            )}
          </div>
        ) : null}
        {problem ? <p role="alert" data-testid="flow-run-problem" className="text-sm text-destructive">{problem.message}</p> : null}
        {started ? (
          <p role="status" className="text-sm">
            Started.{" "}
            <Link to={`/issues/${started.identifier ?? started.id}`} className="font-medium underline-offset-2 hover:underline">
              Open {started.identifier ?? "the run issue"}
            </Link>
          </p>
        ) : null}
        <DialogFooter className="gap-2 max-sm:flex-col-reverse">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{started ? "Close" : "Cancel"}</Button>
          {!started ? (
            <Button type="button" onClick={() => void confirm()} disabled={!loaded || noSteps || !chosen || pending || problem?.kind === "off"}>
              {pending ? "Starting…" : "Confirm and run"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

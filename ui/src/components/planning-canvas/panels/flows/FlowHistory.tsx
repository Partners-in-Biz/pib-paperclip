import { useQuery } from "@tanstack/react-query";
import type { PlanningCanvasFlowRunRow } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { planningCanvasFlowsApi } from "@/api/planning-canvas-flows";
import { Link } from "@/lib/router";
import { formatCents } from "@/lib/utils";
import { timeAgo } from "@/lib/timeAgo";
import { useSessionUserId } from "@/components/planning-canvas/panels/sharing/useSessionUserId";

/** "Cost so far, no cap": the readout is the tree cost of the run issue and never stops a run. */
function RunCost({ issueId }: { issueId: string }) {
  const cost = useQuery({ queryKey: ["planning-canvas-flow-cost", issueId], queryFn: () => issuesApi.getCostSummary(issueId), staleTime: 30_000 });
  if (cost.isLoading) return <span className="text-muted-foreground">Cost loading…</span>;
  if (!cost.data) return <span className="text-muted-foreground">Cost not available</span>;
  return (
    <span data-testid="flow-run-cost" className="text-muted-foreground">
      {formatCents(cost.data.costCents)} cost so far, no cap
    </span>
  );
}

function RunRow({ run, me }: { run: PlanningCanvasFlowRunRow; me: string | null }) {
  return (
    <li className="flex min-w-0 flex-col gap-0.5 border-t border-border py-1.5 first:border-t-0">
      <div className="flex min-w-0 items-center gap-2">
        <Link to={`/issues/${run.identifier ?? run.issueId}`} className="min-w-0 truncate font-medium text-foreground underline-offset-2 hover:underline">
          {run.identifier ?? "Run issue"}
        </Link>
        <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{run.status.replaceAll("_", " ")}</span>
      </div>
      <p className="truncate text-xs text-muted-foreground">
        {run.runnerUserId ? (run.runnerUserId === me ? "Run by you" : "Run by a teammate") : "Runner unknown"} · {timeAgo(run.createdAt)}
      </p>
      <p className="truncate text-xs"><RunCost issueId={run.issueId} /></p>
    </li>
  );
}

/** The last runs of one flow: status, runner and time, each linking to its issue, with the cost readout. */
export function FlowHistory({ companyId, boardId, itemKey }: { companyId: string; boardId: string; itemKey: string }) {
  const me = useSessionUserId();
  const runs = useQuery({
    queryKey: ["planning-canvas-flow-runs", companyId, boardId, itemKey],
    queryFn: () => planningCanvasFlowsApi.runs(companyId, boardId, itemKey),
    refetchInterval: 15_000,
  });
  if (runs.isLoading) return <p className="text-xs text-muted-foreground">Loading runs…</p>;
  if (runs.isError) return <p role="alert" className="text-xs text-destructive">Could not load the runs.</p>;
  const rows = runs.data?.runs ?? [];
  if (rows.length === 0) return <p className="text-xs text-muted-foreground">No runs yet.</p>;
  return (
    <ul data-testid="flow-history" className="min-w-0 text-sm">
      {rows.map((run) => <RunRow key={run.issueId} run={run} me={me} />)}
    </ul>
  );
}

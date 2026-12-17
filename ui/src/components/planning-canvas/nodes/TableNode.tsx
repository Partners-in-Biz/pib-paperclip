import { memo } from "react";
import { BarChart3, Plus, RefreshCw, Send, Table2, X } from "lucide-react";
import type { PlanningCanvasTableData } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { useLatestCanvas } from "@/components/planning-canvas/nodes/canvas-context";
import {
  addColumn,
  addRow,
  canAddColumn,
  canAddRow,
  CELL_MAX_LENGTH,
  COLUMN_NAME_MAX_LENGTH,
  removeColumn,
  removeRow,
  renameColumn,
  setCell,
} from "@/components/planning-canvas/nodes/table-edit";
import { makeChartFromTable } from "@/components/planning-canvas/nodes/chart/make-chart";
import { canEditBoard } from "@/components/planning-canvas/panels/related/related-source";
import { isCapped } from "@/components/planning-canvas/nodes/issue-board";
import { QUERY_TABLE_COLUMNS } from "@/components/planning-canvas/nodes/view-switch";
import { RefCard } from "@/components/planning-canvas/nodes/RefCard";
import { SourceBadge } from "@/components/planning-canvas/nodes/SourceBadge";
import { useIssueQuery } from "@/components/planning-canvas/nodes/useIssueQuery";
import { StatusIcon } from "@/components/StatusIcon";
import { PriorityIcon } from "@/components/PriorityIcon";
import { Link } from "@/lib/router";

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
const titleCase = (key: string) => key.replace(/_/g, " ").replace(/^\w/, (ch) => ch.toUpperCase());
const INPUT = "w-full min-w-0 bg-transparent px-1.5 py-1 text-xs text-foreground outline-none focus:bg-accent/40";

/**
 * A table node. Cells, rows and columns edit through the op store; it sends a cell edit as
 * `table.setCell` and a row or column edit as the matching `table.*` op, so people and agents
 * editing one table do not conflict. Cell text is rendered as input values, never as HTML.
 */
export const TableNode = memo(function TableNode({ nodeKey, data, title }: { nodeKey: string; data: PlanningCanvasTableData; title: string }) {
  return data.query ? <QueryTable query={data.query} title={title} /> : <StaticTable nodeKey={nodeKey} data={data} title={title} />;
});

/** A table bound to an issue query: live issues as read-only rows. Editing stays in the issue. */
function QueryTable({ query, title }: { query: NonNullable<PlanningCanvasTableData["query"]>; title: string }) {
  const latest = useLatestCanvas();
  const { read, companyId } = useIssueQuery(query);
  const issues = read.data?.issues;
  const agentName = (id: string | null) => (id ? (latest.current.agents?.find((a) => a.id === id)?.name ?? "An agent") : null);
  let body;
  if (read.isError) {
    body = (
      <div role="alert" className="flex flex-col items-start gap-1 text-xs text-destructive">
        <span>Couldn't load issues.</span>
        <Button type="button" size="xs" variant="outline" onClick={() => void read.refetch()}>
          <RefreshCw className="size-3" /> Retry
        </Button>
      </div>
    );
  } else if (!issues) {
    body = <p className="text-xs text-muted-foreground">Loading issues…</p>;
  } else if (issues.length === 0) {
    body = <p className="text-xs text-muted-foreground">No issues match this query.</p>;
  } else {
    body = (
      <div className="min-h-0 flex-1 overflow-auto" onPointerDown={stop} onDoubleClick={stop} data-canvas-scroll="">
        <table className="w-full border-collapse text-left text-xs" aria-label={title || "Issues"}>
          <thead>
            <tr>
              {QUERY_TABLE_COLUMNS.map((column) => (
                <th key={column.id} scope="col" className="border border-border bg-muted/50 px-1.5 py-1 font-semibold">
                  {column.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {issues.map((issue) => (
              <tr key={issue.id}>
                <td className="border border-border px-1.5 py-1">
                  <Link to={`/issues/${issue.identifier ?? issue.id}`} className="line-clamp-2 break-words font-medium text-foreground hover:underline">
                    {issue.title}
                  </Link>
                </td>
                <td className="border border-border px-1.5 py-1">
                  <span className="flex items-center gap-1 whitespace-nowrap"><StatusIcon status={issue.status} />{titleCase(issue.status)}</span>
                </td>
                <td className="border border-border px-1.5 py-1">{issue.assigneeUserId && !issue.assigneeAgentId ? "A person" : (agentName(issue.assigneeAgentId) ?? "Unassigned")}</td>
                <td className="border border-border px-1.5 py-1">
                  <span className="flex items-center gap-1 whitespace-nowrap"><PriorityIcon priority={issue.priority} />{titleCase(issue.priority)}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <RefCard label={title || "Issues"} icon={<Table2 className="size-3.5" />}>
      {issues ? <span className="text-xs text-muted-foreground">{issues.length} issues</span> : null}
      {issues && isCapped(issues.length, query) ? (
        <p role="status" className="text-xs text-amber-700 dark:text-amber-300">
          Showing the first {issues.length} issues. Narrow the query to see the rest.
        </p>
      ) : null}
      {companyId ? body : null}
    </RefCard>
  );
}

function StaticTable({ nodeKey, data, title }: { nodeKey: string; data: PlanningCanvasTableData; title: string }) {
  const latest = useLatestCanvas();
  const edit = (next: PlanningCanvasTableData) => {
    if (next !== data) latest.current.opStore.setNodeData(nodeKey, next);
  };
  const convert = () => {
    const c = latest.current;
    c.setSelectedNodeIds([nodeKey]);
    c.setHandoffOpen(true);
  };

  const makeChart = () => makeChartFromTable(latest.current, nodeKey, data);

  return (
    <RefCard label={title || "Table"} icon={<Table2 className="size-3.5" />}>
      <div className="min-h-0 flex-1 overflow-auto" onPointerDown={stop} onDoubleClick={stop} data-canvas-scroll="">
        <table className="w-full border-collapse text-left" aria-label={title || "Table"}>
          <thead>
            <tr>
              {data.columns.map((column) => (
                <th key={column.id} scope="col" className="group/col border border-border bg-muted/50 p-0 font-semibold">
                  <div className="flex items-center">
                    <input
                      aria-label="Column name"
                      className={INPUT}
                      value={column.name}
                      maxLength={COLUMN_NAME_MAX_LENGTH}
                      onChange={(e) => edit(renameColumn(data, column.id, e.target.value))}
                    />
                    <button type="button" aria-label={`Remove column ${column.name}`} className="px-1 text-muted-foreground hover:text-foreground" onClick={() => edit(removeColumn(data, column.id))}>
                      <X className="size-3" />
                    </button>
                  </div>
                </th>
              ))}
              <th className="w-6 border border-border bg-muted/50 p-0">
                <button type="button" aria-label="Add column" disabled={!canAddColumn(data)} className="flex w-full justify-center py-1 text-muted-foreground hover:text-foreground disabled:opacity-40" onClick={() => edit(addColumn(data))}>
                  <Plus className="size-3" />
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row) => (
              <tr key={row.id}>
                {data.columns.map((column) => {
                  const value = row.cells[column.id];
                  return (
                    <td key={column.id} className="border border-border p-0">
                      <input
                        aria-label={`${column.name} cell`}
                        className={INPUT}
                        inputMode={column.type === "number" ? "decimal" : undefined}
                        value={value === null || value === undefined ? "" : String(value)}
                        maxLength={CELL_MAX_LENGTH}
                        onChange={(e) => edit(setCell(data, row.id, column.id, e.target.value))}
                      />
                    </td>
                  );
                })}
                <td className="border border-border p-0 text-center">
                  <button type="button" aria-label="Remove row" className="px-1 text-muted-foreground hover:text-foreground" onClick={() => edit(removeRow(data, row.id))}>
                    <X className="size-3" />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.source ? <SourceBadge nodeKey={nodeKey} source={data.source} /> : null}
      <div className="flex flex-wrap items-center gap-1 pt-1" onPointerDown={stop}>
        <Button type="button" size="xs" variant="ghost" disabled={!canAddRow(data)} onClick={() => edit(addRow(data))}>
          <Plus className="size-3" /> Row
        </Button>
        {canEditBoard(latest.current.activeBoard) ? (
          <Button type="button" size="xs" variant="ghost" disabled={data.columns.length < 2} onClick={makeChart}>
            <BarChart3 className="size-3" /> Make chart
          </Button>
        ) : null}
        <Button type="button" size="xs" variant="ghost" className="ml-auto" onClick={convert}>
          <Send className="size-3" /> Convert rows to issues
        </Button>
      </div>
    </RefCard>
  );
}

import type { PlanningCanvasFlowRun, PlanningCanvasFlowRunResult, PlanningCanvasFlowRunRow } from "@paperclipai/shared";
import { api } from "./client";

const flowPath = (companyId: string, boardId: string, itemKey: string) =>
  `/companies/${encodeURIComponent(companyId)}/planning-canvases/${encodeURIComponent(boardId)}/flows/${encodeURIComponent(itemKey)}`;

/** Planning Canvas flow runs (PAR-20550 server; plan PAR-14257 D 6). A run is an ordinary issue. */
export const planningCanvasFlowsApi = {
  /** Needs edit access. `baseVersion` is the flow node's version the runner confirmed. */
  run: (companyId: string, boardId: string, itemKey: string, body: PlanningCanvasFlowRun) =>
    api.post<PlanningCanvasFlowRunResult>(`${flowPath(companyId, boardId, itemKey)}/run`, body),
  /** The last runs the caller may read. Cost per run: `issuesApi.getCostSummary`. */
  runs: (companyId: string, boardId: string, itemKey: string) =>
    api.get<{ runs: PlanningCanvasFlowRunRow[] }>(`${flowPath(companyId, boardId, itemKey)}/runs`, { cache: "no-store" }),
};

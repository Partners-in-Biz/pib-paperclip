import type { CreatePlanningCanvasSidekick, PlanningCanvasSidekick, UpdatePlanningCanvasSidekick } from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string) => `/companies/${encodeURIComponent(companyId)}/planning-canvases/sidekicks`;

/** Planning Canvas Sidekick presets (PAR-19775 server; plan PAR-14257 D 17). Every member reads; only an admin writes. */
export const planningCanvasSidekicksApi = {
  list: (companyId: string) => api.get<{ sidekicks: PlanningCanvasSidekick[] }>(base(companyId), { cache: "no-store" }),
  create: (companyId: string, body: CreatePlanningCanvasSidekick) => api.post<PlanningCanvasSidekick>(base(companyId), body),
  update: (companyId: string, id: string, body: UpdatePlanningCanvasSidekick) =>
    api.patch<PlanningCanvasSidekick>(`${base(companyId)}/${encodeURIComponent(id)}`, body),
  archive: (companyId: string, id: string) => api.post<PlanningCanvasSidekick>(`${base(companyId)}/${encodeURIComponent(id)}/archive`, {}),
};

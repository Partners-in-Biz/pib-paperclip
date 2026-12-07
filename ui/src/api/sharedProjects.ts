import type { SharedProjectInvite } from "@paperclipai/shared";
import { api } from "./client";

export interface SharedProjectDecision {
  shareId: string;
  status: string;
}

function sharePath(companyId: string, shareId?: string, action?: "accept" | "decline") {
  const base = `/companies/${encodeURIComponent(companyId)}/shared-projects`;
  return shareId ? `${base}/${encodeURIComponent(shareId)}${action ? `/${action}` : ""}` : base;
}

/**
 * Partner side of M4 shared projects (plan PAR-16416 5.4). The caller's own
 * company is in the path; a shared project never comes from `projectsApi`.
 */
export const sharedProjectsApi = {
  list: (companyId: string) => api.get<SharedProjectInvite[]>(sharePath(companyId)),
  accept: (companyId: string, shareId: string) =>
    api.post<SharedProjectDecision>(sharePath(companyId, shareId, "accept"), {}),
  decline: (companyId: string, shareId: string) =>
    api.post<SharedProjectDecision>(sharePath(companyId, shareId, "decline"), {}),
  leave: (companyId: string, shareId: string) =>
    api.delete<SharedProjectDecision>(sharePath(companyId, shareId)),
};

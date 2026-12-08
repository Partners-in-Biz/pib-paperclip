import type {
  CreateProjectPartnerShare,
  ProjectPartnerShare,
  ProjectPartnerShareRole,
  ProjectPartnerSharesOverview,
} from "@paperclipai/shared";
import { api } from "./client";

const base = (companyId: string, projectId: string) =>
  `/companies/${encodeURIComponent(companyId)}/projects/${encodeURIComponent(projectId)}/partner-shares`;

/** Host side of Shared Projects (PAR-16428). Every refusal is the server's one 404. */
export const partnerSharesApi = {
  overview: (companyId: string, projectId: string) =>
    api.get<ProjectPartnerSharesOverview>(base(companyId, projectId)),
  invite: (companyId: string, projectId: string, body: CreateProjectPartnerShare) =>
    api.post<ProjectPartnerShare>(base(companyId, projectId), body),
  setRole: (companyId: string, projectId: string, shareId: string, role: ProjectPartnerShareRole) =>
    api.patch<ProjectPartnerShare>(`${base(companyId, projectId)}/${encodeURIComponent(shareId)}`, { role }),
  revoke: (companyId: string, projectId: string, shareId: string) =>
    api.delete<ProjectPartnerShare>(`${base(companyId, projectId)}/${encodeURIComponent(shareId)}`),
};

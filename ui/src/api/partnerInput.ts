import type {
  AcceptProjectPartnerTaskRequest,
  IssuePartnerComment,
  ProjectPartnerTaskRequestView,
} from "@paperclipai/shared";
import { api } from "./client";

const proposals = (companyId: string, projectId: string) =>
  `/companies/${encodeURIComponent(companyId)}/projects/${encodeURIComponent(projectId)}/partner-task-requests`;

/** Host side of partner-written input (PAR-16432). People only; every refusal is the server's one 404/403. */
export const partnerInputApi = {
  listComments: (issueId: string) =>
    api.get<IssuePartnerComment[]>(`/issues/${encodeURIComponent(issueId)}/partner-comments`),
  removeComment: (issueId: string, commentId: string) =>
    api.delete<{ id: string; removed: true }>(
      `/issues/${encodeURIComponent(issueId)}/partner-comments/${encodeURIComponent(commentId)}`,
    ),
  listProposals: (companyId: string, projectId: string, status?: string) =>
    api.get<ProjectPartnerTaskRequestView[]>(
      `${proposals(companyId, projectId)}${status ? `?status=${encodeURIComponent(status)}` : ""}`,
    ),
  accept: (companyId: string, projectId: string, requestId: string, edits: AcceptProjectPartnerTaskRequest) =>
    api.post<unknown>(`${proposals(companyId, projectId)}/${encodeURIComponent(requestId)}/accept`, edits),
  decline: (companyId: string, projectId: string, requestId: string) =>
    api.post<unknown>(`${proposals(companyId, projectId)}/${encodeURIComponent(requestId)}/decline`, {}),
};

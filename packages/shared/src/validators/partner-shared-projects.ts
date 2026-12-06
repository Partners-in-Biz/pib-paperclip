import { z } from "zod";
import { ISSUE_PRIORITIES } from "../constants.js";
import {
  ISSUE_COMMENT_VISIBILITIES,
  ISSUE_EXTERNAL_VISIBILITIES,
  PARTNER_SHARED_PROJECT_LIMITS as L,
  PROJECT_PARTNER_SHARE_ROLES,
} from "../types/partner-shared-projects.js";

/**
 * Request bodies of the Shared Projects routes (plan PAR-16416, 5.3, 5.4, 5.9).
 * No `partnerLinkId` field anywhere: the server reads the link itself (5.1).
 */

/** `POST /api/companies/:companyId/projects/:projectId/partner-shares`. */
export const createProjectPartnerShareSchema = z.strictObject({
  partnerCompanyId: z.uuid(),
  role: z.enum(PROJECT_PARTNER_SHARE_ROLES),
});
export type CreateProjectPartnerShare = z.infer<typeof createProjectPartnerShareSchema>;

/** `PATCH .../partner-shares/:shareId`. */
export const updateProjectPartnerShareSchema = z.strictObject({
  role: z.enum(PROJECT_PARTNER_SHARE_ROLES),
});
export type UpdateProjectPartnerShare = z.infer<typeof updateProjectPartnerShareSchema>;

/** `PUT /api/issues/:id/external-visibility`. */
export const setIssueExternalVisibilitySchema = z.strictObject({
  externalVisibility: z.enum(ISSUE_EXTERNAL_VISIBILITIES),
});
export type SetIssueExternalVisibility = z.infer<typeof setIssueExternalVisibilitySchema>;

/** `PUT /api/issues/:id/comments/:commentId/visibility`. */
export const setIssueCommentVisibilitySchema = z.strictObject({
  visibility: z.enum(ISSUE_COMMENT_VISIBILITIES),
});
export type SetIssueCommentVisibility = z.infer<typeof setIssueCommentVisibilitySchema>;

// C0/C1 controls except tab and newline; zero-width characters; bidirectional
// marks, embeddings, overrides and isolates (plan 5.9: partner text is plain text).
const PARTNER_TEXT_FORBIDDEN =
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF\u061C]/u;

export function partnerTextProblem(value: string): string | null {
  return PARTNER_TEXT_FORBIDDEN.test(value)
    ? "Text may not contain control, zero-width or bidirectional formatting characters"
    : null;
}

function partnerText(max: number) {
  return z.string().trim().min(1).max(max).superRefine((value, ctx) => {
    const problem = partnerTextProblem(value);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });
}

/** `POST .../shared-projects/:shareId/issues/:issueId/comments` (partner). */
export const createIssuePartnerCommentSchema = z.strictObject({
  body: partnerText(L.commentBodyMaxLength),
});
export type CreateIssuePartnerComment = z.infer<typeof createIssuePartnerCommentSchema>;

/** `POST .../shared-projects/:shareId/issues` (partner collaborator): a proposal, not a task. */
export const createProjectPartnerTaskRequestSchema = z.strictObject({
  title: partnerText(L.titleMaxLength),
  description: partnerText(L.descriptionMaxLength).nullable().optional(),
  priority: z.enum(ISSUE_PRIORITIES),
});
export type CreateProjectPartnerTaskRequest = z.infer<typeof createProjectPartnerTaskRequestSchema>;

/** `POST .../partner-task-requests/:requestId/accept` (host person, optional edits). */
export const acceptProjectPartnerTaskRequestSchema = z.strictObject({
  title: z.string().trim().min(1).max(L.titleMaxLength).optional(),
  description: z.string().max(L.descriptionMaxLength).nullable().optional(),
  priority: z.enum(ISSUE_PRIORITIES).optional(),
});
export type AcceptProjectPartnerTaskRequest = z.infer<typeof acceptProjectPartnerTaskRequestSchema>;

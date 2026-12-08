/**
 * Shared Projects with partner companies (M4, epic PAR-16409, plan PAR-16416
 * section 5). Stage 0 (PAR-16427) ships the vocabulary only; no route reads it
 * yet, and the instance switch `PAPERCLIP_PARTNER_SHARED_PROJECTS` is off.
 */

export const PROJECT_PARTNER_SHARE_ROLES = ["viewer", "collaborator"] as const;
export type ProjectPartnerShareRole = (typeof PROJECT_PARTNER_SHARE_ROLES)[number];

/** A decline is stored as `revoked` with `revoked_at` (plan Q10). */
export const PROJECT_PARTNER_SHARE_STATUSES = ["pending", "active", "revoked"] as const;
export type ProjectPartnerShareStatus = (typeof PROJECT_PARTNER_SHARE_STATUSES)[number];

/** `issues.external_visibility`. Not checked by the database (plan 5.1). */
export const ISSUE_EXTERNAL_VISIBILITIES = ["internal", "shared"] as const;
export type IssueExternalVisibility = (typeof ISSUE_EXTERNAL_VISIBILITIES)[number];

/** `issue_comments.visibility`. Not checked by the database (plan 5.1). */
export const ISSUE_COMMENT_VISIBILITIES = ["internal", "shared"] as const;
export type IssueCommentVisibility = (typeof ISSUE_COMMENT_VISIBILITIES)[number];

export const PROJECT_PARTNER_TASK_REQUEST_STATUSES = ["pending", "accepted", "declined"] as const;
export type ProjectPartnerTaskRequestStatus = (typeof PROJECT_PARTNER_TASK_REQUEST_STATUSES)[number];

/** The one refusal body of every partner route, whatever the reason (plan 5.2). */
export const PARTNER_SHARED_PROJECT_NOT_FOUND_ERROR = "Shared project not found";

/** The instance switch (plan 5.6). Exactly `on` enables the feature. */
export const PARTNER_SHARED_PROJECTS_SWITCH_ENV = "PAPERCLIP_PARTNER_SHARED_PROJECTS";

/** One share of a project, as the host company sees it (plan 5.3). */
export interface ProjectPartnerShare {
  id: string;
  projectId: string;
  partnerCompanyId: string;
  partnerCompanyName: string | null;
  role: ProjectPartnerShareRole;
  status: ProjectPartnerShareStatus;
  /** False when the Partners link the share was made on is no longer active. */
  linkActive: boolean;
  invitedAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
}

/** `GET /api/companies/:companyId/projects/:projectId/partner-shares`. */
export interface ProjectPartnerSharesOverview {
  shares: ProjectPartnerShare[];
  /** Actively linked partner companies with no pending or active share of this project. */
  candidates: Array<{ companyId: string; name: string }>;
  /** What in the project is already marked shared and becomes visible on accept. */
  markedShared: { tasks: number; comments: number };
}

/** `GET /api/companies/:companyId/shared-projects`: one share of another company's project (plan 5.4). */
export interface SharedProjectInvite {
  shareId: string;
  status: Exclude<ProjectPartnerShareStatus, "revoked">;
  /** The share role, capped at `viewer` for a member whose own company role is `viewer`. */
  partnerRole: ProjectPartnerShareRole;
  projectName: string;
  sharedFromCompanyName: string;
  invitedAt: string;
}

/** `GET /api/companies/:companyId/shared-projects/:shareId` (plan 5.4). */
export interface SharedProjectDetail {
  shareId: string;
  name: string;
  description: string | null;
  status: string;
  sharedFromCompanyName: string;
  partnerRole: ProjectPartnerShareRole;
}

/** Who wrote a shared task or comment, as a partner sees it: never an id (plan 5.4). */
export interface SharedProjectAuthor {
  /** `partner` only for the caller's own company; everyone else is `host`. */
  kind: "host" | "partner";
}

/** One shared task as a partner reads it (plan 5.4). Title and description are the shared copy. */
export interface SharedProjectTask {
  id: string;
  identifier: string | null;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  author: SharedProjectAuthor;
}

/** `GET /api/companies/:companyId/shared-projects/:shareId/issues`. */
export interface SharedProjectTaskPage {
  items: SharedProjectTask[];
  /** Pass as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

/** One shared comment as a partner reads it (plan 5.4). */
export interface SharedProjectComment {
  id: string;
  body: string;
  createdAt: string;
  author: SharedProjectAuthor & { displayName: string };
}

/** Host single-task read (plan 5.3): the text partners read, as stored when a person last marked the task. */
export interface IssueSharedCopy {
  title: string;
  description: string | null;
  sharedAt: string;
  /** True when the task's title or description changed since; "Update shared copy" replaces it. */
  differsFromTask: boolean;
}

/** Host single-task read: the partner company whose accepted proposal created the task. */
export interface IssueExternalAuthor {
  companyId: string;
  companyName: string | null;
}

/** `PUT /api/issues/:id/external-visibility`. */
export interface IssueExternalVisibilityResult {
  issueId: string;
  externalVisibility: IssueExternalVisibility;
  sharedCopy: IssueSharedCopy | null;
}

/** `PUT /api/issues/:id/comments/:commentId/visibility`. */
export interface IssueCommentVisibilityResult {
  commentId: string;
  issueId: string;
  visibility: IssueCommentVisibility;
  /** The task's project when the comment was marked; null when internal. */
  externalSharedProjectId: string | null;
}

/**
 * `GET /api/issues/:id/partner-comments` (host people only, plan 5.9): one comment a partner
 * company's person wrote on the task. Plain text; the host UI draws it as such.
 */
export interface IssuePartnerComment {
  id: string;
  issueId: string;
  body: string;
  createdAt: string;
  partnerCompanyId: string;
  partnerCompanyName: string | null;
  authorDisplayName: string;
}

/** `GET /api/companies/:companyId/projects/:projectId/partner-task-requests` (host people, plan 5.9). */
export interface ProjectPartnerTaskRequestView {
  id: string;
  projectId: string;
  shareId: string;
  partnerCompanyId: string;
  partnerCompanyName: string | null;
  authorDisplayName: string;
  title: string;
  description: string | null;
  priority: string;
  status: ProjectPartnerTaskRequestStatus;
  createdAt: string;
  decidedAt: string | null;
  /** The host task an accept created. */
  acceptedIssueId: string | null;
}

/**
 * `GET /api/companies/:companyId/shared-projects/:shareId/task-requests` (partner, plan 5.4): one of the
 * caller company's own task proposals. Never another partner's; no host person's id.
 */
export interface SharedProjectTaskRequest {
  id: string;
  title: string;
  description: string | null;
  priority: string;
  status: ProjectPartnerTaskRequestStatus;
  createdAt: string;
  decidedAt: string | null;
  /** The host task an accept created; null until accepted. */
  acceptedIssueId: string | null;
  /** The proposing person of the caller's own company, by display name. */
  authorDisplayName: string;
}

export const PARTNER_SHARED_PROJECT_LIMITS = {
  titleMaxLength: 240,
  descriptionMaxLength: 20_000,
  /** The same as a host comment (`addIssueCommentSchema`). */
  commentBodyMaxLength: 20_000,
  /** Partner comments and proposals together, per share, in the last hour (429 above). */
  writesPerSharePerHour: 60,
  /** Proposals of one share still `pending` (429 above). */
  pendingTaskRequestsPerShare: 20,
} as const;

/**
 * The columns hold free text. Anything other than exactly `shared` is internal,
 * everywhere, so an unexpected value never widens what a partner sees.
 */
export function normalizeIssueExternalVisibility(value: unknown): IssueExternalVisibility {
  return value === "shared" ? "shared" : "internal";
}

export function normalizeIssueCommentVisibility(value: unknown): IssueCommentVisibility {
  return value === "shared" ? "shared" : "internal";
}

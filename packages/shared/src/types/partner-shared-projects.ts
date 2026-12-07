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

export const PARTNER_SHARED_PROJECT_LIMITS = {
  titleMaxLength: 240,
  descriptionMaxLength: 20_000,
  commentBodyMaxLength: 20_000,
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

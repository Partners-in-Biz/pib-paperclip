import type { Request } from "express";
import { and, eq, isNull, type SQL } from "drizzle-orm";
import { companyMemberships, issueComments, issueExternalShares, issues, projectPartnerShares, type Db } from "@paperclipai/db";
import type { ProjectPartnerShareRole } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { issueReadableWithoutGrantsSqlCondition } from "./authorization.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { activePartnerLink } from "./partner-links.js";
import { partnerSharedProjectsEnabled } from "./partner-shared-projects-switch.js";
import { hostProject, projectShareable, type ProjectPartnerShareRow } from "./project-partner-shares.js";

/**
 * The partner access rule (M4 stage 3, PAR-16431; plan PAR-16416 5.2). The only
 * place that decides whether a partner caller may read a shared project, and
 * the one predicate every partner task and comment query applies. Nothing here
 * is cached: every request reads the switch, the membership, the share, the
 * Partners link and the project again. The general `authorizationService` is
 * not involved and can never answer "allowed" for a partner.
 */

export type PartnerShareNeed = "read" | "comment" | "create";

export interface PartnerShareGrant {
  share: ProjectPartnerShareRow;
  /** The caller's own company (the path's `companyId`). */
  partnerCompanyId: string;
  hostCompanyId: string;
  projectId: string;
  /** The share role, capped at `viewer` for a caller whose own company role is `viewer`. */
  role: ProjectPartnerShareRole;
  userId: string;
}

export interface PartnerAccessOptions {
  /** The instance switch; a throwing read is off. Tests pass their own. */
  enabled?: () => boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Refusal = "switch" | "bad_id" | "caller" | "membership" | "share" | "link" | "project" | "role" | "error";

function refuse(reason: Refusal, partnerCompanyId: unknown, shareId: unknown): null {
  // The reason stays in the server log; every caller gets the same 404 body.
  logger.info({ reason, partnerCompanyId, shareId }, "partner shared project refused");
  return null;
}

function switchOn(opts: PartnerAccessOptions): boolean {
  try {
    return (opts.enabled ?? (() => partnerSharedProjectsEnabled()))() === true;
  } catch {
    return false;
  }
}

/**
 * Plan 5.2 steps 1-6. Returns the grant, or null for every refusal, whatever
 * the reason; the route answers null with the one 404 of plan 5.2.
 * People only (stage 3): a signed-in person (session or board key) with an
 * active, unrestricted membership of `partnerCompanyId`.
 */
export async function resolvePartnerShare(
  db: Db,
  actor: Request["actor"],
  partnerCompanyId: unknown,
  shareId: unknown,
  need: PartnerShareNeed,
  opts: PartnerAccessOptions = {},
): Promise<PartnerShareGrant | null> {
  // 1. The switch.
  if (!switchOn(opts)) return refuse("switch", partnerCompanyId, shareId);
  if (typeof partnerCompanyId !== "string" || !UUID.test(partnerCompanyId) || typeof shareId !== "string" || !UUID.test(shareId)) {
    return refuse("bad_id", partnerCompanyId, shareId);
  }
  try {
    // 2. A signed-in person of the partner company. Local implicit board, MCP OAuth, cloud actors and
    // every agent credential (key, run JWT, acting for a person) are refused here.
    if (actor?.type !== "board" || !actor.userId || (actor.source !== "session" && actor.source !== "board_key")) {
      return refuse("caller", partnerCompanyId, shareId);
    }
    if (!(actor.companyIds ?? []).includes(partnerCompanyId) || actor.memberRestrictedCompanyIds?.includes(partnerCompanyId)) {
      return refuse("membership", partnerCompanyId, shareId);
    }
    // The stored row, not the actor's copy: a restricted member is refused in `report` and `off` mode too.
    const [membership] = await db
      .select({ status: companyMemberships.status, role: companyMemberships.membershipRole, restricted: companyMemberships.restricted })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, partnerCompanyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, actor.userId),
      ));
    if (!membership || membership.status !== "active" || membership.restricted) return refuse("membership", partnerCompanyId, shareId);

    // 3. An active share of this id with this partner company.
    const [share] = await db
      .select()
      .from(projectPartnerShares)
      .where(and(
        eq(projectPartnerShares.id, shareId),
        eq(projectPartnerShares.partnerCompanyId, partnerCompanyId),
        eq(projectPartnerShares.status, "active"),
      ));
    if (!share || share.companyId === partnerCompanyId) return refuse("share", partnerCompanyId, shareId);

    // 4. The Partners link the share was made on is still the active one (plugin on for both companies).
    const link = await activePartnerLink(db, share.companyId, partnerCompanyId);
    if (!link || link.linkId !== share.partnerLinkId) return refuse("link", partnerCompanyId, shareId);

    // 5. The project is in the host company, open, not archived.
    if (!projectShareable(await hostProject(db, share.companyId, share.projectId))) return refuse("project", partnerCompanyId, shareId);

    // 6. The role allows `need`; a partner member whose own role is `viewer` is capped at `viewer`.
    const role: ProjectPartnerShareRole = membership.role === "viewer" ? "viewer" : share.role;
    if (need === "create" && role !== "collaborator") return refuse("role", partnerCompanyId, shareId);

    return { share, partnerCompanyId, hostCompanyId: share.companyId, projectId: share.projectId, role, userId: actor.userId };
  } catch (err) {
    logger.warn({ err, partnerCompanyId, shareId }, "partner shared project access unreadable; refusing");
    return refuse("error", partnerCompanyId, shareId);
  }
}

/** The join of a task to its mark. Every partner query selects from the unaliased `issues` table. */
export function partnerTaskJoin(): SQL {
  return and(eq(issues.id, issueExternalShares.issueId), eq(issues.companyId, issueExternalShares.companyId))!;
}

/**
 * The partner task predicate (plan 5.2), over `issue_external_shares` joined to
 * `issues` by `partnerTaskJoin()`: marked in this project and still in it,
 * shared, open, not a chat, not hidden or harness, and readable by a host
 * member with no grants (whatever `PAPERCLIP_ISSUE_PRIVACY_MODE` says).
 */
export function partnerTaskCondition(grant: Pick<PartnerShareGrant, "hostCompanyId" | "projectId">): SQL {
  return and(
    eq(issueExternalShares.companyId, grant.hostCompanyId),
    eq(issueExternalShares.projectId, grant.projectId),
    eq(issues.companyId, grant.hostCompanyId),
    eq(issues.projectId, issueExternalShares.projectId),
    eq(issues.externalVisibility, "shared"),
    eq(issues.visibility, "open"),
    isNull(issues.conversationAgentId),
    visibleIssueCondition(),
    issueReadableWithoutGrantsSqlCondition(),
  )!;
}

/** Comments add (plan 5.2): marked shared in the task's marked project, not deleted. */
export function partnerCommentCondition(grant: Pick<PartnerShareGrant, "hostCompanyId" | "projectId">): SQL {
  return and(
    partnerTaskCondition(grant),
    eq(issueComments.companyId, grant.hostCompanyId),
    eq(issueComments.visibility, "shared"),
    eq(issueComments.externalSharedProjectId, issueExternalShares.projectId),
    isNull(issueComments.deletedAt),
  )!;
}

import { and, asc, count, eq, inArray, isNull } from "drizzle-orm";
import { companies, issueComments, issueExternalShares, issues, projectPartnerShares, projects, type Db } from "@paperclipai/db";
import type {
  ProjectPartnerShare,
  ProjectPartnerShareRole,
  ProjectPartnerSharesOverview,
  SharedProjectInvite,
} from "@paperclipai/shared";
import { activePartnerCompanies, activePartnerLink, activePartnerLinks } from "./partner-links.js";

/**
 * Share lifecycle of a project with a linked partner company (M4 stage 1,
 * PAR-16428; plan PAR-16416 5.3 and 5.4). Who may call is decided by the
 * route; this module owns the rows. Every state change is one conditional
 * `UPDATE ... WHERE status = ...` whose returned row is the proof it happened,
 * so a double accept, or an accept that races a revoke, changes one row.
 * `partner_link_id` comes from the link reader, never from a request.
 */

export type ProjectPartnerShareRow = typeof projectPartnerShares.$inferSelect;
type HostProject = Pick<typeof projects.$inferSelect, "id" | "name" | "visibility" | "archivedAt" | "personalOwnerUserId">;

const LIVE = ["pending", "active"] as const;

/** The project when it belongs to `companyId`, else null. */
export async function hostProject(db: Db, companyId: string, projectId: string): Promise<HostProject | null> {
  const [row] = await db
    .select({
      id: projects.id,
      name: projects.name,
      visibility: projects.visibility,
      archivedAt: projects.archivedAt,
      personalOwnerUserId: projects.personalOwnerUserId,
    })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)));
  return row ?? null;
}

/** Only an open, unarchived, non-personal project may be shared or accepted. */
export function projectShareable(project: HostProject | null): project is HostProject {
  return Boolean(project && project.visibility === "open" && !project.archivedAt && !project.personalOwnerUserId);
}

function hostShareBody(row: ProjectPartnerShareRow, partnerCompanyName: string | null, linkActive: boolean): ProjectPartnerShare {
  return {
    id: row.id,
    projectId: row.projectId,
    partnerCompanyId: row.partnerCompanyId,
    partnerCompanyName,
    role: row.role,
    status: row.status,
    linkActive,
    invitedAt: row.createdAt.toISOString(),
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

/** One share for the host, with the partner's name and whether its link still holds. */
export async function hostShareView(db: Db, row: ProjectPartnerShareRow): Promise<ProjectPartnerShare> {
  const [company] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, row.partnerCompanyId));
  const link = await activePartnerLink(db, row.companyId, row.partnerCompanyId);
  return hostShareBody(row, company?.name ?? null, link?.linkId === row.partnerLinkId);
}

/** Shares of a host project, the partners it could still be shared with, and what is already marked shared. */
export async function projectPartnerSharesOverview(db: Db, companyId: string, projectId: string): Promise<ProjectPartnerSharesOverview> {
  const rows = await db
    .select({ share: projectPartnerShares, name: companies.name })
    .from(projectPartnerShares)
    .leftJoin(companies, eq(companies.id, projectPartnerShares.partnerCompanyId))
    .where(and(eq(projectPartnerShares.companyId, companyId), eq(projectPartnerShares.projectId, projectId)))
    .orderBy(asc(projectPartnerShares.createdAt));
  const links = await activePartnerLinks(db, companyId, rows.map((row) => row.share.partnerCompanyId));
  const live = new Map(links.map((link) => [link.partnerCompanyId, link.linkId]));
  const taken = new Set(rows.filter((row) => row.share.status !== "revoked").map((row) => row.share.partnerCompanyId));
  const candidates = (await activePartnerCompanies(db, companyId))
    .filter((partner) => !taken.has(partner.companyId))
    .map((partner) => ({ companyId: partner.companyId, name: partner.name }));
  const [tasks] = await db
    .select({ n: count() })
    .from(issueExternalShares)
    .innerJoin(issues, and(eq(issues.id, issueExternalShares.issueId), eq(issues.companyId, issueExternalShares.companyId)))
    .where(
      and(
        eq(issueExternalShares.companyId, companyId),
        eq(issueExternalShares.projectId, projectId),
        eq(issues.projectId, projectId),
        eq(issues.externalVisibility, "shared"),
      ),
    );
  const [comments] = await db
    .select({ n: count() })
    .from(issueComments)
    .innerJoin(issues, and(eq(issues.id, issueComments.issueId), eq(issues.companyId, issueComments.companyId)))
    .where(
      and(
        eq(issueComments.companyId, companyId),
        eq(issueComments.visibility, "shared"),
        eq(issueComments.externalSharedProjectId, projectId),
        eq(issues.projectId, projectId),
        isNull(issueComments.deletedAt),
      ),
    );
  return {
    shares: rows.map(({ share, name }) => hostShareBody(share, name ?? null, live.get(share.partnerCompanyId) === share.partnerLinkId)),
    candidates,
    markedShared: { tasks: Number(tasks?.n ?? 0), comments: Number(comments?.n ?? 0) },
  };
}

/**
 * Invite: a `pending` row on the current active link. A revoked or declined
 * share is re-invited in place; a pending or active one answers `"exists"`.
 * Null when there is no active link (self-share included).
 */
export async function inviteProjectPartner(
  db: Db,
  input: { companyId: string; projectId: string; partnerCompanyId: string; role: ProjectPartnerShareRole; userId: string },
): Promise<ProjectPartnerShareRow | "exists" | null> {
  if (input.partnerCompanyId === input.companyId) return null;
  const link = await activePartnerLink(db, input.companyId, input.partnerCompanyId);
  if (!link) return null;
  const now = new Date();
  const fresh = {
    partnerLinkId: link.linkId,
    role: input.role,
    status: "pending" as const,
    invitedByUserId: input.userId,
    acceptedByUserId: null,
    acceptedAt: null,
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const [row] = await db
    .insert(projectPartnerShares)
    .values({ companyId: input.companyId, projectId: input.projectId, partnerCompanyId: input.partnerCompanyId, ...fresh })
    .onConflictDoUpdate({
      target: [projectPartnerShares.projectId, projectPartnerShares.partnerCompanyId],
      set: fresh,
      setWhere: and(eq(projectPartnerShares.status, "revoked"), eq(projectPartnerShares.companyId, input.companyId)),
    })
    .returning();
  return row ?? "exists";
}

/** Host: change the role of a pending or active share. */
export async function setProjectPartnerShareRole(
  db: Db,
  key: { companyId: string; projectId: string; shareId: string },
  role: ProjectPartnerShareRole,
): Promise<ProjectPartnerShareRow | null> {
  const [row] = await db
    .update(projectPartnerShares)
    .set({ role, updatedAt: new Date() })
    .where(
      and(
        eq(projectPartnerShares.id, key.shareId),
        eq(projectPartnerShares.companyId, key.companyId),
        eq(projectPartnerShares.projectId, key.projectId),
        inArray(projectPartnerShares.status, [...LIVE]),
      ),
    )
    .returning();
  return row ?? null;
}

/** Host: revoke a pending or active share. */
export async function revokeProjectPartnerShare(
  db: Db,
  key: { companyId: string; projectId: string; shareId: string },
): Promise<ProjectPartnerShareRow | null> {
  const now = new Date();
  const [row] = await db
    .update(projectPartnerShares)
    .set({ status: "revoked", revokedAt: now, updatedAt: now })
    .where(
      and(
        eq(projectPartnerShares.id, key.shareId),
        eq(projectPartnerShares.companyId, key.companyId),
        eq(projectPartnerShares.projectId, key.projectId),
        inArray(projectPartnerShares.status, [...LIVE]),
      ),
    )
    .returning();
  return row ?? null;
}

/**
 * Partner: accept a pending share. Re-checks that the project may still be
 * shared and that the share's link is the active one; the update itself only
 * matches a `pending` row on that link, so of two racing accepts (or an accept
 * racing a revoke) one changes the row and the other gets null.
 */
export async function acceptProjectPartnerShare(
  db: Db,
  input: { partnerCompanyId: string; shareId: string; userId: string },
): Promise<ProjectPartnerShareRow | null> {
  const [share] = await db
    .select()
    .from(projectPartnerShares)
    .where(
      and(
        eq(projectPartnerShares.id, input.shareId),
        eq(projectPartnerShares.partnerCompanyId, input.partnerCompanyId),
        eq(projectPartnerShares.status, "pending"),
      ),
    );
  if (!share || share.companyId === input.partnerCompanyId) return null;
  if (!projectShareable(await hostProject(db, share.companyId, share.projectId))) return null;
  const link = await activePartnerLink(db, input.partnerCompanyId, share.companyId);
  if (!link || link.linkId !== share.partnerLinkId) return null;
  const now = new Date();
  const [row] = await db
    .update(projectPartnerShares)
    .set({ status: "active", acceptedByUserId: input.userId, acceptedAt: now, updatedAt: now })
    .where(
      and(
        eq(projectPartnerShares.id, share.id),
        eq(projectPartnerShares.partnerCompanyId, input.partnerCompanyId),
        eq(projectPartnerShares.partnerLinkId, link.linkId),
        eq(projectPartnerShares.status, "pending"),
      ),
    )
    .returning();
  return row ?? null;
}

/** Partner: decline a pending share (`decline`) or leave an active one (`leave`). Stored as `revoked` (plan Q10). */
export async function endProjectPartnerShare(
  db: Db,
  input: { partnerCompanyId: string; shareId: string; from: "pending" | "active" },
): Promise<ProjectPartnerShareRow | null> {
  const now = new Date();
  const [row] = await db
    .update(projectPartnerShares)
    .set({ status: "revoked", revokedAt: now, updatedAt: now })
    .where(
      and(
        eq(projectPartnerShares.id, input.shareId),
        eq(projectPartnerShares.partnerCompanyId, input.partnerCompanyId),
        eq(projectPartnerShares.status, input.from),
      ),
    )
    .returning();
  return row ?? null;
}

/**
 * Partner: shares of other companies' projects with `companyId` whose link is
 * still active and whose project may still be shared. Pending invites only for
 * `includePending` (owner or admin, who can act on them).
 */
export async function listSharedProjects(
  db: Db,
  companyId: string,
  opts: { includePending: boolean; capAtViewer: boolean },
): Promise<SharedProjectInvite[]> {
  const rows = await db
    .select({ share: projectPartnerShares, project: projects, hostName: companies.name })
    .from(projectPartnerShares)
    .innerJoin(projects, and(eq(projects.id, projectPartnerShares.projectId), eq(projects.companyId, projectPartnerShares.companyId)))
    .innerJoin(companies, eq(companies.id, projectPartnerShares.companyId))
    .where(
      and(
        eq(projectPartnerShares.partnerCompanyId, companyId),
        inArray(projectPartnerShares.status, opts.includePending ? [...LIVE] : ["active"]),
      ),
    )
    .orderBy(asc(projectPartnerShares.createdAt));
  const eligible = rows.filter(({ share, project }) => share.companyId !== companyId && projectShareable(project));
  if (eligible.length === 0) return [];
  const links = await activePartnerLinks(db, companyId, [...new Set(eligible.map(({ share }) => share.companyId))]);
  const live = new Map(links.map((link) => [link.partnerCompanyId, link.linkId]));
  return eligible
    .filter(({ share }) => live.get(share.companyId) === share.partnerLinkId)
    .map(({ share, project, hostName }) => ({
      shareId: share.id,
      status: share.status as SharedProjectInvite["status"],
      partnerRole: opts.capAtViewer ? "viewer" : share.role,
      projectName: project.name,
      sharedFromCompanyName: hostName,
      invitedAt: share.createdAt.toISOString(),
    }));
}

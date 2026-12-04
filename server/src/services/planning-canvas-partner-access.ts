import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { companies, planningCanvasPartnerShares, planningCanvases, type Db } from "@paperclipai/db";
import type {
  ActorCompanyMembership,
  PlanningCanvasNodeFields,
  PlanningCanvasPartnerAccess,
  PlanningCanvasPartnerShare,
  PlanningCanvasSharedWithUs,
} from "@paperclipai/shared";
import type { AuthorizationActor } from "./authorization.js";
import { memberRestrictionForMembership } from "./member-restriction/actor-memberships.js";
import { memberRestrictionResolver } from "./member-restriction/resolver.js";
import { activePartnerCompanies, activePartnerLink, activePartnerLinks } from "./partner-links.js";

/**
 * Partner access to Canvases (M5, PAR-16414, epic PAR-16409).
 *
 * A person of a linked partner company reaches a board of another company
 * only through a live row of `planning_canvas_partner_shares` whose Partners
 * plugin link is still active, checked on every call. Rules:
 * - signed-in people only (`board` actors, not local implicit); agents of the
 *   partner company never get partner access in this milestone;
 * - an active, unrestricted membership of the partner company; a `viewer`
 *   there is capped at `view`;
 * - never on an archived board;
 * - only routes that opt in (`planningCanvasForRequest(..., { partner: true })`)
 *   accept it; every other canvas route stays the unknown-id 404.
 * What a partner reads is redacted by `redactPlanningCanvasItemForPartner`.
 */

type BoardRow = typeof planningCanvases.$inferSelect;
type ShareRow = typeof planningCanvasPartnerShares.$inferSelect;
export type PlanningCanvasPartnerBoard = Pick<BoardRow, "id" | "companyId" | "archivedAt">;

export interface PlanningCanvasPartnerGrant {
  level: PlanningCanvasPartnerAccess;
  partnerCompanyId: string;
}

const RANK: Record<PlanningCanvasPartnerAccess, number> = { view: 1, comment: 2, edit: 3 };

/** The caller's active memberships outside `hostCompanyId`, for a signed-in person; else none. */
function partnerMemberships(actor: AuthorizationActor, hostCompanyId: string): ActorCompanyMembership[] {
  if (actor.type !== "board" || !actor.userId || actor.source === "local_implicit") return [];
  return ((actor.memberships ?? []) as ActorCompanyMembership[]).filter(
    (m) => m.companyId !== hostCompanyId && m.status === "active",
  );
}

/** The partner level of `actor` on `board`, or null (no access). */
export async function planningCanvasPartnerLevel(
  db: Db,
  actor: AuthorizationActor,
  board: PlanningCanvasPartnerBoard,
): Promise<PlanningCanvasPartnerGrant | null> {
  if (board.archivedAt) return null;
  const memberships = partnerMemberships(actor, board.companyId);
  if (memberships.length === 0 || actor.type !== "board" || !actor.userId) return null;
  const shares = await db
    .select()
    .from(planningCanvasPartnerShares)
    .where(
      and(
        eq(planningCanvasPartnerShares.boardId, board.id),
        eq(planningCanvasPartnerShares.companyId, board.companyId),
        eq(planningCanvasPartnerShares.status, "active"),
        inArray(planningCanvasPartnerShares.partnerCompanyId, memberships.map((m) => m.companyId)),
      ),
    );
  if (shares.length === 0) return null;
  const links = await activePartnerLinks(db, board.companyId, shares.map((share) => share.partnerCompanyId));
  const linkOf = new Map(links.map((link) => [link.partnerCompanyId, link.linkId]));
  const resolveRestriction = memberRestrictionResolver(db);
  let best: PlanningCanvasPartnerGrant | null = null;
  for (const share of shares) {
    if (linkOf.get(share.partnerCompanyId) !== share.partnerLinkId) continue;
    const membership = memberships.find((m) => m.companyId === share.partnerCompanyId)!;
    const restriction = await memberRestrictionForMembership(resolveRestriction, actor.userId, share.partnerCompanyId, membership);
    if (restriction.restricted) continue;
    const level: PlanningCanvasPartnerAccess = membership.membershipRole === "viewer" ? "view" : share.access;
    if (!best || RANK[level] > RANK[best.level]) best = { level, partnerCompanyId: share.partnerCompanyId };
  }
  return best;
}

const REF_KINDS = new Set(["issue", "agent", "project", "goal"]);

/**
 * One item as a partner may read it. Kept: geometry, people's own text
 * (stickies, notes, shapes, markdown, typed tables, web links), connectors and
 * strokes. Removed: titles and content of entity cards (refs are hidden by
 * the hydrator too), issue links, issue queries behind kanban and timeline
 * nodes, connector-fed table rows and their source, plugin card props (CRM,
 * finance), and the host's agent ids.
 */
export function redactPlanningCanvasItemForPartner<T extends { itemType: string; kind?: string | null; data: unknown; updatedByAgentId?: string | null }>(
  row: T,
): T {
  const out = { ...row, updatedByAgentId: null } as T;
  if (row.itemType !== "node") return out;
  const node = { ...(row.data as PlanningCanvasNodeFields) } as PlanningCanvasNodeFields & Record<string, unknown>;
  delete node.links;
  delete node.noteId;
  const typed = node.data as unknown as Record<string, unknown> | undefined;
  if (REF_KINDS.has(node.kind)) {
    node.title = "";
    node.content = "";
  } else if (node.kind === "embed" && typed) {
    node.data = { plugin: typed.plugin, type: typed.type, props: {}, redacted: true } as never;
  } else if ((node.kind === "kanban" || node.kind === "timeline") && typed) {
    node.data = { redacted: true } as never;
  } else if (node.kind === "table" && typed && typed.source) {
    node.data = { columns: typed.columns ?? [], rows: [], redacted: true } as never;
  }
  return { ...out, data: node } as T;
}

function shareBody(row: ShareRow, name: string | null, linkActive: boolean): PlanningCanvasPartnerShare {
  return {
    id: row.id,
    boardId: row.boardId,
    partnerCompanyId: row.partnerCompanyId,
    partnerCompanyName: name,
    access: row.access,
    status: row.status,
    linkActive,
    sharedByUserId: row.sharedByUserId ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Shares of a board (active and revoked) and the linked partners it could be shared with. */
export async function listPlanningCanvasPartnerShares(db: Db, board: Pick<BoardRow, "id" | "companyId">) {
  const rows = await db
    .select({ share: planningCanvasPartnerShares, name: companies.name })
    .from(planningCanvasPartnerShares)
    .leftJoin(companies, eq(companies.id, planningCanvasPartnerShares.partnerCompanyId))
    .where(and(eq(planningCanvasPartnerShares.boardId, board.id), eq(planningCanvasPartnerShares.companyId, board.companyId)))
    .orderBy(desc(planningCanvasPartnerShares.createdAt));
  const candidates = await activePartnerCompanies(db, board.companyId);
  const live = new Map(candidates.map((c) => [c.companyId, c.linkId]));
  return {
    shares: rows.map(({ share, name }) => shareBody(share, name ?? null, live.get(share.partnerCompanyId) === share.partnerLinkId)),
    candidates: candidates.map(({ companyId, name }) => ({ companyId, name })),
  };
}

export class PlanningCanvasPartnerLinkMissing extends Error {}

/** Creates or updates (and re-activates) the share; needs an active link now. */
export async function putPlanningCanvasPartnerShare(
  db: Db,
  board: Pick<BoardRow, "id" | "companyId">,
  input: { partnerCompanyId: string; access: PlanningCanvasPartnerAccess; userId: string },
) {
  const link = await activePartnerLink(db, board.companyId, input.partnerCompanyId);
  if (!link) throw new PlanningCanvasPartnerLinkMissing();
  const now = new Date();
  const [row] = await db
    .insert(planningCanvasPartnerShares)
    .values({
      companyId: board.companyId,
      boardId: board.id,
      partnerCompanyId: input.partnerCompanyId,
      partnerLinkId: link.linkId,
      access: input.access,
      status: "active",
      sharedByUserId: input.userId,
    })
    .onConflictDoUpdate({
      target: [planningCanvasPartnerShares.boardId, planningCanvasPartnerShares.partnerCompanyId],
      set: { partnerLinkId: link.linkId, access: input.access, status: "active", sharedByUserId: input.userId, updatedAt: now },
    })
    .returning();
  const [company] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, input.partnerCompanyId));
  return shareBody(row!, company?.name ?? null, true);
}

/** The current share row of a board with a partner, or null. */
export async function planningCanvasPartnerShareOf(db: Db, board: Pick<BoardRow, "id" | "companyId">, partnerCompanyId: string) {
  const [row] = await db
    .select()
    .from(planningCanvasPartnerShares)
    .where(
      and(
        eq(planningCanvasPartnerShares.boardId, board.id),
        eq(planningCanvasPartnerShares.companyId, board.companyId),
        eq(planningCanvasPartnerShares.partnerCompanyId, partnerCompanyId),
      ),
    );
  return row ?? null;
}

/** Revokes an active share; null when there is none. */
export async function revokePlanningCanvasPartnerShare(db: Db, board: Pick<BoardRow, "id" | "companyId">, partnerCompanyId: string) {
  const [row] = await db
    .update(planningCanvasPartnerShares)
    .set({ status: "revoked", updatedAt: new Date() })
    .where(
      and(
        eq(planningCanvasPartnerShares.boardId, board.id),
        eq(planningCanvasPartnerShares.companyId, board.companyId),
        eq(planningCanvasPartnerShares.partnerCompanyId, partnerCompanyId),
        eq(planningCanvasPartnerShares.status, "active"),
      ),
    )
    .returning();
  return row ?? null;
}

/**
 * Boards other companies shared with `companyId`, for a signed-in, active,
 * unrestricted member of it. Only shares whose link is active; never archived boards.
 */
export async function listPlanningCanvasesSharedWithUs(
  db: Db,
  actor: AuthorizationActor,
  companyId: string,
): Promise<PlanningCanvasSharedWithUs[]> {
  if (actor.type !== "board" || !actor.userId || actor.source === "local_implicit") return [];
  const membership = ((actor.memberships ?? []) as ActorCompanyMembership[]).find(
    (m) => m.companyId === companyId && m.status === "active",
  );
  if (!membership) return [];
  const restriction = await memberRestrictionForMembership(memberRestrictionResolver(db), actor.userId, companyId, membership);
  if (restriction.restricted) return [];
  const rows = await db
    .select({ share: planningCanvasPartnerShares, board: planningCanvases, hostName: companies.name })
    .from(planningCanvasPartnerShares)
    .innerJoin(
      planningCanvases,
      and(eq(planningCanvases.id, planningCanvasPartnerShares.boardId), eq(planningCanvases.companyId, planningCanvasPartnerShares.companyId)),
    )
    .innerJoin(companies, eq(companies.id, planningCanvasPartnerShares.companyId))
    .where(
      and(
        eq(planningCanvasPartnerShares.partnerCompanyId, companyId),
        eq(planningCanvasPartnerShares.status, "active"),
        isNull(planningCanvases.archivedAt),
        sql`${planningCanvasPartnerShares.companyId} <> ${companyId}`,
      ),
    )
    .orderBy(desc(planningCanvases.updatedAt));
  if (rows.length === 0) return [];
  const links = await activePartnerLinks(db, companyId, [...new Set(rows.map((row) => row.share.companyId))]);
  const linkOf = new Map(links.map((link) => [link.partnerCompanyId, link.linkId]));
  return rows
    .filter(({ share }) => linkOf.get(share.companyId) === share.partnerLinkId)
    .map(({ share, board, hostName }) => ({
      id: board.id,
      companyId: board.companyId,
      companyName: hostName,
      title: board.title,
      description: board.description ?? "",
      access: (membership.membershipRole === "viewer" ? "view" : share.access) as PlanningCanvasPartnerAccess,
      updatedAt: board.updatedAt.toISOString(),
      sharedAt: share.createdAt.toISOString(),
    }));
}

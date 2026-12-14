import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { companies, planningCanvasPartnerShares, planningCanvases, type Db } from "@paperclipai/db";
import type {
  ActorCompanyMembership,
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

/** `file` and `chart` are not listed: a partner or guest gets `{ redacted: true }` for them (file names can leak client names). */
/** Node kinds whose title and content a person writes; a partner reads them as they are. */
const PEOPLE_TEXT_KINDS = new Set(["sticky", "note", "frame", "shape", "text", "markdown", "weblink", "table"]);
/** Of those, the kinds whose typed `data` is people's own content too (a table only without a connector `source`). */
const PEOPLE_DATA_KINDS = new Set(["markdown", "weblink", "table"]);
const GEOMETRY = ["x", "y", "width", "height", "zIndex", "color"] as const;

function pick(from: Record<string, unknown>, keys: readonly string[]) {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (from[key] !== undefined) out[key] = from[key];
  return out;
}

function redactNode(data: Record<string, unknown>) {
  const kind = typeof data.kind === "string" ? data.kind : "";
  const typed = data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>) : undefined;
  const node: Record<string, unknown> = { kind, ...pick(data, GEOMETRY), title: "", content: "" };
  if (!PEOPLE_TEXT_KINDS.has(kind) || (kind === "table" && typed?.source !== undefined)) {
    // Entity cards, plugin cards, issue queries, connector-fed tables and every
    // kind this build does not know: nothing but the shape and a marker.
    if (kind === "table") node.data = { columns: Array.isArray(typed?.columns) ? typed!.columns : [], rows: [], redacted: true };
    else node.data = { redacted: true };
    return node;
  }
  node.title = typeof data.title === "string" ? data.title : "";
  node.content = typeof data.content === "string" ? data.content : "";
  if (kind === "shape" && data.shape !== undefined) node.shape = data.shape;
  if (PEOPLE_DATA_KINDS.has(kind) && typed) {
    node.data =
      kind === "markdown" ? pick(typed, ["markdown"]) : kind === "weblink" ? pick(typed, ["url", "preview"]) : pick(typed, ["columns", "rows"]);
  }
  return node;
}

/**
 * One item as a partner may read it. An allowlist: a node keeps its shape
 * and, only for the kinds people write (sticky, note, frame, shape, text,
 * markdown, web link, and a table without a connector `source`), its title,
 * content and typed data. Every other kind, a kind this build does not know
 * included, keeps only its shape and `{ redacted: true }`. Refs, issue links,
 * note ids, legacy ids and the host's user and agent ids are never sent.
 * Connectors keep their ends, label and style; strokes their points and color.
 */
export function redactPlanningCanvasItemForPartner<
  T extends { itemType: string; kind?: string | null; data: unknown; updatedByAgentId?: string | null; updatedByUserId?: string | null },
>(row: T): T {
  const data = row.data && typeof row.data === "object" ? (row.data as Record<string, unknown>) : {};
  let safe: Record<string, unknown>;
  if (row.itemType === "node") safe = redactNode(data);
  else if (row.itemType === "connector") safe = pick(data, ["fromKey", "toKey", "label", "color", "dashed"]);
  else if (row.itemType === "stroke") safe = pick(data, ["points", "color"]);
  else safe = { redacted: true };
  return { ...row, data: safe, updatedByAgentId: null, updatedByUserId: null } as T;
}

/** Whether a partner reads this item's content, not only its shape (the same allowlist as the redaction). */
export function planningCanvasPartnerReadsContent(row: { itemType: string; data: unknown }) {
  if (row.itemType !== "node") return row.itemType === "connector" || row.itemType === "stroke";
  const data = row.data && typeof row.data === "object" ? (row.data as Record<string, unknown>) : {};
  const kind = typeof data.kind === "string" ? data.kind : "";
  const typed = data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>) : undefined;
  return PEOPLE_TEXT_KINDS.has(kind) && !(kind === "table" && typed?.source !== undefined);
}

/** The 403 code of a partner op the server refuses (M5b, PAR-16424). */
export const PLANNING_CANVAS_PARTNER_OP_REFUSED = "PLANNING_CANVAS_PARTNER_OP_REFUSED";
export type PlanningCanvasPartnerOpRefusal =
  | "kind_not_allowed"
  | "source_not_allowed"
  | "ref_not_allowed"
  | "links_not_allowed"
  | "hidden_item";

/** What a partner may change on an item it reads only as a shape: where it sits and its color. */
const PARTNER_SHAPE_FIELDS = new Set(["x", "y", "width", "height", "zIndex", "color"]);

function partnerFieldRefusal(fields: Record<string, unknown>): PlanningCanvasPartnerOpRefusal | null {
  // `ref`, `noteId` and `legacyId` point at host entities; `links` at host issues.
  if (fields.ref !== undefined || (fields.noteId !== undefined && fields.noteId !== null) || fields.legacyId !== undefined) {
    return "ref_not_allowed";
  }
  if (fields.links !== undefined) return "links_not_allowed";
  if (fields.kind !== undefined && !PEOPLE_TEXT_KINDS.has(String(fields.kind))) return "kind_not_allowed";
  const typed = fields.data && typeof fields.data === "object" ? (fields.data as Record<string, unknown>) : undefined;
  if (typed?.source !== undefined) return "source_not_allowed";
  return null;
}

/**
 * Why a partner may not send `op`, or null. A partner writes only what
 * people write (the kinds it reads in full): no `embed`, entity, query or
 * other kind, no table connector `source`, no `ref`, note or issue `links`.
 * On an item it reads only as a shape (`planningCanvasPartnerReadsContent`)
 * it may move, resize, recolor, delete and restore, never change content.
 * `current` is the stored row of the op's key, when there is one.
 */
export function planningCanvasPartnerOpRefusal(
  op: { op: string; key?: string; item?: Record<string, unknown>; set?: Record<string, unknown> },
  current: { itemType: string; data: unknown } | undefined,
): PlanningCanvasPartnerOpRefusal | null {
  if (op.op === "add") {
    const item = op.item ?? {};
    return item.itemType === "node" ? partnerFieldRefusal(item) : item.legacyId !== undefined ? "ref_not_allowed" : null;
  }
  if (op.op === "delete" || op.op === "restore") return null;
  if (op.op === "update") {
    const set = op.set ?? {};
    const refusal = partnerFieldRefusal(set);
    if (refusal) return refusal;
    if (current && !planningCanvasPartnerReadsContent(current) && Object.keys(set).some((field) => !PARTNER_SHAPE_FIELDS.has(field))) {
      return "hidden_item";
    }
    return null;
  }
  // Table cell ops change content.
  return current && !planningCanvasPartnerReadsContent(current) ? "hidden_item" : null;
}

/**
 * One board comment as a partner may read it: the text and thread shape.
 * No host user or agent ids (only the reader's own), no linked issue, no
 * mention states.
 */
export function redactPlanningCanvasCommentForPartner<
  T extends {
    authorUserId: string | null;
    authorAgentId: string | null;
    linkedIssueId: string | null;
    mentionState: Record<string, unknown>;
    resolvedByUserId: string | null;
  },
>(comment: T, readerUserId: string | null): T {
  const own = (id: string | null) => (id !== null && id === readerUserId ? id : null);
  return {
    ...comment,
    authorUserId: own(comment.authorUserId),
    authorAgentId: null,
    linkedIssueId: null,
    mentionState: {},
    resolvedByUserId: own(comment.resolvedByUserId),
  };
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

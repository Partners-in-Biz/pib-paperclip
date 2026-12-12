import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  companies,
  planningCanvasInviteLinks,
  planningCanvasSessionAttendees,
  planningCanvasSessionRecordings,
  planningCanvasSessions,
  planningCanvases,
  type Db,
} from "@paperclipai/db";
import type {
  CreatePlanningCanvasInviteLink,
  LinkPlanningCanvasAttendeeCrm,
  PlanningCanvasGuestInvitePreview,
  PlanningCanvasIceServer,
  PlanningCanvasInviteLink,
  PlanningCanvasInviteLinkCreated,
  PlanningCanvasPartnerAccess,
  PlanningCanvasSession,
  PlanningCanvasSessionAttendee,
  PlanningCanvasSessionRecording,
} from "@paperclipai/shared";

const DEFAULT_STUN_SERVERS: PlanningCanvasIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
];

export function hashCanvasToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function generateCanvasToken(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * Returns WebRTC ICE server configuration (default STUN + optional operator TURN
 * via PAPERCLIP_WEBRTC_ICE_SERVERS_JSON or PAPERCLIP_TURN_URL/USERNAME/CREDENTIAL).
 */
export function getPlanningCanvasIceServers(env: NodeJS.ProcessEnv = process.env): PlanningCanvasIceServer[] {
  const rawJson = env.PAPERCLIP_WEBRTC_ICE_SERVERS_JSON?.trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter(
          (entry): entry is PlanningCanvasIceServer =>
            typeof entry === "object" &&
            entry !== null &&
            (typeof entry.urls === "string" || (Array.isArray(entry.urls) && entry.urls.every((u: unknown) => typeof u === "string"))),
        );
      }
    } catch {
      // Fall back to default STUN + TURN env vars if malformed.
    }
  }
  const servers: PlanningCanvasIceServer[] = [...DEFAULT_STUN_SERVERS];
  const turnUrl = env.PAPERCLIP_TURN_URL?.trim();
  if (turnUrl) {
    const turn: PlanningCanvasIceServer = { urls: turnUrl.includes(",") ? turnUrl.split(",").map((s) => s.trim()).filter(Boolean) : turnUrl };
    if (env.PAPERCLIP_TURN_USERNAME) turn.username = env.PAPERCLIP_TURN_USERNAME;
    if (env.PAPERCLIP_TURN_CREDENTIAL) turn.credential = env.PAPERCLIP_TURN_CREDENTIAL;
    servers.push(turn);
  }
  return servers;
}

function serializeInviteLink(row: typeof planningCanvasInviteLinks.$inferSelect): PlanningCanvasInviteLink {
  return {
    id: row.id,
    companyId: row.companyId,
    boardId: row.boardId,
    label: row.label,
    access: row.access,
    allowVoice: row.allowVoice,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdByUserId: row.createdByUserId ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeAttendee(row: typeof planningCanvasSessionAttendees.$inferSelect): PlanningCanvasSessionAttendee {
  return {
    id: row.id,
    companyId: row.companyId,
    sessionId: row.sessionId,
    boardId: row.boardId,
    kind: row.kind,
    userId: row.userId ?? null,
    guestName: row.guestName ?? null,
    guestEmail: row.guestEmail ?? null,
    inviteLinkId: row.inviteLinkId ?? null,
    joinedAt: row.joinedAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    leftAt: row.leftAt ? row.leftAt.toISOString() : null,
    crmContactId: row.crmContactId ?? null,
    crmContactName: row.crmContactName ?? null,
    crmCompanyId: row.crmCompanyId ?? null,
    crmCompanyName: row.crmCompanyName ?? null,
    crmActivityId: row.crmActivityId ?? null,
    crmLinkedAt: row.crmLinkedAt ? row.crmLinkedAt.toISOString() : null,
    crmLinkedByUserId: row.crmLinkedByUserId ?? null,
  };
}

function serializeRecording(row: typeof planningCanvasSessionRecordings.$inferSelect): PlanningCanvasSessionRecording {
  return {
    id: row.id,
    companyId: row.companyId,
    sessionId: row.sessionId,
    boardId: row.boardId,
    assetId: row.assetId,
    contentPath: `/api/assets/${row.assetId}/content`,
    title: row.title,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    durationMs: row.durationMs ?? null,
    recordedByUserId: row.recordedByUserId ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface ResolvedGuestSession {
  attendee: typeof planningCanvasSessionAttendees.$inferSelect;
  inviteLink: typeof planningCanvasInviteLinks.$inferSelect;
  session: typeof planningCanvasSessions.$inferSelect;
  board: typeof planningCanvases.$inferSelect;
  companyName: string;
  access: PlanningCanvasPartnerAccess;
  allowVoice: boolean;
}

export function planningCanvasSessionsService(db: Db) {
  async function listInviteLinks(companyId: string, boardId: string): Promise<PlanningCanvasInviteLink[]> {
    const rows = await db
      .select()
      .from(planningCanvasInviteLinks)
      .where(and(eq(planningCanvasInviteLinks.companyId, companyId), eq(planningCanvasInviteLinks.boardId, boardId)))
      .orderBy(desc(planningCanvasInviteLinks.createdAt));
    return rows.map(serializeInviteLink);
  }

  async function createInviteLink(input: {
    companyId: string;
    boardId: string;
    userId: string | null;
    data: CreatePlanningCanvasInviteLink;
  }): Promise<PlanningCanvasInviteLinkCreated> {
    const token = generateCanvasToken();
    const tokenHash = hashCanvasToken(token);
    const expiresAt =
      typeof input.data.expiresInHours === "number"
        ? new Date(Date.now() + input.data.expiresInHours * 60 * 60 * 1000)
        : null;
    const [row] = await db
      .insert(planningCanvasInviteLinks)
      .values({
        companyId: input.companyId,
        boardId: input.boardId,
        tokenHash,
        label: input.data.label,
        access: input.data.access,
        allowVoice: input.data.allowVoice,
        expiresAt,
        createdByUserId: input.userId,
      })
      .returning();
    return {
      ...serializeInviteLink(row!),
      token,
      joinPath: `/canvas/join/${token}`,
    };
  }

  async function revokeInviteLink(companyId: string, boardId: string, linkId: string): Promise<PlanningCanvasInviteLink | null> {
    const now = new Date();
    const [row] = await db
      .update(planningCanvasInviteLinks)
      .set({ revokedAt: now, updatedAt: now })
      .where(
        and(
          eq(planningCanvasInviteLinks.id, linkId),
          eq(planningCanvasInviteLinks.companyId, companyId),
          eq(planningCanvasInviteLinks.boardId, boardId),
        ),
      )
      .returning();
    return row ? serializeInviteLink(row) : null;
  }

  async function inspectInviteToken(token: string, now = new Date()): Promise<{
    preview: PlanningCanvasGuestInvitePreview;
    row?: typeof planningCanvasInviteLinks.$inferSelect;
    board?: typeof planningCanvases.$inferSelect;
    companyName?: string;
  }> {
    if (!token || token.length < 16 || token.length > 200) {
      return { preview: { valid: false, reason: "not_found" } };
    }
    const tokenHash = hashCanvasToken(token);
    const [row] = await db
      .select()
      .from(planningCanvasInviteLinks)
      .where(eq(planningCanvasInviteLinks.tokenHash, tokenHash))
      .limit(1);
    if (!row) return { preview: { valid: false, reason: "not_found" } };
    if (row.revokedAt) return { preview: { valid: false, reason: "revoked" } };
    if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) {
      return { preview: { valid: false, reason: "expired" } };
    }
    const [board] = await db
      .select()
      .from(planningCanvases)
      .where(and(eq(planningCanvases.id, row.boardId), eq(planningCanvases.companyId, row.companyId)))
      .limit(1);
    if (!board) return { preview: { valid: false, reason: "not_found" } };
    if (board.archivedAt) return { preview: { valid: false, reason: "archived" } };
    const [company] = await db
      .select({ name: companies.name })
      .from(companies)
      .where(eq(companies.id, row.companyId))
      .limit(1);
    const companyName = company?.name ?? "Workspace";
    return {
      preview: {
        valid: true,
        boardTitle: board.title,
        companyName,
        label: row.label,
        access: row.access,
        allowVoice: row.allowVoice,
      },
      row,
      board,
      companyName,
    };
  }

  async function getActiveSession(companyId: string, boardId: string) {
    const [row] = await db
      .select()
      .from(planningCanvasSessions)
      .where(
        and(
          eq(planningCanvasSessions.companyId, companyId),
          eq(planningCanvasSessions.boardId, boardId),
          eq(planningCanvasSessions.status, "active"),
        ),
      )
      .orderBy(desc(planningCanvasSessions.startedAt))
      .limit(1);
    return row ?? null;
  }

  async function hydrateSessions(rows: Array<typeof planningCanvasSessions.$inferSelect>): Promise<PlanningCanvasSession[]> {
    if (rows.length === 0) return [];
    const sessionIds = rows.map((r) => r.id);
    const [attendeeRows, recordingRows] = await Promise.all([
      db
        .select()
        .from(planningCanvasSessionAttendees)
        .where(inArray(planningCanvasSessionAttendees.sessionId, sessionIds))
        .orderBy(planningCanvasSessionAttendees.joinedAt),
      db
        .select()
        .from(planningCanvasSessionRecordings)
        .where(inArray(planningCanvasSessionRecordings.sessionId, sessionIds))
        .orderBy(desc(planningCanvasSessionRecordings.createdAt)),
    ]);
    const attendeesBySession = new Map<string, PlanningCanvasSessionAttendee[]>();
    for (const a of attendeeRows) {
      const list = attendeesBySession.get(a.sessionId) ?? [];
      list.push(serializeAttendee(a));
      attendeesBySession.set(a.sessionId, list);
    }
    const recordingsBySession = new Map<string, PlanningCanvasSessionRecording[]>();
    for (const r of recordingRows) {
      const list = recordingsBySession.get(r.sessionId) ?? [];
      list.push(serializeRecording(r));
      recordingsBySession.set(r.sessionId, list);
    }
    return rows.map((row) => ({
      id: row.id,
      companyId: row.companyId,
      boardId: row.boardId,
      title: row.title,
      status: row.status,
      startedByUserId: row.startedByUserId ?? null,
      inviteLinkId: row.inviteLinkId ?? null,
      startedAt: row.startedAt.toISOString(),
      endedAt: row.endedAt ? row.endedAt.toISOString() : null,
      summary: row.summary ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      attendees: attendeesBySession.get(row.id) ?? [],
      recordings: recordingsBySession.get(row.id) ?? [],
    }));
  }

  async function listSessions(companyId: string, boardId: string): Promise<PlanningCanvasSession[]> {
    const rows = await db
      .select()
      .from(planningCanvasSessions)
      .where(and(eq(planningCanvasSessions.companyId, companyId), eq(planningCanvasSessions.boardId, boardId)))
      .orderBy(desc(planningCanvasSessions.startedAt))
      .limit(50);
    return hydrateSessions(rows);
  }

  async function getSessionById(companyId: string, boardId: string, sessionId: string): Promise<PlanningCanvasSession | null> {
    const [row] = await db
      .select()
      .from(planningCanvasSessions)
      .where(
        and(
          eq(planningCanvasSessions.id, sessionId),
          eq(planningCanvasSessions.companyId, companyId),
          eq(planningCanvasSessions.boardId, boardId),
        ),
      )
      .limit(1);
    if (!row) return null;
    const [hydrated] = await hydrateSessions([row]);
    return hydrated ?? null;
  }

  async function recordMemberAttendee(input: {
    companyId: string;
    sessionId: string;
    boardId: string;
    userId: string;
  }) {
    const now = new Date();
    const [existing] = await db
      .select()
      .from(planningCanvasSessionAttendees)
      .where(
        and(
          eq(planningCanvasSessionAttendees.sessionId, input.sessionId),
          eq(planningCanvasSessionAttendees.kind, "member"),
          eq(planningCanvasSessionAttendees.userId, input.userId),
        ),
      )
      .limit(1);
    if (existing) {
      await db
        .update(planningCanvasSessionAttendees)
        .set({ lastSeenAt: now, leftAt: null })
        .where(eq(planningCanvasSessionAttendees.id, existing.id));
      return existing;
    }
    const [created] = await db
      .insert(planningCanvasSessionAttendees)
      .values({
        companyId: input.companyId,
        sessionId: input.sessionId,
        boardId: input.boardId,
        kind: "member",
        userId: input.userId,
        joinedAt: now,
        lastSeenAt: now,
      })
      .returning();
    return created!;
  }

  async function getOrStartActiveSession(input: {
    companyId: string;
    boardId: string;
    boardTitle?: string;
    title?: string;
    startedByUserId?: string | null;
    inviteLinkId?: string | null;
  }): Promise<PlanningCanvasSession> {
    const existing = await getActiveSession(input.companyId, input.boardId);
    if (existing) {
      if (input.startedByUserId) {
        await recordMemberAttendee({
          companyId: input.companyId,
          sessionId: existing.id,
          boardId: input.boardId,
          userId: input.startedByUserId,
        });
      }
      const [hydrated] = await hydrateSessions([existing]);
      return hydrated!;
    }
    const title = input.title?.trim() || (input.boardTitle ? `${input.boardTitle} session` : "Canvas session");
    const [created] = await db
      .insert(planningCanvasSessions)
      .values({
        companyId: input.companyId,
        boardId: input.boardId,
        title,
        status: "active",
        startedByUserId: input.startedByUserId ?? null,
        inviteLinkId: input.inviteLinkId ?? null,
      })
      .returning();
    if (input.startedByUserId) {
      await recordMemberAttendee({
        companyId: input.companyId,
        sessionId: created!.id,
        boardId: input.boardId,
        userId: input.startedByUserId,
      });
    }
    const [hydrated] = await hydrateSessions([created!]);
    return hydrated!;
  }

  async function endSession(input: {
    companyId: string;
    boardId: string;
    sessionId: string;
    summary?: string | null;
  }): Promise<PlanningCanvasSession | null> {
    const now = new Date();
    const [row] = await db
      .update(planningCanvasSessions)
      .set({
        status: "ended",
        endedAt: now,
        updatedAt: now,
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
      })
      .where(
        and(
          eq(planningCanvasSessions.id, input.sessionId),
          eq(planningCanvasSessions.companyId, input.companyId),
          eq(planningCanvasSessions.boardId, input.boardId),
        ),
      )
      .returning();
    if (!row) return null;
    await db
      .update(planningCanvasSessionAttendees)
      .set({ leftAt: now })
      .where(and(eq(planningCanvasSessionAttendees.sessionId, row.id), isNull(planningCanvasSessionAttendees.leftAt)));
    const [hydrated] = await hydrateSessions([row]);
    return hydrated ?? null;
  }

  async function joinAsGuest(input: {
    inviteLink: typeof planningCanvasInviteLinks.$inferSelect;
    board: typeof planningCanvases.$inferSelect;
    name: string;
    email: string;
  }) {
    const normalizedEmail = input.email.trim().toLowerCase();
    const normalizedName = input.name.trim();
    const session = await getOrStartActiveSession({
      companyId: input.board.companyId,
      boardId: input.board.id,
      boardTitle: input.board.title,
      title: input.inviteLink.label || `${input.board.title} session`,
      inviteLinkId: input.inviteLink.id,
    });
    const guestToken = generateCanvasToken();
    const guestTokenHash = hashCanvasToken(guestToken);
    const now = new Date();
    const [existing] = await db
      .select()
      .from(planningCanvasSessionAttendees)
      .where(
        and(
          eq(planningCanvasSessionAttendees.sessionId, session.id),
          eq(planningCanvasSessionAttendees.kind, "guest"),
          eq(planningCanvasSessionAttendees.guestEmail, normalizedEmail),
        ),
      )
      .limit(1);
    let attendee: typeof planningCanvasSessionAttendees.$inferSelect;
    if (existing) {
      const [updated] = await db
        .update(planningCanvasSessionAttendees)
        .set({
          guestName: normalizedName,
          inviteLinkId: input.inviteLink.id,
          guestTokenHash,
          lastSeenAt: now,
          leftAt: null,
        })
        .where(eq(planningCanvasSessionAttendees.id, existing.id))
        .returning();
      attendee = updated!;
    } else {
      const [created] = await db
        .insert(planningCanvasSessionAttendees)
        .values({
          companyId: input.board.companyId,
          sessionId: session.id,
          boardId: input.board.id,
          kind: "guest",
          guestName: normalizedName,
          guestEmail: normalizedEmail,
          inviteLinkId: input.inviteLink.id,
          guestTokenHash,
          joinedAt: now,
          lastSeenAt: now,
        })
        .returning();
      attendee = created!;
    }
    return { guestToken, attendee, session };
  }

  async function resolveGuestToken(guestToken: string, now = new Date()): Promise<ResolvedGuestSession | null> {
    if (!guestToken || guestToken.length < 16 || guestToken.length > 200) return null;
    const tokenHash = hashCanvasToken(guestToken);
    const [attendee] = await db
      .select()
      .from(planningCanvasSessionAttendees)
      .where(eq(planningCanvasSessionAttendees.guestTokenHash, tokenHash))
      .limit(1);
    if (!attendee || !attendee.inviteLinkId) return null;
    const [inviteLink] = await db
      .select()
      .from(planningCanvasInviteLinks)
      .where(eq(planningCanvasInviteLinks.id, attendee.inviteLinkId))
      .limit(1);
    if (!inviteLink || inviteLink.revokedAt) return null;
    if (inviteLink.expiresAt && inviteLink.expiresAt.getTime() <= now.getTime()) return null;
    const [session] = await db
      .select()
      .from(planningCanvasSessions)
      .where(eq(planningCanvasSessions.id, attendee.sessionId))
      .limit(1);
    if (!session) return null;
    const [board] = await db
      .select()
      .from(planningCanvases)
      .where(and(eq(planningCanvases.id, attendee.boardId), eq(planningCanvases.companyId, attendee.companyId)))
      .limit(1);
    if (!board || board.archivedAt) return null;
    const [company] = await db
      .select({ name: companies.name })
      .from(companies)
      .where(eq(companies.id, attendee.companyId))
      .limit(1);
    return {
      attendee,
      inviteLink,
      session,
      board,
      companyName: company?.name ?? "Workspace",
      access: inviteLink.access,
      allowVoice: inviteLink.allowVoice,
    };
  }

  async function markGuestLeft(attendeeId: string) {
    const now = new Date();
    await db
      .update(planningCanvasSessionAttendees)
      .set({ lastSeenAt: now, leftAt: now })
      .where(eq(planningCanvasSessionAttendees.id, attendeeId));
  }

  async function touchAttendee(attendeeId: string) {
    await db
      .update(planningCanvasSessionAttendees)
      .set({ lastSeenAt: new Date(), leftAt: null })
      .where(eq(planningCanvasSessionAttendees.id, attendeeId));
  }

  async function setAttendeeCrmLink(input: {
    companyId: string;
    boardId: string;
    sessionId: string;
    attendeeId: string;
    userId: string | null;
    data: LinkPlanningCanvasAttendeeCrm;
  }): Promise<PlanningCanvasSessionAttendee | null> {
    const now = new Date();
    const [row] = await db
      .update(planningCanvasSessionAttendees)
      .set({
        ...(input.data.crmContactId !== undefined ? { crmContactId: input.data.crmContactId } : {}),
        ...(input.data.crmContactName !== undefined ? { crmContactName: input.data.crmContactName } : {}),
        ...(input.data.crmCompanyId !== undefined ? { crmCompanyId: input.data.crmCompanyId } : {}),
        ...(input.data.crmCompanyName !== undefined ? { crmCompanyName: input.data.crmCompanyName } : {}),
        ...(input.data.crmActivityId !== undefined ? { crmActivityId: input.data.crmActivityId } : {}),
        crmLinkedAt: now,
        crmLinkedByUserId: input.userId,
      })
      .where(
        and(
          eq(planningCanvasSessionAttendees.id, input.attendeeId),
          eq(planningCanvasSessionAttendees.sessionId, input.sessionId),
          eq(planningCanvasSessionAttendees.boardId, input.boardId),
          eq(planningCanvasSessionAttendees.companyId, input.companyId),
        ),
      )
      .returning();
    return row ? serializeAttendee(row) : null;
  }

  async function createRecording(input: {
    companyId: string;
    sessionId: string;
    boardId: string;
    assetId: string;
    title: string;
    mimeType: string;
    byteSize: number;
    durationMs: number | null;
    recordedByUserId: string | null;
  }): Promise<PlanningCanvasSessionRecording> {
    const [row] = await db
      .insert(planningCanvasSessionRecordings)
      .values({
        companyId: input.companyId,
        sessionId: input.sessionId,
        boardId: input.boardId,
        assetId: input.assetId,
        title: input.title,
        mimeType: input.mimeType,
        byteSize: input.byteSize,
        durationMs: input.durationMs,
        recordedByUserId: input.recordedByUserId,
      })
      .returning();
    return serializeRecording(row!);
  }

  return {
    listInviteLinks,
    createInviteLink,
    revokeInviteLink,
    inspectInviteToken,
    getActiveSession,
    listSessions,
    getSessionById,
    getOrStartActiveSession,
    recordMemberAttendee,
    endSession,
    joinAsGuest,
    resolveGuestToken,
    markGuestLeft,
    touchAttendee,
    setAttendeeCrmLink,
    createRecording,
  };
}

import type {
  CreatePlanningCanvas,
  PlanningCanvasAccessLevel,
  PlanningCanvasAgentGrant,
  PlanningCanvasBoard,
  PlanningCanvasBoardSharing,
  PlanningCanvasBoardRead,
  PlanningCanvasComment,
  PlanningCanvasFromBlueprint,
  PlanningCanvasHandoff,
  PlanningCanvasIssueQuery,
  PlanningCanvasItemsRead,
  PlanningCanvasOpBatch,
  PlanningCanvasPartnerAccess,
  PlanningCanvasPartnerShare,
  PlanningCanvasPartnerSharesRead,
  PlanningCanvasSharedWithUs,
  PlanningCanvasOpBatchResponse,
  UpdatePlanningCanvasSharing,
  UpdatePlanningCanvas,
  CreatePlanningCanvasComment,
  PlanningCanvasChatMessage,
  PlanningCanvasChatMessageResult,
  PlanningCanvasReadAction,
  PlanningCanvasSourceRefreshResult,
  PlanningCanvasUnfurlResult,
  CreatePlanningCanvasInviteLink,
  EndPlanningCanvasSession,
  JoinPlanningCanvasGuest,
  LinkPlanningCanvasAttendeeCrm,
  PlanningCanvasGuestInvitePreview,
  PlanningCanvasGuestJoinResult,
  PlanningCanvasIceServer,
  PlanningCanvasInviteLink,
  PlanningCanvasInviteLinkCreated,
  PlanningCanvasSession,
  PlanningCanvasSessionAttendee,
  PlanningCanvasSessionRecording,
  StartPlanningCanvasSession,
} from "@paperclipai/shared";
import { api, requestResponse } from "./client";
import type { QueriedIssue } from "@/components/planning-canvas/nodes/issue-board";

/** A full board read: the legacy `data` blob plus the item rows and the caller's access. */
export type PlanningCanvasBoardWithItems = PlanningCanvasBoardRead & { access?: PlanningCanvasAccessLevel };

/** A board in the list: the board plus its sharing fields and the caller's access (C3). */
export type PlanningCanvasListItem = PlanningCanvasBoard & Partial<PlanningCanvasBoardSharing> & { access?: PlanningCanvasAccessLevel };
export interface PlanningCanvasListFilter { archived?: boolean; scope?: PlanningCanvasBoardSharing["scope"]; projectId?: string }
export interface PlanningCanvasAgentGrantsRead { enabled: boolean; grants: PlanningCanvasAgentGrant[] }

/** `{ id, hidden: true }` stands for an id the reader may not read (or that does not exist). */
export type PlanningCanvasHiddenRef = { id: string; hidden: true };
export interface PlanningCanvasIssueRef {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  assigneeAgentId: string | null;
}
export interface PlanningCanvasAgentRef { id: string; name: string; title: string | null; icon: string | null; status: string }
export interface PlanningCanvasProjectRef { id: string; name: string; status: string; color: string | null; targetDate: string | null; archivedAt: string | null }
export interface PlanningCanvasGoalRef { id: string; title: string; level: string; status: string; parentId: string | null }
/** `GET .../refs` (C8): live summaries of every entity the board links to, for this reader. */
export interface PlanningCanvasRefsRead {
  issues: Array<PlanningCanvasIssueRef | PlanningCanvasHiddenRef>;
  agents: Array<PlanningCanvasAgentRef | PlanningCanvasHiddenRef>;
  projects: Array<PlanningCanvasProjectRef | PlanningCanvasHiddenRef>;
  goals: Array<PlanningCanvasGoalRef | PlanningCanvasHiddenRef>;
  truncated: boolean;
}
export interface PlanningCanvasHandoffRead {
  mode: PlanningCanvasHandoff["mode"];
  replayed: boolean;
  issues: Array<(PlanningCanvasIssueRef | PlanningCanvasHiddenRef) & { itemKeys: string[] }>;
}

/** `POST .../planning-canvases/from-blueprint` (C14): the new board and the issues it created. */
export interface PlanningCanvasFromBlueprintRead {
  replayed: boolean;
  blueprintId: string;
  board: PlanningCanvasBoard;
  parentIssue: PlanningCanvasIssueRef | null;
  issues: Array<PlanningCanvasIssueRef & { itemKey: string }>;
}

/** A linked issue of a thread: live status, or `hidden` when the reader may not see it. */
export type PlanningCanvasLinkedIssue =
  | { id: string; identifier: string | null; title: string; status: string; assigneeAgentId: string | null; hidden?: undefined }
  | { id: string; hidden: true };

export interface PlanningCanvasIssueComment {
  issueId: string;
  id: string;
  body: string;
  authorAgentId: string | null;
  authorUserId: string | null;
  createdAt: string;
}

/** `GET .../comments`: with a thread query, also the linked issues and their comments. */
export interface PlanningCanvasCommentsRead {
  comments: PlanningCanvasComment[];
  linkedIssues: PlanningCanvasLinkedIssue[];
  issueComments: PlanningCanvasIssueComment[];
}

const boardPath = (companyId: string, boardId: string) => `/companies/${companyId}/planning-canvases/${boardId}`;

export const planningCanvasesApi = {
  list: (companyId: string, filter: PlanningCanvasListFilter = {}) => {
    const query = new URLSearchParams();
    if (filter.archived) query.set("archived", "true");
    if (filter.scope) query.set("scope", filter.scope);
    if (filter.projectId) query.set("projectId", filter.projectId);
    const suffix = query.size > 0 ? `?${query}` : "";
    return api.get<PlanningCanvasListItem[]>(`/companies/${companyId}/planning-canvases${suffix}`, { cache: "no-store" });
  },

  /** Owner widens; owner or admin narrows. Leaving `personal` needs an explicit `memberAccess` (Q15). */
  setSharing: (companyId: string, boardId: string, body: UpdatePlanningCanvasSharing) =>
    api.patch<PlanningCanvasBoardSharing & { id: string; userId: string | null }>(`${boardPath(companyId, boardId)}/sharing`, body),

  /** Direct partner shares of a board and the linked partners it could still be shared with (owner view). */
  partnerShares: (companyId: string, boardId: string) =>
    api.get<PlanningCanvasPartnerSharesRead>(`${boardPath(companyId, boardId)}/partner-shares`, { cache: "no-store" }),

  setPartnerShare: (companyId: string, boardId: string, partnerCompanyId: string, access: PlanningCanvasPartnerAccess) =>
    api.put<PlanningCanvasPartnerShare>(`${boardPath(companyId, boardId)}/partner-shares/${partnerCompanyId}`, { access }),

  removePartnerShare: (companyId: string, boardId: string, partnerCompanyId: string) =>
    api.delete<unknown>(`${boardPath(companyId, boardId)}/partner-shares/${partnerCompanyId}`),

  /** Boards other (linked) companies shared with this company. */
  sharedWithUs: (companyId: string) =>
    api.get<PlanningCanvasSharedWithUs[]>(`/companies/${companyId}/planning-canvases/shared-with-us`, { cache: "no-store" }),

  agentGrants: (companyId: string, boardId: string) =>
    api.get<PlanningCanvasAgentGrantsRead>(`${boardPath(companyId, boardId)}/agent-grants`, { cache: "no-store" }),

  revokeAgentGrant: (companyId: string, boardId: string, grantId: string) =>
    api.delete<PlanningCanvasAgentGrant>(`${boardPath(companyId, boardId)}/agent-grants/${grantId}`),

  /** "Allow again" (A3): clears a revoke. The board owner in his own session only; the server checks it. */
  allowAgentGrant: (companyId: string, boardId: string, grantId: string) =>
    api.post<PlanningCanvasAgentGrant>(`${boardPath(companyId, boardId)}/agent-grants/${grantId}/allow`, {}),

  archive: (companyId: string, boardId: string) =>
    api.post<{ id: string; archivedAt: string | null }>(`${boardPath(companyId, boardId)}/archive`, {}),

  restore: (companyId: string, boardId: string) =>
    api.post<{ id: string; archivedAt: string | null }>(`${boardPath(companyId, boardId)}/restore`, {}),

  get: (companyId: string, boardId: string) =>
    api.get<PlanningCanvasBoardWithItems>(boardPath(companyId, boardId), { cache: "no-store" }),

  /** Items changed after `since` (tombstones included), or `{ resync: true }` below the purge line. */
  readSince: (companyId: string, boardId: string, since: number) =>
    api.get<PlanningCanvasItemsRead>(`${boardPath(companyId, boardId)}?since=${since}`, { cache: "no-store" }),

  /** One op batch (plan B.2-B.4). The same `clientBatchId` replays the stored results. */
  applyOps: (companyId: string, boardId: string, batch: PlanningCanvasOpBatch) =>
    api.post<PlanningCanvasOpBatchResponse>(`${boardPath(companyId, boardId)}/ops`, batch),

  /** Fire-and-forget batch for `beforeunload`: the browser keeps it alive after the page goes. */
  applyOpsKeepalive: (companyId: string, boardId: string, batch: PlanningCanvasOpBatch) => {
    void requestResponse(`${boardPath(companyId, boardId)}/ops`, {
      method: "POST",
      body: JSON.stringify(batch),
      keepalive: true,
    }).catch(() => undefined);
  },

  refs: (companyId: string, boardId: string) =>
    api.get<PlanningCanvasRefsRead>(`${boardPath(companyId, boardId)}/refs`, { cache: "no-store" }),

  /** `POST .../query` (C8): the issues this reader may see that match, newest first, capped at 200. */
  query: (companyId: string, boardId: string, body: PlanningCanvasIssueQuery) =>
    api.post<{ issues: QueriedIssue[]; limit: number }>(`${boardPath(companyId, boardId)}/query`, body),

  handoff: (companyId: string, boardId: string, body: PlanningCanvasHandoff) =>
    api.post<PlanningCanvasHandoffRead>(`${boardPath(companyId, boardId)}/handoff`, body),

  /** Every comment of the board (no linked issues): drives the pins. */
  listComments: (companyId: string, boardId: string) =>
    api.get<PlanningCanvasCommentsRead>(`${boardPath(companyId, boardId)}/comments`, { cache: "no-store" }),

  /** One thread (a node, or `null` for the board thread) with its linked issues and their comments. */
  readThread: (companyId: string, boardId: string, itemKey: string | null) =>
    api.get<PlanningCanvasCommentsRead>(
      `${boardPath(companyId, boardId)}/comments?${itemKey === null ? "thread=board" : `itemKey=${encodeURIComponent(itemKey)}`}`,
      { cache: "no-store" },
    ),

  createComment: (companyId: string, boardId: string, data: CreatePlanningCanvasComment) =>
    api.post<PlanningCanvasComment>(`${boardPath(companyId, boardId)}/comments`, data),

  /** Board chat (PAR-14277): one message to one agent. A repeated `clientRequestId` writes nothing. */
  sendChat: (companyId: string, boardId: string, data: PlanningCanvasChatMessage) =>
    api.post<PlanningCanvasChatMessageResult>(`${boardPath(companyId, boardId)}/chat`, data),

  /** Connector picker (PAR-14283): the read-only actions the agent may use. Needs `edit`. */
  readActions: (companyId: string, boardId: string, agentId: string) =>
    api.get<{ actions: PlanningCanvasReadAction[] }>(`${boardPath(companyId, boardId)}/agents/${agentId}/read-actions`, { cache: "no-store" }),

  /** Ask the source's agent to fetch a table's rows again. A repeated `clientRequestId` writes nothing. */
  refreshSource: (companyId: string, boardId: string, itemKey: string, clientRequestId: string) =>
    api.post<PlanningCanvasSourceRefreshResult>(`${boardPath(companyId, boardId)}/items/${encodeURIComponent(itemKey)}/refresh`, { clientRequestId }),

  /** Preview text of a web link node (D3). The server reads the URL from the stored node; the caller saves the answer through ops. */
  unfurl: (companyId: string, boardId: string, nodeId: string) =>
    api.post<PlanningCanvasUnfurlResult>(`${boardPath(companyId, boardId)}/unfurl`, { nodeId }),

  resolveComment: (companyId: string, boardId: string, commentId: string, resolved: boolean) =>
    api.post<PlanningCanvasComment>(`${boardPath(companyId, boardId)}/comments/${commentId}/resolve`, { resolved }),

  create: (companyId: string, data: CreatePlanningCanvas) =>
    api.post<PlanningCanvasBoard>(`/companies/${companyId}/planning-canvases`, data),

  fromBlueprint: (companyId: string, body: PlanningCanvasFromBlueprint) =>
    api.post<PlanningCanvasFromBlueprintRead>(`/companies/${companyId}/planning-canvases/from-blueprint`, body),

  update: (companyId: string, boardId: string, data: UpdatePlanningCanvas) =>
    api.patch<PlanningCanvasBoard>(boardPath(companyId, boardId), data),

  remove: (companyId: string, boardId: string) =>
    api.delete<{ deleted: true }>(boardPath(companyId, boardId)),

  // --- Live Sessions, Voice ICE config, Invite Links & Screen Recordings ---

  iceServers: (companyId: string, boardId: string) =>
    api.get<{ iceServers: PlanningCanvasIceServer[] }>(`${boardPath(companyId, boardId)}/ice-servers`, { cache: "no-store" }),

  listInviteLinks: (companyId: string, boardId: string) =>
    api.get<{ links: PlanningCanvasInviteLink[] }>(`${boardPath(companyId, boardId)}/invite-links`, { cache: "no-store" }),

  createInviteLink: (companyId: string, boardId: string, body: CreatePlanningCanvasInviteLink) =>
    api.post<PlanningCanvasInviteLinkCreated>(`${boardPath(companyId, boardId)}/invite-links`, body),

  revokeInviteLink: (companyId: string, boardId: string, linkId: string) =>
    api.delete<PlanningCanvasInviteLink>(`${boardPath(companyId, boardId)}/invite-links/${linkId}`),

  listSessions: (companyId: string, boardId: string) =>
    api.get<{ sessions: PlanningCanvasSession[] }>(`${boardPath(companyId, boardId)}/sessions`, { cache: "no-store" }),

  startSession: (companyId: string, boardId: string, body: StartPlanningCanvasSession = {}) =>
    api.post<PlanningCanvasSession>(`${boardPath(companyId, boardId)}/sessions`, body),

  endSession: (companyId: string, boardId: string, sessionId: string, body: EndPlanningCanvasSession = {}) =>
    api.post<PlanningCanvasSession>(`${boardPath(companyId, boardId)}/sessions/${sessionId}/end`, body),

  linkAttendeeCrm: (
    companyId: string,
    boardId: string,
    sessionId: string,
    attendeeId: string,
    body: LinkPlanningCanvasAttendeeCrm,
  ) =>
    api.patch<PlanningCanvasSessionAttendee>(
      `${boardPath(companyId, boardId)}/sessions/${sessionId}/attendees/${attendeeId}/crm-link`,
      body,
    ),

  uploadRecording: async (
    companyId: string,
    boardId: string,
    sessionId: string,
    input: { blob: Blob; filename: string; title?: string; durationMs?: number | null },
  ): Promise<PlanningCanvasSessionRecording> => {
    const form = new FormData();
    form.append("file", input.blob, input.filename);
    if (input.title) form.append("title", input.title);
    if (typeof input.durationMs === "number" && Number.isFinite(input.durationMs)) {
      form.append("durationMs", String(Math.round(input.durationMs)));
    }
    const res = await fetch(
      `/api${boardPath(companyId, boardId)}/sessions/${encodeURIComponent(sessionId)}/recordings`,
      {
        method: "POST",
        credentials: "include",
        body: form,
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(text || `Upload failed (${res.status})`);
    }
    return (await res.json()) as PlanningCanvasSessionRecording;
  },
};

export interface GuestCanvasBoardResponse extends PlanningCanvasBoardRead {
  companyName: string;
  access: PlanningCanvasPartnerAccess;
  allowVoice: boolean;
  sessionId: string;
  attendeeId: string;
  guestName: string | null;
  iceServers: PlanningCanvasIceServer[];
}

export const planningCanvasGuestApi = {
  inspectInvite: async (token: string): Promise<PlanningCanvasGuestInvitePreview> => {
    const res = await fetch(`/api/canvas-guest/invites/${encodeURIComponent(token)}`, { cache: "no-store" });
    if (!res.ok) return { valid: false, reason: "not_found" };
    return (await res.json()) as PlanningCanvasGuestInvitePreview;
  },

  join: async (token: string, body: JoinPlanningCanvasGuest): Promise<PlanningCanvasGuestJoinResult> => {
    const res = await fetch(`/api/canvas-guest/invites/${encodeURIComponent(token)}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new Error((data as { error?: string } | null)?.error || `Could not join session (${res.status})`);
    }
    return (await res.json()) as PlanningCanvasGuestJoinResult;
  },

  getBoard: async (guestToken: string, since?: number): Promise<GuestCanvasBoardResponse> => {
    const qs = typeof since === "number" ? `?since=${since}` : "";
    const res = await fetch(`/api/canvas-guest/board${qs}`, {
      cache: "no-store",
      headers: { Authorization: `Bearer ${guestToken}` },
    });
    if (!res.ok) throw new Error(`Could not load board (${res.status})`);
    return (await res.json()) as GuestCanvasBoardResponse;
  },

  applyOps: async (guestToken: string, batch: PlanningCanvasOpBatch): Promise<PlanningCanvasOpBatchResponse> => {
    const res = await fetch("/api/canvas-guest/ops", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${guestToken}`,
      },
      body: JSON.stringify(batch),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new Error((data as { error?: string } | null)?.error || `Could not save changes (${res.status})`);
    }
    return (await res.json()) as PlanningCanvasOpBatchResponse;
  },

  leave: async (guestToken: string): Promise<void> => {
    await fetch("/api/canvas-guest/leave", {
      method: "POST",
      keepalive: true,
      headers: { Authorization: `Bearer ${guestToken}` },
    }).catch(() => undefined);
  },
};

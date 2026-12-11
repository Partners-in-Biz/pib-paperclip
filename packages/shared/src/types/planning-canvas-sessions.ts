import type { PlanningCanvasPartnerAccess } from "./planning-canvas.js";

export const PLANNING_CANVAS_SESSION_STATUSES = ["active", "ended"] as const;
export type PlanningCanvasSessionStatus = (typeof PLANNING_CANVAS_SESSION_STATUSES)[number];

export const PLANNING_CANVAS_ATTENDEE_KINDS = ["member", "guest"] as const;
export type PlanningCanvasAttendeeKind = (typeof PLANNING_CANVAS_ATTENDEE_KINDS)[number];

export interface PlanningCanvasIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface PlanningCanvasInviteLink {
  id: string;
  companyId: string;
  boardId: string;
  label: string;
  access: PlanningCanvasPartnerAccess;
  allowVoice: boolean;
  expiresAt: string | null;
  revokedAt: string | null;
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PlanningCanvasInviteLinkCreated extends PlanningCanvasInviteLink {
  /** Raw unhashed invite token — returned once on creation so the host can share the link. */
  token: string;
  /** Shareable join URL path (`/canvas/join/<token>`). */
  joinPath: string;
}

export interface PlanningCanvasSessionAttendee {
  id: string;
  companyId: string;
  sessionId: string;
  boardId: string;
  kind: PlanningCanvasAttendeeKind;
  userId: string | null;
  guestName: string | null;
  guestEmail: string | null;
  inviteLinkId: string | null;
  joinedAt: string;
  lastSeenAt: string;
  leftAt: string | null;
  crmContactId: string | null;
  crmContactName: string | null;
  crmCompanyId: string | null;
  crmCompanyName: string | null;
  crmActivityId: string | null;
  crmLinkedAt: string | null;
  crmLinkedByUserId: string | null;
}

export interface PlanningCanvasSessionRecording {
  id: string;
  companyId: string;
  sessionId: string;
  boardId: string;
  assetId: string;
  contentPath: string;
  title: string;
  mimeType: string;
  byteSize: number;
  durationMs: number | null;
  recordedByUserId: string | null;
  createdAt: string;
}

export interface PlanningCanvasSession {
  id: string;
  companyId: string;
  boardId: string;
  title: string;
  status: PlanningCanvasSessionStatus;
  startedByUserId: string | null;
  inviteLinkId: string | null;
  startedAt: string;
  endedAt: string | null;
  summary: string | null;
  createdAt: string;
  updatedAt: string;
  attendees: PlanningCanvasSessionAttendee[];
  recordings: PlanningCanvasSessionRecording[];
}

export interface PlanningCanvasGuestInvitePreview {
  valid: boolean;
  reason?: "not_found" | "revoked" | "expired" | "archived";
  boardTitle?: string;
  companyName?: string;
  label?: string;
  access?: PlanningCanvasPartnerAccess;
  allowVoice?: boolean;
}

export interface PlanningCanvasGuestJoinResult {
  guestToken: string;
  attendeeId: string;
  sessionId: string;
  boardId: string;
  boardTitle: string;
  companyName: string;
  access: PlanningCanvasPartnerAccess;
  allowVoice: boolean;
  guestName: string;
  guestEmail: string;
  iceServers: PlanningCanvasIceServer[];
}

import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type {
  PlanningCanvasAttendeeKind,
  PlanningCanvasPartnerAccess,
  PlanningCanvasSessionStatus,
} from "@paperclipai/shared";
import { assets } from "./assets.js";
import { companies } from "./companies.js";
import { planningCanvases } from "./planning_canvases.js";

/**
 * Public shareable invite links for external clients/guests to join a Planning
 * Canvas live session with Name + Email (migration 0472).
 */
export const planningCanvasInviteLinks = pgTable(
  "planning_canvas_invite_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    boardId: uuid("board_id")
      .notNull()
      .references(() => planningCanvases.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    label: text("label").notNull().default("Client session"),
    access: text("access").$type<PlanningCanvasPartnerAccess>().notNull().default("edit"),
    allowVoice: boolean("allow_voice").notNull().default(true),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tokenHashUq: uniqueIndex("planning_canvas_invite_links_token_hash_uq").on(table.tokenHash),
    boardIdx: index("planning_canvas_invite_links_board_idx").on(table.boardId, table.revokedAt),
    accessCheck: check("planning_canvas_invite_links_access_check", sql`${table.access} IN ('view', 'comment', 'edit')`),
  }),
);

/**
 * Live collaboration sessions on a Planning Canvas (tracks attendees, recordings,
 * and post-session CRM linking).
 */
export const planningCanvasSessions = pgTable(
  "planning_canvas_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    boardId: uuid("board_id")
      .notNull()
      .references(() => planningCanvases.id, { onDelete: "cascade" }),
    title: text("title").notNull().default("Canvas session"),
    status: text("status").$type<PlanningCanvasSessionStatus>().notNull().default("active"),
    startedByUserId: text("started_by_user_id"),
    inviteLinkId: uuid("invite_link_id").references(() => planningCanvasInviteLinks.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    summary: text("summary"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    boardStartedIdx: index("planning_canvas_sessions_board_started_idx").on(table.boardId, table.startedAt),
    companyStatusIdx: index("planning_canvas_sessions_company_status_idx").on(table.companyId, table.status),
    statusCheck: check("planning_canvas_sessions_status_check", sql`${table.status} IN ('active', 'ended')`),
  }),
);

/**
 * People who participated in a Planning Canvas session — both organization
 * members and external client guests (with optional CRM Contact/Company link).
 */
export const planningCanvasSessionAttendees = pgTable(
  "planning_canvas_session_attendees",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => planningCanvasSessions.id, { onDelete: "cascade" }),
    boardId: uuid("board_id")
      .notNull()
      .references(() => planningCanvases.id, { onDelete: "cascade" }),
    kind: text("kind").$type<PlanningCanvasAttendeeKind>().notNull(),
    userId: text("user_id"),
    guestName: text("guest_name"),
    guestEmail: text("guest_email"),
    inviteLinkId: uuid("invite_link_id").references(() => planningCanvasInviteLinks.id, { onDelete: "set null" }),
    guestTokenHash: text("guest_token_hash"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    leftAt: timestamp("left_at", { withTimezone: true }),
    crmContactId: text("crm_contact_id"),
    crmContactName: text("crm_contact_name"),
    crmCompanyId: text("crm_company_id"),
    crmCompanyName: text("crm_company_name"),
    crmActivityId: text("crm_activity_id"),
    crmLinkedAt: timestamp("crm_linked_at", { withTimezone: true }),
    crmLinkedByUserId: text("crm_linked_by_user_id"),
  },
  (table) => ({
    sessionIdx: index("planning_canvas_session_attendees_session_idx").on(table.sessionId, table.joinedAt),
    guestTokenHashUq: uniqueIndex("planning_canvas_session_attendees_guest_token_hash_uq").on(table.guestTokenHash),
    guestEmailIdx: index("planning_canvas_session_attendees_email_idx").on(table.companyId, table.guestEmail),
    kindCheck: check("planning_canvas_session_attendees_kind_check", sql`${table.kind} IN ('member', 'guest')`),
  }),
);

/**
 * Screen + voice recordings captured during a Planning Canvas session.
 */
export const planningCanvasSessionRecordings = pgTable(
  "planning_canvas_session_recordings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => planningCanvasSessions.id, { onDelete: "cascade" }),
    boardId: uuid("board_id")
      .notNull()
      .references(() => planningCanvases.id, { onDelete: "cascade" }),
    assetId: uuid("asset_id")
      .notNull()
      .references(() => assets.id, { onDelete: "cascade" }),
    title: text("title").notNull().default("Session recording"),
    mimeType: text("mime_type").notNull(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    durationMs: integer("duration_ms"),
    recordedByUserId: text("recorded_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sessionIdx: index("planning_canvas_session_recordings_session_idx").on(table.sessionId, table.createdAt),
    boardIdx: index("planning_canvas_session_recordings_board_idx").on(table.boardId, table.createdAt),
  }),
);

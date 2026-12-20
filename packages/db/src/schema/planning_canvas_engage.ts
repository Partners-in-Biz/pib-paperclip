import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type {
  PlanningCanvasEngageAnswerValue,
  PlanningCanvasEngageOption,
  PlanningCanvasEngageSessionStatus,
  PlanningCanvasPollMode,
} from "@paperclipai/shared";
import { companies } from "./companies.js";
import { planningCanvases } from "./planning_canvases.js";

/**
 * Engage sessions (PAR-21337, plan PAR-14257 D 15a; migration 0476). The config
 * is a snapshot set at create; the only change is close. Additive, no CHECK.
 * A partial unique index allows one open session per item.
 */
export const planningCanvasEngageSessions = pgTable(
  "planning_canvas_engage_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    boardId: uuid("board_id")
      .notNull()
      .references(() => planningCanvases.id, { onDelete: "cascade" }),
    itemKey: text("item_key").notNull(),
    mode: text("mode").$type<PlanningCanvasPollMode>().notNull(),
    anonymous: boolean("anonymous").notNull(),
    question: text("question").notNull(),
    options: jsonb("options").$type<PlanningCanvasEngageOption[]>().notNull(),
    maxVotes: integer("max_votes"),
    scaleMax: integer("scale_max"),
    status: text("status").$type<PlanningCanvasEngageSessionStatus>().notNull().default("open"),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (table) => ({
    boardStatusIdx: index("planning_canvas_engage_sessions_board_status_idx").on(table.boardId, table.status),
    openItemUq: uniqueIndex("planning_canvas_engage_sessions_open_item_uq")
      .on(table.boardId, table.itemKey)
      .where(sql`${table.status} = 'open'`),
  }),
);

/**
 * One answer per voter per session. `voter_key` is an HMAC of the session and
 * the person under a server secret; `user_id` is null in anonymous sessions.
 */
export const planningCanvasEngageAnswers = pgTable(
  "planning_canvas_engage_answers",
  {
    sessionId: uuid("session_id")
      .notNull()
      .references(() => planningCanvasEngageSessions.id, { onDelete: "cascade" }),
    voterKey: text("voter_key").notNull(),
    userId: text("user_id"),
    answer: jsonb("answer").$type<PlanningCanvasEngageAnswerValue>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.sessionId, table.voterKey], name: "planning_canvas_engage_answers_pk" }),
  }),
);

/** Emoji reactions on board items; who reacted is visible to the board's readers. */
export const planningCanvasReactions = pgTable(
  "planning_canvas_reactions",
  {
    boardId: uuid("board_id")
      .notNull()
      .references(() => planningCanvases.id, { onDelete: "cascade" }),
    itemKey: text("item_key").notNull(),
    userId: text("user_id").notNull(),
    emoji: text("emoji").notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.boardId, table.itemKey, table.userId, table.emoji], name: "planning_canvas_reactions_pk" }),
    boardUserIdx: index("planning_canvas_reactions_board_user_idx").on(table.boardId, table.userId),
  }),
);

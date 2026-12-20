SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Planning Canvas Engage (PAR-21337, plan PAR-14257 D 15a): sessions with a snapshot config,
-- one answer per voter per session, and emoji reactions. Additive, no CHECK.
-- Rollback: switch PLANNING_CANVAS_ENGAGE off and revert the code; the tables stay (data hidden).

CREATE TABLE IF NOT EXISTS "planning_canvas_engage_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "board_id" uuid NOT NULL REFERENCES "planning_canvases"("id") ON DELETE CASCADE,
  "item_key" text NOT NULL,
  "mode" text NOT NULL,
  "anonymous" boolean NOT NULL,
  "question" text NOT NULL,
  "options" jsonb NOT NULL,
  "max_votes" integer,
  "scale_max" integer,
  "status" text DEFAULT 'open' NOT NULL,
  "created_by_user_id" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "closed_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_engage_sessions_board_status_idx" ON "planning_canvas_engage_sessions" ("board_id", "status");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "planning_canvas_engage_sessions_open_item_uq" ON "planning_canvas_engage_sessions" ("board_id", "item_key") WHERE "status" = 'open';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "planning_canvas_engage_answers" (
  "session_id" uuid NOT NULL REFERENCES "planning_canvas_engage_sessions"("id") ON DELETE CASCADE,
  "voter_key" text NOT NULL,
  "user_id" text,
  "answer" jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "planning_canvas_engage_answers_pk" PRIMARY KEY ("session_id", "voter_key")
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "planning_canvas_reactions" (
  "board_id" uuid NOT NULL REFERENCES "planning_canvases"("id") ON DELETE CASCADE,
  "item_key" text NOT NULL,
  "user_id" text NOT NULL,
  "emoji" text NOT NULL,
  CONSTRAINT "planning_canvas_reactions_pk" PRIMARY KEY ("board_id", "item_key", "user_id", "emoji")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_reactions_board_user_idx" ON "planning_canvas_reactions" ("board_id", "user_id");

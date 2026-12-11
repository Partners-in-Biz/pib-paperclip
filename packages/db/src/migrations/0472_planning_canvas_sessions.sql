SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Planning Canvas live collaboration sessions: external guest invite links,
-- sessions, attendee records (with optional CRM Contact/Company links), and
-- screen+voice recordings backed by assets.
-- Forward only.

CREATE TABLE IF NOT EXISTS "planning_canvas_invite_links" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "board_id" uuid NOT NULL REFERENCES "planning_canvases"("id") ON DELETE CASCADE,
  "token_hash" text NOT NULL,
  "label" text DEFAULT 'Client session' NOT NULL,
  "access" text DEFAULT 'edit' NOT NULL,
  "allow_voice" boolean DEFAULT true NOT NULL,
  "expires_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_by_user_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "planning_canvas_invite_links_access_check" CHECK ("access" IN ('view', 'comment', 'edit'))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "planning_canvas_invite_links_token_hash_uq" ON "planning_canvas_invite_links" ("token_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_invite_links_board_idx" ON "planning_canvas_invite_links" ("board_id", "revoked_at");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "planning_canvas_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "board_id" uuid NOT NULL REFERENCES "planning_canvases"("id") ON DELETE CASCADE,
  "title" text DEFAULT 'Canvas session' NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "started_by_user_id" text,
  "invite_link_id" uuid REFERENCES "planning_canvas_invite_links"("id") ON DELETE SET NULL,
  "started_at" timestamp with time zone DEFAULT now() NOT NULL,
  "ended_at" timestamp with time zone,
  "summary" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "planning_canvas_sessions_status_check" CHECK ("status" IN ('active', 'ended'))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_sessions_board_started_idx" ON "planning_canvas_sessions" ("board_id", "started_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_sessions_company_status_idx" ON "planning_canvas_sessions" ("company_id", "status");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "planning_canvas_session_attendees" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "session_id" uuid NOT NULL REFERENCES "planning_canvas_sessions"("id") ON DELETE CASCADE,
  "board_id" uuid NOT NULL REFERENCES "planning_canvases"("id") ON DELETE CASCADE,
  "kind" text NOT NULL,
  "user_id" text,
  "guest_name" text,
  "guest_email" text,
  "invite_link_id" uuid REFERENCES "planning_canvas_invite_links"("id") ON DELETE SET NULL,
  "guest_token_hash" text,
  "joined_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "left_at" timestamp with time zone,
  "crm_contact_id" text,
  "crm_contact_name" text,
  "crm_company_id" text,
  "crm_company_name" text,
  "crm_activity_id" text,
  "crm_linked_at" timestamp with time zone,
  "crm_linked_by_user_id" text,
  CONSTRAINT "planning_canvas_session_attendees_kind_check" CHECK ("kind" IN ('member', 'guest'))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_session_attendees_session_idx" ON "planning_canvas_session_attendees" ("session_id", "joined_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "planning_canvas_session_attendees_guest_token_hash_uq" ON "planning_canvas_session_attendees" ("guest_token_hash");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_session_attendees_email_idx" ON "planning_canvas_session_attendees" ("company_id", "guest_email");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "planning_canvas_session_recordings" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "session_id" uuid NOT NULL REFERENCES "planning_canvas_sessions"("id") ON DELETE CASCADE,
  "board_id" uuid NOT NULL REFERENCES "planning_canvases"("id") ON DELETE CASCADE,
  "asset_id" uuid NOT NULL REFERENCES "assets"("id") ON DELETE CASCADE,
  "title" text DEFAULT 'Session recording' NOT NULL,
  "mime_type" text NOT NULL,
  "byte_size" bigint NOT NULL,
  "duration_ms" integer,
  "recorded_by_user_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_session_recordings_session_idx" ON "planning_canvas_session_recordings" ("session_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_session_recordings_board_idx" ON "planning_canvas_session_recordings" ("board_id", "created_at");

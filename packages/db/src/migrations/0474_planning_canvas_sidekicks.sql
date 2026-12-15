SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Planning Canvas Sidekick presets (PAR-19775, plan PAR-14257 C and D 17): a saved
-- name, instruction and default format that is quoted into a board chat message.
-- Additive, no CHECK. Rollback: revert the code; the table stays.

CREATE TABLE IF NOT EXISTS "planning_canvas_sidekicks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "icon" text NOT NULL,
  "instruction" text NOT NULL,
  "default_format" text,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "archived_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_sidekicks_company_archived_idx" ON "planning_canvas_sidekicks" ("company_id", "archived_at");

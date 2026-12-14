SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Planning Canvas templates (PAR-19772, plan PAR-14257 C and D 7a): a stripped
-- snapshot of a board or one frame, personal or company. Additive, no CHECK.
-- Rollback: revert the code; the table stays.

CREATE TABLE IF NOT EXISTS "planning_canvas_templates" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "scope" text NOT NULL,
  "owner_user_id" text NOT NULL,
  "name" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "items" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "source_scope" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "archived_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_templates_company_scope_archived_idx" ON "planning_canvas_templates" ("company_id", "scope", "archived_at");

SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Planning Canvas wave 4 seam (PAR-21336, plan PAR-14257): a board theme and a company
-- palette. Additive, nullable, no CHECK. Rollback: revert the code; the column and table stay.

ALTER TABLE "planning_canvases" ADD COLUMN IF NOT EXISTS "theme" jsonb;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "planning_canvas_company_palettes" (
  "company_id" uuid PRIMARY KEY NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "theme" jsonb,
  "updated_by_user_id" text,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

-- M5 (PAR-16414, epic PAR-16409): partner-visible Canvases.
-- 1. planning_canvases.partner_project_access: what the partners of a project board's Shared Project get.
--    Default 'none' for every row, so no board becomes visible to anyone.
-- 2. planning_canvas_partner_shares: a direct share of one board with one linked partner company. A row
--    grants nothing unless the Partners plugin link between the two companies is active (checked on read).
-- Rollback (old code never reads either object):
--   DROP TABLE IF EXISTS "planning_canvas_partner_shares";
--   ALTER TABLE "planning_canvases" DROP CONSTRAINT IF EXISTS "planning_canvases_partner_project_access_check";
--   ALTER TABLE "planning_canvases" DROP COLUMN IF EXISTS "partner_project_access";
ALTER TABLE "planning_canvases" ADD COLUMN IF NOT EXISTS "partner_project_access" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "planning_canvases" DROP CONSTRAINT IF EXISTS "planning_canvases_partner_project_access_check";--> statement-breakpoint
ALTER TABLE "planning_canvases" ADD CONSTRAINT "planning_canvases_partner_project_access_check" CHECK ("partner_project_access" IN ('none', 'view', 'comment', 'edit'));--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "planning_canvas_partner_shares" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE cascade,
  "board_id" uuid NOT NULL REFERENCES "planning_canvases"("id") ON DELETE cascade,
  "partner_company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE cascade,
  "partner_link_id" text NOT NULL,
  "access" text DEFAULT 'view' NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "shared_by_user_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "planning_canvas_partner_shares_access_check" CHECK ("access" IN ('view', 'comment', 'edit')),
  CONSTRAINT "planning_canvas_partner_shares_status_check" CHECK ("status" IN ('active', 'revoked')),
  CONSTRAINT "planning_canvas_partner_shares_distinct_check" CHECK ("partner_company_id" <> "company_id")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "planning_canvas_partner_shares_board_partner_uq" ON "planning_canvas_partner_shares" ("board_id", "partner_company_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "planning_canvas_partner_shares_partner_status_idx" ON "planning_canvas_partner_shares" ("partner_company_id", "status");

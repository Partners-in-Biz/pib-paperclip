SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- M4 B0 (PAR-16427, plan PAR-16416 rev 3, section 5.1): Shared Projects with partner companies.
-- Inert until stage 1 code reads it, and the feature stays off unless PAPERCLIP_PARTNER_SHARED_PROJECTS=on.
-- The file runs in one transaction. On the two hot tables (issues, issue_comments) it only adds columns
-- with a constant default or nullable: no rewrite, no scan, no CHECK, no index, no foreign key. The lock
-- timeout above makes a busy table fail this migration instead of queueing every writer behind it.
-- Values in the three new columns are checked in the application; anything other than 'shared' is internal.
-- Forward only: there is no rollback SQL. Reverting the code leaves these objects in place, unread.
-- Removing them is a NEW migration with the next number (drop the three columns and the four tables, and
-- recreate the two plugin_core_read views below without the columns), never a hand-run script. Export project_partner_shares, issue_external_shares, issue_partner_comments
-- and project_partner_task_requests first: dropping deletes every share, shared copy, partner comment and
-- task proposal.
ALTER TABLE "issues" ADD COLUMN IF NOT EXISTS "external_visibility" text DEFAULT 'internal' NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN IF NOT EXISTS "visibility" text DEFAULT 'internal' NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN IF NOT EXISTS "external_shared_project_id" uuid;--> statement-breakpoint
-- The plugin_core_read views list every column of their table in table order (0450, drift guard AC-P16 in
-- server/src/__tests__/plugin-core-read-views.test.ts), so both are recreated with the new columns appended.
-- Same bodies and chat filter as 0450; CREATE OR REPLACE keeps the REVOKE from PUBLIC.
CREATE OR REPLACE VIEW "plugin_core_read"."issues" AS
SELECT
  i."id", i."company_id", i."project_id", i."goal_id", i."parent_id", i."title", i."description",
  i."status", i."priority", i."assignee_agent_id", i."created_by_agent_id", i."created_by_user_id",
  i."request_depth", i."billing_code", i."started_at", i."completed_at", i."cancelled_at",
  i."created_at", i."updated_at", i."issue_number", i."identifier", i."hidden_at",
  i."checkout_run_id", i."execution_run_id", i."execution_agent_name_key", i."execution_locked_at",
  i."assignee_user_id", i."assignee_adapter_overrides", i."execution_workspace_settings",
  i."project_workspace_id", i."execution_workspace_id", i."execution_workspace_preference",
  i."origin_kind", i."origin_id", i."origin_run_id", i."execution_policy", i."execution_state",
  i."origin_fingerprint", i."monitor_next_check_at", i."monitor_wake_requested_at",
  i."monitor_last_triggered_at", i."monitor_attempt_count", i."monitor_notes",
  i."monitor_scheduled_by", i."work_mode", i."source_trust", i."responsible_user_id",
  i."harness_kind", i."unblock_descriptor", i."blocked_transition_at",
  i."blocked_owner_notified_at", i."review_policy", i."status_version",
  i."last_status_decision_id", i."origin_identity_context_id",
  i."continuation_identity_context_id", i."conversation_agent_id", i."conversation_user_id",
  i."conversation_state", i."conversation_session_generation",
  i."conversation_boundary_comment_id", i."title_needs_generation", i."visibility",
  i."privacy_root_issue_id", i."privacy_parent_issue_id", i."workspace_binding_revision",
  i."workspace_selection", i."workspace_pending_selection", i."origin_issue_id",
  i."external_visibility"
FROM "public"."issues" i
WHERE i."conversation_agent_id" IS NULL;--> statement-breakpoint
CREATE OR REPLACE VIEW "plugin_core_read"."issue_comments" AS
SELECT
  c."id", c."company_id", c."issue_id", c."author_agent_id", c."author_user_id", c."body",
  c."created_at", c."updated_at", c."created_by_run_id", c."author_type", c."presentation",
  c."metadata", c."deleted_at", c."deleted_by_type", c."deleted_by_agent_id",
  c."deleted_by_user_id", c."deleted_by_run_id", c."source_trust", c."derived_author_agent_id",
  c."derived_created_by_run_id", c."derived_author_source", c."on_behalf_of_user_id",
  c."client_request_id", c."conversation_session_generation", c."origin",
  c."fast_response_request_id", c."visibility", c."external_shared_project_id"
FROM "public"."issue_comments" c
WHERE NOT EXISTS (
  SELECT 1 FROM "public"."issues" ci
  WHERE ci."id" = c."issue_id" AND ci."conversation_agent_id" IS NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "project_partner_shares" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL,
  "project_id" uuid NOT NULL,
  "partner_company_id" uuid NOT NULL,
  "partner_link_id" text NOT NULL,
  "role" text DEFAULT 'collaborator' NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "invited_by_user_id" text,
  "accepted_by_user_id" text,
  "accepted_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "project_partner_shares_company_fk" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE cascade,
  CONSTRAINT "project_partner_shares_company_project_fk" FOREIGN KEY ("company_id", "project_id") REFERENCES "projects"("company_id", "id") ON DELETE cascade,
  CONSTRAINT "project_partner_shares_partner_company_fk" FOREIGN KEY ("partner_company_id") REFERENCES "companies"("id") ON DELETE cascade,
  CONSTRAINT "project_partner_shares_role_check" CHECK ("role" IN ('viewer', 'collaborator')),
  CONSTRAINT "project_partner_shares_status_check" CHECK ("status" IN ('pending', 'active', 'revoked')),
  CONSTRAINT "project_partner_shares_distinct_check" CHECK ("partner_company_id" <> "company_id")
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "project_partner_shares_project_partner_uq" ON "project_partner_shares" ("project_id", "partner_company_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_partner_shares_partner_status_idx" ON "project_partner_shares" ("partner_company_id", "status");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "issue_external_shares" (
  "issue_id" uuid PRIMARY KEY NOT NULL,
  "company_id" uuid NOT NULL,
  "project_id" uuid NOT NULL,
  "shared_title" text NOT NULL,
  "shared_description" text,
  "shared_by_user_id" text NOT NULL,
  "shared_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "proposed_by_company_id" uuid,
  CONSTRAINT "issue_external_shares_company_issue_fk" FOREIGN KEY ("company_id", "issue_id") REFERENCES "issues"("company_id", "id") ON DELETE cascade,
  CONSTRAINT "issue_external_shares_proposed_by_company_fk" FOREIGN KEY ("proposed_by_company_id") REFERENCES "companies"("id") ON DELETE set null
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_external_shares_company_project_idx" ON "issue_external_shares" ("company_id", "project_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "issue_partner_comments" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL,
  "issue_id" uuid NOT NULL,
  "share_id" uuid NOT NULL,
  "author_user_id" text NOT NULL,
  "body" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_at" timestamp with time zone,
  "deleted_by_user_id" text,
  CONSTRAINT "issue_partner_comments_company_issue_fk" FOREIGN KEY ("company_id", "issue_id") REFERENCES "issues"("company_id", "id") ON DELETE cascade,
  CONSTRAINT "issue_partner_comments_share_fk" FOREIGN KEY ("share_id") REFERENCES "project_partner_shares"("id") ON DELETE cascade
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "issue_partner_comments_issue_created_at_idx" ON "issue_partner_comments" ("issue_id", "created_at");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "project_partner_task_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL,
  "share_id" uuid NOT NULL,
  "author_user_id" text NOT NULL,
  "title" text NOT NULL,
  "description" text,
  "priority" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "decided_by_user_id" text,
  "decided_at" timestamp with time zone,
  "accepted_issue_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "project_partner_task_requests_company_fk" FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE cascade,
  CONSTRAINT "project_partner_task_requests_share_fk" FOREIGN KEY ("share_id") REFERENCES "project_partner_shares"("id") ON DELETE cascade,
  CONSTRAINT "project_partner_task_requests_accepted_issue_fk" FOREIGN KEY ("accepted_issue_id") REFERENCES "issues"("id") ON DELETE set null,
  CONSTRAINT "project_partner_task_requests_status_check" CHECK ("status" IN ('pending', 'accepted', 'declined'))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_partner_task_requests_share_status_idx" ON "project_partner_task_requests" ("share_id", "status");

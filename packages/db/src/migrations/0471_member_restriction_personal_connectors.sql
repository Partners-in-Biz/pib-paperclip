SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Per-member opt-in allowing a restricted member to connect and use their own
-- personal (per_user) connectors and GitHub authorization without accessing
-- company/org connections or other members' credentials.
-- Additive NOT NULL boolean with constant DEFAULT false (PostgreSQL fast metadata-only add).
-- Forward only. Reverting the code leaves the column in place, unread. Removing it is a NEW migration.
ALTER TABLE "company_memberships" ADD COLUMN "restricted_allow_personal_connectors" boolean DEFAULT false NOT NULL;

-- PAR-16382 / PAR-16383 (Plan rev 2, Stage S1): per-organization guardrail for host AI sign-ins
-- and host-executed commands. Default true preserves all existing organizations and test fixtures;
-- non-admin organization creation writes false explicitly.
-- Rollback (old code never reads this column):
--   ALTER TABLE "companies" DROP COLUMN IF EXISTS "host_ai_login_allowed";
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "host_ai_login_allowed" boolean DEFAULT true NOT NULL;

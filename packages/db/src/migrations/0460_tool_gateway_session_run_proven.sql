-- PAR-15533 (plan PAR-14910 rev 3, T1): a gateway session records whether a run JWT for its own run
-- created it. Existing rows and every other creator read false, so they fail closed.
-- Undo: ALTER TABLE tool_gateway_sessions DROP COLUMN run_proven;
ALTER TABLE "tool_gateway_sessions" ADD COLUMN IF NOT EXISTS "run_proven" boolean DEFAULT false NOT NULL;

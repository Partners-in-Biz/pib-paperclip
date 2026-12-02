-- Gemini rollback for plugin-studio (PAR-16129, plan PAR-16114 Risks "Rollback"). Runbook: README "Rolling back Gemini".
--
-- Run ONLY with the Studio worker stopped (plugin disabled) and BEFORE the old version is installed: old code would
-- submit queued Gemini rows to Higgsfield and poll Higgsfield with Gemini interaction ids.
--
--   psql "$DATABASE_URL" -v schema=<studio plugin namespace, e.g. plugin_studio_e414325bb6> -f scripts/rollback-gemini.sql
--
-- One transaction. Safe to run twice: a second run changes nothing.
-- - queued Gemini rows (never sent to Google) -> failed / rolled_back, plus one credit_ledger refund of minus the
--   reserve, only where a reserve row exists (a queued row can lack one).
-- - submitting, submitted, storing, synthesizing Gemini rows (may have been charged) -> failed / rolled_back, no refund.
-- - succeeded and failed rows, and every non-Gemini row, are not touched.
\set ON_ERROR_STOP on
\if :{?schema}
\else
  \echo 'Set the schema: psql -v schema=<studio plugin namespace> -f scripts/rollback-gemini.sql'
  \quit
\endif

BEGIN;

INSERT INTO :"schema".credit_ledger (generation_id, kind, company_id, client_kind, client_ref, period, credits)
SELECT l.generation_id, 'refund', l.company_id, l.client_kind, l.client_ref, l.period, -l.credits
FROM :"schema".credit_ledger l
JOIN :"schema".generations g ON g.id = l.generation_id
WHERE g.provider = 'gemini' AND g.status = 'queued' AND l.kind = 'reserve'
ON CONFLICT (generation_id, kind) DO NOTHING;

UPDATE :"schema".generations
SET status = 'failed', error_code = 'rolled_back',
    error_message = 'Studio''s Gemini provider was rolled back before this job was sent. Nothing was charged, and its credits were returned.',
    finished_at = now(), updated_at = now()
WHERE provider = 'gemini' AND status = 'queued';

UPDATE :"schema".generations
SET status = 'failed', error_code = 'rolled_back',
    error_message = 'Studio''s Gemini provider was rolled back while this job ran. It may have been charged, so its credits stay spent.',
    finished_at = now(), updated_at = now()
WHERE provider = 'gemini' AND status IN ('submitting', 'submitted', 'storing', 'synthesizing');

COMMIT;

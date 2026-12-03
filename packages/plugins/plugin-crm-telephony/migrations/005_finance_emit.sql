-- Telephony finance emitter (PAR-16296, plan PAR-16281 Stage 6): ended calls and transcribed or summarised recordings
-- are reported once each to the finance ledger of the company. A finance_synced_at column is NULL until the row is sent
-- (or the host answered 409 for its key). A recording carries two: one for the transcript, one for the summary.
-- Additive only; older builds ignore the columns. The cutover is the time this migration ran: rows written before it
-- are never sent, so history is not counted twice. To backfill, an operator sets finance_emit_state.cutover back
-- (keys are deterministic, so a re-send is a no-op).
-- Rollback: reinstall the previous build; the columns and table are then unused and harmless (plugin migrations cannot drop them).
ALTER TABLE plugin_crm_telephony_40e33d0807.tel_calls ADD COLUMN finance_synced_at timestamptz;

ALTER TABLE plugin_crm_telephony_40e33d0807.tel_recordings
  ADD COLUMN finance_synced_at timestamptz,
  ADD COLUMN finance_summary_synced_at timestamptz;

CREATE INDEX tel_calls_finance_unsynced ON plugin_crm_telephony_40e33d0807.tel_calls (created_at) WHERE finance_synced_at IS NULL;
CREATE INDEX tel_recordings_finance_unsynced ON plugin_crm_telephony_40e33d0807.tel_recordings (created_at) WHERE finance_synced_at IS NULL;
CREATE INDEX tel_recordings_finance_summary_unsynced ON plugin_crm_telephony_40e33d0807.tel_recordings (created_at) WHERE finance_summary_synced_at IS NULL;

CREATE TABLE plugin_crm_telephony_40e33d0807.finance_emit_state (
  id integer PRIMARY KEY CHECK (id = 1),
  cutover timestamptz NOT NULL DEFAULT now()
);

INSERT INTO plugin_crm_telephony_40e33d0807.finance_emit_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

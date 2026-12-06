-- Telephony finance emitter parking (PAR-16727): a row that the host keeps rejecting (not 409) counts its failed
-- attempts and keeps the last error. After 5 attempts the row is parked: the emitter no longer selects it, so it cannot
-- hold back newer rows. A recording reports two events, so it has two pairs: finance_attempts/finance_error for the
-- transcript and finance_summary_attempts/finance_summary_error for the summary. To un-park a row after fixing its
-- cause, an operator sets its attempts back to 0. Additive only; older builds ignore the columns.
-- Rollback: reinstall the previous build; the columns are then unused and harmless (plugin migrations cannot drop them).
-- Parked rows are then retried every tick again, as before.
ALTER TABLE plugin_crm_telephony_40e33d0807.tel_calls
  ADD COLUMN finance_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN finance_error text;

ALTER TABLE plugin_crm_telephony_40e33d0807.tel_recordings
  ADD COLUMN finance_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN finance_error text,
  ADD COLUMN finance_summary_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN finance_summary_error text;

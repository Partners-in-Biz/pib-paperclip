-- Studio finance emitter parking (PAR-16727): a credit_ledger row that the host keeps rejecting (not 409) counts its
-- failed attempts in finance_attempts and keeps the last error in finance_error. After 5 attempts the row is parked: the
-- emitter no longer selects it, so it cannot hold back newer rows. To un-park a row after fixing its cause, an operator
-- sets finance_attempts back to 0. Additive only; older builds ignore the columns.
-- Rollback: reinstall the previous Studio build; the columns are then unused and harmless (plugin migrations cannot drop
-- them). Parked rows are then retried every tick again, as before.
ALTER TABLE plugin_studio_e414325bb6.credit_ledger
  ADD COLUMN finance_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN finance_error text;

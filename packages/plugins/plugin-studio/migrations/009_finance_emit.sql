-- Studio finance emitter (PAR-16292, plan PAR-16281 Stage 4): each credit_ledger row is reported once to the
-- finance ledger of the company. finance_synced_at is NULL until it is sent (or the host answered 409 for its key). Additive only; older
-- builds ignore the column. The cutover is the time this migration ran: rows written before it are never sent, so history
-- is not counted twice. To backfill the current month, an operator sets finance_emit_state.cutover back (keys are
-- deterministic, so a re-send is a no-op).
-- Rollback: reinstall the previous Studio build; the column and table are then unused and harmless (plugin migrations cannot drop them).
ALTER TABLE plugin_studio_e414325bb6.credit_ledger ADD COLUMN finance_synced_at timestamptz;

CREATE INDEX credit_ledger_finance_unsynced ON plugin_studio_e414325bb6.credit_ledger (created_at) WHERE finance_synced_at IS NULL;

CREATE TABLE plugin_studio_e414325bb6.finance_emit_state (
  id integer PRIMARY KEY CHECK (id = 1),
  cutover timestamptz NOT NULL DEFAULT now()
);

INSERT INTO plugin_studio_e414325bb6.finance_emit_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

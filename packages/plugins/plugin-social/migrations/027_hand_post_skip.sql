-- PAR-22481: a copy that waits to be posted by hand can be skipped. The row stays (status `skipped`) and keeps who,
-- when and why, so the content hash of the post and its sign-offs stand. `hand_card_key` is for the daily hand-post card.
-- Additive, no data changes. Rollback: revert the code only and keep this file; narrowing the CHECK fails once a
-- `skipped` row exists. Older code never publishes a skipped copy.

ALTER TABLE plugin_social_e70c4e79f2.destinations
  ADD COLUMN IF NOT EXISTS skipped_at timestamptz,
  ADD COLUMN IF NOT EXISTS skipped_by_kind text,
  ADD COLUMN IF NOT EXISTS skipped_by_id text,
  ADD COLUMN IF NOT EXISTS skip_reason text,
  ADD COLUMN IF NOT EXISTS hand_card_key text;

ALTER TABLE plugin_social_e70c4e79f2.destinations
  DROP CONSTRAINT IF EXISTS destinations_skipped_by_kind;

ALTER TABLE plugin_social_e70c4e79f2.destinations
  ADD CONSTRAINT destinations_skipped_by_kind CHECK (skipped_by_kind IS NULL OR skipped_by_kind IN ('person', 'agent', 'auto'));

ALTER TABLE plugin_social_e70c4e79f2.destinations
  DROP CONSTRAINT IF EXISTS destinations_status;

ALTER TABLE plugin_social_e70c4e79f2.destinations
  ADD CONSTRAINT destinations_status CHECK (status IN ('pending', 'publishing', 'retrying', 'awaiting_manual', 'published', 'failed', 'skipped'));

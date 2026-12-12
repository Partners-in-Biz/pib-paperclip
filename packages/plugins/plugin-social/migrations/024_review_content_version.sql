-- 0.26.0 (PAR-18527): every verdict also keeps the content version it was given on (the content hash without the time), so
-- scheduling and publishing check the pass of the Reviewer against what is published, also after the time changed.
-- Additive: older code ignores the column; rows written before it stay null and are compared by content_hash.
-- Rollback: leave the column in place.
ALTER TABLE plugin_social_e70c4e79f2.review_outcomes ADD COLUMN IF NOT EXISTS content_version text;

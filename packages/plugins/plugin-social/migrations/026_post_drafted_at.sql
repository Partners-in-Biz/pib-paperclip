-- When a post last went back to draft (PAR-22506): a person's TikTok consent given before that no longer counts.
-- Additive: older code ignores the column; null means the post never went back to draft.
ALTER TABLE plugin_social_e70c4e79f2.posts ADD COLUMN IF NOT EXISTS drafted_at timestamptz;

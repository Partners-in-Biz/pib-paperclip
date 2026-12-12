-- Phase 3 schema for PiB Books: launch playbooks and A+ Content bundles.
-- Additive CREATE TABLE only (no locks on existing tables); keep SQL comments free of apostrophes.

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.book_launch_kits (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  book_id text NOT NULL,
  social_posts jsonb NOT NULL DEFAULT '[]'::jsonb,
  email_sequence jsonb NOT NULL DEFAULT '[]'::jsonb,
  voice_trailer_script text NOT NULL DEFAULT '',
  aplus_modules jsonb NOT NULL DEFAULT '[]'::jsonb,
  spawned_issue_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS launch_kits_book_idx ON plugin_books_f36bbbb46a.book_launch_kits (company_id, book_id, updated_at DESC);

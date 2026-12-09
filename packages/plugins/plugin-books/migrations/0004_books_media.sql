-- Phase 4 schema for PiB Books: embedded cover and interior page artwork for Fixed-Layout EPUB and 300 DPI Print PDF.
-- Additive CREATE TABLE only (zero locks on existing tables); keep SQL comments free of apostrophes.

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.book_media (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  book_id text NOT NULL,
  role text NOT NULL DEFAULT 'page',
  page_number integer,
  mime text NOT NULL,
  width integer NOT NULL DEFAULT 0,
  height integer NOT NULL DEFAULT 0,
  bytes_len integer NOT NULL DEFAULT 0,
  base64_data text NOT NULL,
  source_studio_asset_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS book_media_book_role_idx ON plugin_books_f36bbbb46a.book_media (company_id, book_id, role, page_number);

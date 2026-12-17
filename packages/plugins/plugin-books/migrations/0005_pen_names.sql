-- Pen names: the author name on the cover, with a profile. Books link to one with pen_name_id.
-- Keep SQL comments free of apostrophes to satisfy host migration rules.

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.pen_names (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  imprint_id text,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  archived_at timestamptz,
  tagline text NOT NULL DEFAULT '',
  bio_short text NOT NULL DEFAULT '' CHECK (char_length(bio_short) <= 400),
  bio_long text NOT NULL DEFAULT '',
  about_the_author text NOT NULL DEFAULT '',
  genres jsonb NOT NULL DEFAULT '[]'::jsonb,
  voice_guide text NOT NULL DEFAULT '',
  style_notes text NOT NULL DEFAULT '',
  headshot_asset_id text,
  logo_asset_id text,
  website_url text,
  author_central_urls jsonb NOT NULL DEFAULT '{}'::jsonb,
  mailing_list_url text,
  socials jsonb NOT NULL DEFAULT '[]'::jsonb,
  client_kind text,
  client_ref text,
  client_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pen_names_company_status_idx ON plugin_books_f36bbbb46a.pen_names (company_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS pen_names_active_name_uq ON plugin_books_f36bbbb46a.pen_names (company_id, lower(trim(name))) WHERE status = 'active';

ALTER TABLE plugin_books_f36bbbb46a.books ADD COLUMN IF NOT EXISTS pen_name_id text;
CREATE INDEX IF NOT EXISTS books_pen_name_idx ON plugin_books_f36bbbb46a.books (company_id, pen_name_id);

-- Backfill 1: one pen name per company and normalised imprint pen name; the oldest imprint wins.
INSERT INTO plugin_books_f36bbbb46a.pen_names (id, company_id, imprint_id, name, bio_long, client_kind, client_ref, client_name)
SELECT DISTINCT ON (i.company_id, lower(trim(i.pen_name)))
  'pn_' || i.id, i.company_id, i.id, trim(i.pen_name), i.bio, i.client_kind, i.client_ref, i.client_name
FROM plugin_books_f36bbbb46a.imprints i
WHERE trim(i.pen_name) <> ''
ORDER BY i.company_id, lower(trim(i.pen_name)), i.created_at, i.id
ON CONFLICT DO NOTHING;

-- Backfill 2: books whose imprint pen name matches, when the author is blank or the same name.
UPDATE plugin_books_f36bbbb46a.books b
SET pen_name_id = p.id
FROM plugin_books_f36bbbb46a.imprints i, plugin_books_f36bbbb46a.pen_names p
WHERE b.imprint_id = i.id
  AND p.company_id = i.company_id
  AND lower(trim(p.name)) = lower(trim(i.pen_name))
  AND (trim(b.author_name) = '' OR lower(trim(b.author_name)) = lower(trim(p.name)))
  AND b.pen_name_id IS NULL;

-- Backfill 3: books with no imprint link only when exactly one active pen name in the company matches the author.
UPDATE plugin_books_f36bbbb46a.books b
SET pen_name_id = p.id
FROM plugin_books_f36bbbb46a.pen_names p
WHERE b.imprint_id IS NULL
  AND b.pen_name_id IS NULL
  AND trim(b.author_name) <> ''
  AND p.company_id = b.company_id
  AND p.status = 'active'
  AND lower(trim(p.name)) = lower(trim(b.author_name))
  AND (
    SELECT count(*) FROM plugin_books_f36bbbb46a.pen_names q
    WHERE q.company_id = b.company_id AND q.status = 'active' AND lower(trim(q.name)) = lower(trim(b.author_name))
  ) = 1;

-- Backfill 4: linked books with a blank author get the pen name as their cached author.
UPDATE plugin_books_f36bbbb46a.books b
SET author_name = p.name
FROM plugin_books_f36bbbb46a.pen_names p
WHERE b.pen_name_id = p.id
  AND p.company_id = b.company_id
  AND trim(b.author_name) = '';

-- Initial schema for PiB Books and Amazon KDP publishing empire.
-- Keep SQL comments free of apostrophes to satisfy host migration rules.

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.imprints (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  name text NOT NULL,
  pen_name text NOT NULL DEFAULT '',
  tagline text NOT NULL DEFAULT '',
  bio text NOT NULL DEFAULT '',
  brand_kit_id text,
  default_marketplace text NOT NULL DEFAULT 'US',
  default_currency text NOT NULL DEFAULT 'USD',
  client_kind text,
  client_ref text,
  client_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS imprints_company_idx ON plugin_books_f36bbbb46a.imprints (company_id, created_at DESC);

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.series (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  imprint_id text,
  title text NOT NULL,
  subtitle text NOT NULL DEFAULT '',
  format text NOT NULL DEFAULT 'comic',
  description text NOT NULL DEFAULT '',
  style_guide text NOT NULL DEFAULT '',
  reference_asset_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  target_books integer NOT NULL DEFAULT 3,
  amazon_series_url text,
  canvas_board_id text,
  project_id text,
  client_kind text,
  client_ref text,
  client_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS series_company_idx ON plugin_books_f36bbbb46a.series (company_id, created_at DESC);

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.books (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  imprint_id text,
  series_id text,
  series_order integer,
  title text NOT NULL,
  subtitle text NOT NULL DEFAULT '',
  author_name text NOT NULL DEFAULT '',
  format text NOT NULL DEFAULT 'comic',
  status text NOT NULL DEFAULT 'idea',
  language text NOT NULL DEFAULT 'en',
  description_html text NOT NULL DEFAULT '',
  categories jsonb NOT NULL DEFAULT '[]'::jsonb,
  keywords jsonb NOT NULL DEFAULT '[]'::jsonb,
  trim_size text NOT NULL DEFAULT '6.625x10.25',
  paper_stock text NOT NULL DEFAULT 'premium_color',
  bleed boolean NOT NULL DEFAULT true,
  target_pages integer NOT NULL DEFAULT 36,
  list_price_cents integer NOT NULL DEFAULT 999,
  ebook_price_cents integer NOT NULL DEFAULT 499,
  currency text NOT NULL DEFAULT 'USD',
  ai_disclosure jsonb NOT NULL DEFAULT '{}'::jsonb,
  cover_asset_id text,
  wrap_cover_asset_id text,
  aplus_asset_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  bundle_book_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  asin text,
  isbn text,
  kdp_url text,
  bsr integer,
  rating numeric(3, 2),
  review_count integer NOT NULL DEFAULT 0,
  kdp_select_enrolled boolean NOT NULL DEFAULT false,
  canvas_board_id text,
  project_id text,
  pipeline_issue_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  client_kind text,
  client_ref text,
  client_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS books_company_status_idx ON plugin_books_f36bbbb46a.books (company_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS books_series_idx ON plugin_books_f36bbbb46a.books (company_id, series_id, series_order);

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.book_bible_entries (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  book_id text,
  series_id text,
  entry_type text NOT NULL DEFAULT 'character',
  name text NOT NULL,
  summary text NOT NULL DEFAULT '',
  visual_prompt text NOT NULL DEFAULT '',
  reference_asset_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bible_book_idx ON plugin_books_f36bbbb46a.book_bible_entries (company_id, book_id);
CREATE INDEX IF NOT EXISTS bible_series_idx ON plugin_books_f36bbbb46a.book_bible_entries (company_id, series_id);

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.book_chapters (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  book_id text NOT NULL,
  position integer NOT NULL,
  title text NOT NULL,
  outline text NOT NULL DEFAULT '',
  content_md text NOT NULL DEFAULT '',
  word_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'outline',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chapters_book_pos_idx ON plugin_books_f36bbbb46a.book_chapters (company_id, book_id, position);

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.book_pages (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  book_id text NOT NULL,
  page_number integer NOT NULL,
  layout_template text NOT NULL DEFAULT 'dynamic-3',
  gutter_style text NOT NULL DEFAULT 'clean',
  art_style text NOT NULL DEFAULT 'watercolor-comic',
  panels jsonb NOT NULL DEFAULT '[]'::jsonb,
  reference_asset_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  prompt_override text NOT NULL DEFAULT '',
  studio_asset_id text,
  svg_asset_id text,
  status text NOT NULL DEFAULT 'scripted',
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pages_book_num_idx ON plugin_books_f36bbbb46a.book_pages (company_id, book_id, page_number);

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.book_research (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  niche text NOT NULL,
  format text NOT NULL DEFAULT 'comic',
  marketplace text NOT NULL DEFAULT 'US',
  demand_score integer NOT NULL DEFAULT 50,
  competition_score integer NOT NULL DEFAULT 50,
  profit_score integer NOT NULL DEFAULT 50,
  avg_bsr integer,
  avg_reviews integer,
  avg_price_cents integer,
  recommended_categories jsonb NOT NULL DEFAULT '[]'::jsonb,
  recommended_keywords jsonb NOT NULL DEFAULT '[]'::jsonb,
  competitors jsonb NOT NULL DEFAULT '[]'::jsonb,
  review_gaps text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'draft',
  promoted_book_id text,
  promoted_series_id text,
  canvas_board_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS research_company_idx ON plugin_books_f36bbbb46a.book_research (company_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.kdp_royalties (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  book_id text,
  asin text NOT NULL DEFAULT '',
  title text NOT NULL DEFAULT '',
  marketplace text NOT NULL DEFAULT 'US',
  edition text NOT NULL DEFAULT 'ebook',
  period_date text NOT NULL,
  units_sold integer NOT NULL DEFAULT 0,
  kenp_read integer NOT NULL DEFAULT 0,
  royalty_cents integer NOT NULL DEFAULT 0,
  kenp_payout_cents integer NOT NULL DEFAULT 0,
  ad_spend_cents integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'USD',
  source text NOT NULL DEFAULT 'csv_import',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS royalties_company_date_idx ON plugin_books_f36bbbb46a.kdp_royalties (company_id, period_date DESC);
CREATE INDEX IF NOT EXISTS royalties_book_idx ON plugin_books_f36bbbb46a.kdp_royalties (company_id, book_id);

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.kdp_connector_config (
  company_id text PRIMARY KEY,
  kdp_account_label text NOT NULL DEFAULT '',
  default_marketplace text NOT NULL DEFAULT 'US',
  research_provider text NOT NULL DEFAULT 'manual',
  amazon_ads_profile_id text NOT NULL DEFAULT '',
  browser_assist_enabled boolean NOT NULL DEFAULT false,
  daily_publish_cap integer NOT NULL DEFAULT 3,
  last_royalty_sync_at timestamptz,
  last_rank_sync_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

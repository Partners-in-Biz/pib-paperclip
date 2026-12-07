-- PAR-16197 T1 (Release B, stop-first): paged key-page link crawls, Google Business snapshots, and the switch_log CHECK fix.
-- Additive: three new tables (each with company_id, a (company_id, ...) index and ON DELETE CASCADE from sprints; edges
-- cascade from their crawl) and a wider switch_log CHECK. Existing rows are not touched.
--
-- switch_log fix: 021 allowed only geo, ga4 and chunks, but the code also logs geoWeekly, growthScout and videoRepurpose, so
-- switching one of those threw after the column had changed and the trail row was lost. The CHECK is replaced NOT VALID
-- (brief lock, no scan), then validated (scan under a lighter lock). Every old value is still allowed.
--
-- Rollback (old code ignores the new tables; the wider CHECK accepts every old value, so nothing has to be undone). To remove
-- them anyway, after rolling the plugin back:
--   DROP TABLE plugin_seo_8099f8879a.link_key_edges;
--   DROP TABLE plugin_seo_8099f8879a.link_crawls;
--   DROP TABLE plugin_seo_8099f8879a.gbp_snapshots;
-- Keep the wider CHECK: narrowing it again fails on any geoWeekly/growthScout/videoRepurpose row logged since.

ALTER TABLE plugin_seo_8099f8879a.switch_log DROP CONSTRAINT switch_log_feature_check;
ALTER TABLE plugin_seo_8099f8879a.switch_log ADD CONSTRAINT switch_log_feature_check
  CHECK (feature IN ('geo', 'ga4', 'chunks', 'geoWeekly', 'growthScout', 'videoRepurpose')) NOT VALID;
ALTER TABLE plugin_seo_8099f8879a.switch_log VALIDATE CONSTRAINT switch_log_feature_check;

-- One internal-link crawl of a sprint, run in slices. The first slice pins the crawl list (home + sitemap URLs) and the key
-- pages; later slices read them from here, never from the sitemap. complete is null while running, then NOT had_skip.
CREATE TABLE plugin_seo_8099f8879a.link_crawls (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  sprint_id text NOT NULL REFERENCES plugin_seo_8099f8879a.sprints (id) ON DELETE CASCADE,
  crawl_list jsonb NOT NULL DEFAULT '[]'::jsonb,
  key_pages jsonb NOT NULL DEFAULT '[]'::jsonb,
  had_skip boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  complete boolean
);

CREATE INDEX link_crawls_sprint ON plugin_seo_8099f8879a.link_crawls (company_id, sprint_id, started_at DESC);

-- A link found by a crawl whose target is one of its pinned key pages. The key makes a replayed slice add nothing twice.
CREATE TABLE plugin_seo_8099f8879a.link_key_edges (
  crawl_id text NOT NULL REFERENCES plugin_seo_8099f8879a.link_crawls (id) ON DELETE CASCADE,
  company_id text NOT NULL,
  target_url text NOT NULL,
  source_url text NOT NULL,
  PRIMARY KEY (crawl_id, target_url, source_url)
);

CREATE INDEX link_key_edges_company ON plugin_seo_8099f8879a.link_key_edges (company_id, crawl_id);

-- Google Business Profile numbers for one location on one day, recorded by an agent, a person or the client. Business facts
-- only: no reviewer names, no review texts. recorded_by is an actor id.
CREATE TABLE plugin_seo_8099f8879a.gbp_snapshots (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  sprint_id text NOT NULL REFERENCES plugin_seo_8099f8879a.sprints (id) ON DELETE CASCADE,
  location text NOT NULL,
  recorded_on date NOT NULL,
  primary_category text,
  website_url text,
  rating real,
  reviews_total integer,
  unreplied_over_48h integer,
  source text NOT NULL,
  recorded_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT gbp_snapshots_day UNIQUE (sprint_id, location, recorded_on),
  CONSTRAINT gbp_snapshots_source_check CHECK (source IN ('client', 'person', 'agent')),
  CONSTRAINT gbp_snapshots_rating_check CHECK (rating IS NULL OR (rating >= 0 AND rating <= 5)),
  CONSTRAINT gbp_snapshots_counts_check CHECK ((reviews_total IS NULL OR reviews_total >= 0) AND (unreplied_over_48h IS NULL OR unreplied_over_48h >= 0))
);

CREATE INDEX gbp_snapshots_sprint ON plugin_seo_8099f8879a.gbp_snapshots (company_id, sprint_id, location, recorded_on DESC);

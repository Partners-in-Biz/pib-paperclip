-- 0.57.0: 2026 SEO/GEO/AEO upgrades (Semantic SEO topical map, Bing AI Performance Report
-- imports, and deploy-anchored optimization measurement).
-- Additive: older code ignores the new columns and table. Rollback: leave them in place.

ALTER TABLE plugin_seo_8099f8879a.sprints
  ADD COLUMN IF NOT EXISTS topical_map jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE plugin_seo_8099f8879a.optimizations
  ADD COLUMN IF NOT EXISTS deployed_at timestamptz;

CREATE TABLE plugin_seo_8099f8879a.bing_ai_reports (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  sprint_id text NOT NULL REFERENCES plugin_seo_8099f8879a.sprints(id) ON DELETE CASCADE,
  client_kind text,
  client_ref text,
  reported_on date NOT NULL,
  period_start date,
  period_end date,
  total_citations integer NOT NULL DEFAULT 0,
  avg_cited_pages real,
  grounding_queries jsonb NOT NULL DEFAULT '[]'::jsonb,
  cited_pages jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text,
  recorded_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bing_ai_reports_sprint_date_idx
  ON plugin_seo_8099f8879a.bing_ai_reports (company_id, sprint_id, reported_on DESC);

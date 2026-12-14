CREATE TABLE IF NOT EXISTS plugin_crm_832258244c.growth_partners (
  company_id text NOT NULL,
  client_kind text NOT NULL,
  client_ref text NOT NULL,
  level text,
  stage smallint NOT NULL,
  stage_since timestamptz NOT NULL DEFAULT now(),
  delivery_since timestamptz,
  exited_at timestamptz,
  exit_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, client_kind, client_ref),
  CONSTRAINT growth_partners_kind CHECK (client_kind IN ('company', 'contact')),
  CONSTRAINT growth_partners_level CHECK (level IS NULL OR level IN ('A', 'B', 'C')),
  CONSTRAINT growth_partners_stage CHECK (stage BETWEEN 0 AND 9)
);

CREATE TABLE IF NOT EXISTS plugin_crm_832258244c.growth_partner_stage_events (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  client_kind text NOT NULL,
  client_ref text NOT NULL,
  from_stage smallint,
  to_stage smallint,
  kind text NOT NULL,
  reason text,
  actor text,
  at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT growth_partner_stage_events_kind CHECK (kind IN ('stage', 'exit'))
);

CREATE INDEX IF NOT EXISTS growth_partner_stage_events_client ON plugin_crm_832258244c.growth_partner_stage_events (company_id, client_kind, client_ref, at);

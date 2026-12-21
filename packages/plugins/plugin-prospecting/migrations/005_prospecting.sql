-- Prospecting schema 005 (plan PAR-20807 rev 4 sections 17.4 and 17.7, PAR-21470 17.12 items 10 and 15, ticket W2-16, PAR-21563). Never edit this file once it may have run: add the next number.
-- The lead-data spend ledger with one authoritative pilot counter. Monthly caps are cut (17.12 item 15).
-- spend_caps: one counter row per company and cap key (only pilot). No row reads as cap 0, so every paid call is refused until the owner sets a cap.
--   The cap stays 0 until PAR-21502 (H-N1) records the answer of Peet. open_ids holds the ledger ids the counter has counted and not yet settled,
--   so the sweeper can tell a reservation the counter took from one it never took (the process died between the two reserve statements).
-- spend_ledger: one row per paid call (kind call) or per purchase a person records (kind manual). Gross ZAR cents; a USD price keeps its amount,
--   the rate and the day of the rate. A settled amount is never above the reserve (CHECK).
-- source_runs.cost_cents (settled spend of the run) and cap_cents (optional per-run limit). adapter_settings: the vendor slot of W2-18, every row off.
-- Additive for 0.18.0: its run and candidate inserts name none of the new columns and still pass every check (tests/spend.pg.spec.ts runs them).
-- Rollback: reinstall 0.18.0 and leave the schema. 0.18.0 never reads these columns or tables, and no paid call exists before this release.
-- Single statements only: no WITH, no transaction.
CREATE TABLE plugin_prospecting_8ed884ee55.spend_caps (
  company_id text NOT NULL,
  cap_key text NOT NULL,
  cap_cents integer NOT NULL DEFAULT 0,
  spent_cents integer NOT NULL DEFAULT 0,
  open_ids text[] NOT NULL DEFAULT '{}'::text[],
  set_by text,
  set_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, cap_key),
  CONSTRAINT spend_caps_key CHECK (cap_key IN ('pilot')),
  CONSTRAINT spend_caps_amounts CHECK (cap_cents >= 0 AND spent_cents >= 0)
);

CREATE TABLE plugin_prospecting_8ed884ee55.spend_ledger (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  cap_key text NOT NULL DEFAULT 'pilot',
  kind text NOT NULL,
  source_key text NOT NULL,
  run_id text REFERENCES plugin_prospecting_8ed884ee55.source_runs (id) ON DELETE SET NULL,
  units integer NOT NULL DEFAULT 1,
  reserved_cents integer NOT NULL,
  settled_cents integer,
  status text NOT NULL,
  reason text,
  price_currency text NOT NULL DEFAULT 'ZAR',
  price_minor integer NOT NULL,
  fx_rate numeric(12, 6),
  fx_date date,
  note text,
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT spend_ledger_key CHECK (cap_key IN ('pilot')),
  CONSTRAINT spend_ledger_kind CHECK (kind IN ('call', 'manual')),
  CONSTRAINT spend_ledger_source CHECK (source_key ~ '^[a-z0-9_:-]{1,80}$'),
  CONSTRAINT spend_ledger_status CHECK (status IN ('reserved', 'settled', 'released', 'refused')),
  CONSTRAINT spend_ledger_units CHECK (units >= 1),
  CONSTRAINT spend_ledger_amounts CHECK (reserved_cents >= 0 AND price_minor >= 0),
  CONSTRAINT spend_ledger_settle CHECK ((status = 'settled') = (settled_cents IS NOT NULL) AND (settled_cents IS NULL OR settled_cents BETWEEN 0 AND reserved_cents)),
  CONSTRAINT spend_ledger_currency CHECK (price_currency IN ('ZAR', 'USD') AND (price_currency = 'ZAR' OR (fx_rate > 0 AND fx_date IS NOT NULL)))
);

CREATE INDEX spend_ledger_company ON plugin_prospecting_8ed884ee55.spend_ledger (company_id, created_at);

CREATE INDEX spend_ledger_reserved ON plugin_prospecting_8ed884ee55.spend_ledger (created_at) WHERE status = 'reserved';

CREATE INDEX spend_ledger_run ON plugin_prospecting_8ed884ee55.spend_ledger (run_id) WHERE run_id IS NOT NULL;

ALTER TABLE plugin_prospecting_8ed884ee55.source_runs
  ADD COLUMN cost_cents integer NOT NULL DEFAULT 0,
  ADD COLUMN cap_cents integer,
  ADD CONSTRAINT source_runs_cost CHECK (cost_cents >= 0 AND (cap_cents IS NULL OR cap_cents >= 0));

-- The vendor slot (G3, W2-18): a vendor adapter runs only with its row enabled and a cap above zero. A person writes these rows.
CREATE TABLE plugin_prospecting_8ed884ee55.adapter_settings (
  company_id text NOT NULL,
  adapter_key text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  cap_cents integer NOT NULL DEFAULT 0,
  set_by text NOT NULL,
  set_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, adapter_key),
  CONSTRAINT adapter_settings_key CHECK (adapter_key ~ '^provider:[a-z0-9_-]+$'),
  CONSTRAINT adapter_settings_cap CHECK (cap_cents >= 0)
);

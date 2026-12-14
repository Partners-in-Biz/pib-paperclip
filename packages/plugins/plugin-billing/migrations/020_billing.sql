-- Percentage lines (profit share, commission) and supporting sources on invoice and quote lines (PAR-19490).
-- A percentage line stores its computed amount in unit_amount_minor with quantity 1, so totals, VAT, the ledger
-- and payment links read it like any fixed line. Every new column is nullable or defaults to 'fixed', so an old
-- INSERT without these columns still makes a valid fixed line (rollback: drop the constraints, then the columns).

ALTER TABLE plugin_billing_287195dc99.invoice_lines
  ADD COLUMN IF NOT EXISTS line_kind text NOT NULL DEFAULT 'fixed',
  ADD COLUMN IF NOT EXISTS rate_bp integer,
  ADD COLUMN IF NOT EXISTS base_kind text,
  ADD COLUMN IF NOT EXISTS base_amount_minor bigint,
  ADD COLUMN IF NOT EXISTS source_label text,
  ADD COLUMN IF NOT EXISTS source_url text,
  ADD COLUMN IF NOT EXISTS source_ref text,
  ADD COLUMN IF NOT EXISTS source_file_key text,
  ADD COLUMN IF NOT EXISTS source_file_name text,
  ADD COLUMN IF NOT EXISTS source_file_mime text,
  ADD COLUMN IF NOT EXISTS source_file_bytes integer;

ALTER TABLE plugin_billing_287195dc99.invoice_lines
  ADD CONSTRAINT invoice_lines_line_kind CHECK (line_kind IN ('fixed', 'percentage')),
  ADD CONSTRAINT invoice_lines_base_kind CHECK (base_kind IS NULL OR base_kind IN ('gross_profit', 'attributed_revenue')),
  ADD CONSTRAINT invoice_lines_percentage_fields CHECK (
    (line_kind = 'fixed' AND rate_bp IS NULL AND base_kind IS NULL AND base_amount_minor IS NULL)
    OR (line_kind = 'percentage' AND quantity = 1 AND rate_bp >= 1 AND rate_bp <= 10000 AND base_kind IS NOT NULL
        AND base_amount_minor >= 0 AND (source_file_key IS NOT NULL OR source_url IS NOT NULL OR source_ref IS NOT NULL))
  ),
  ADD CONSTRAINT invoice_lines_source_file CHECK (
    source_file_key IS NOT NULL OR (source_file_name IS NULL AND source_file_mime IS NULL AND source_file_bytes IS NULL)
  );

ALTER TABLE plugin_billing_287195dc99.quote_lines
  ADD COLUMN IF NOT EXISTS line_kind text NOT NULL DEFAULT 'fixed',
  ADD COLUMN IF NOT EXISTS rate_bp integer,
  ADD COLUMN IF NOT EXISTS base_kind text,
  ADD COLUMN IF NOT EXISTS base_amount_minor bigint,
  ADD COLUMN IF NOT EXISTS source_label text,
  ADD COLUMN IF NOT EXISTS source_url text,
  ADD COLUMN IF NOT EXISTS source_ref text,
  ADD COLUMN IF NOT EXISTS source_file_key text,
  ADD COLUMN IF NOT EXISTS source_file_name text,
  ADD COLUMN IF NOT EXISTS source_file_mime text,
  ADD COLUMN IF NOT EXISTS source_file_bytes integer;

ALTER TABLE plugin_billing_287195dc99.quote_lines
  ADD CONSTRAINT quote_lines_line_kind CHECK (line_kind IN ('fixed', 'percentage')),
  ADD CONSTRAINT quote_lines_base_kind CHECK (base_kind IS NULL OR base_kind IN ('gross_profit', 'attributed_revenue')),
  ADD CONSTRAINT quote_lines_percentage_fields CHECK (
    (line_kind = 'fixed' AND rate_bp IS NULL AND base_kind IS NULL AND base_amount_minor IS NULL)
    OR (line_kind = 'percentage' AND quantity = 1 AND rate_bp >= 1 AND rate_bp <= 10000 AND base_kind IS NOT NULL
        AND base_amount_minor >= 0 AND (source_file_key IS NOT NULL OR source_url IS NOT NULL OR source_ref IS NOT NULL))
  ),
  ADD CONSTRAINT quote_lines_source_file CHECK (
    source_file_key IS NOT NULL OR (source_file_name IS NULL AND source_file_mime IS NULL AND source_file_bytes IS NULL)
  );

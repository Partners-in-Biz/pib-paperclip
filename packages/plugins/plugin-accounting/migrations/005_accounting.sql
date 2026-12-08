-- Accounting 0.6 (PAR-16199 T3a): PDF pre-read. One row per uploaded PDF statement when the pdfPreRead switch of the company is on.
-- status: queued (waiting), reading (claimed or skimmed and waiting for the zoom), drafted (checks passed, draft_csv set),
-- failed (the agent reads the file itself), expired. Additive only: nothing here changes an existing table.

CREATE TABLE plugin_accounting_03d0185a67.pdf_reads (
  company_id text NOT NULL,
  object_key text NOT NULL,
  batch_id text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  attempts integer NOT NULL DEFAULT 0,
  next_try_at timestamptz NOT NULL DEFAULT now(),
  claim_token text,
  claimed_until timestamptz,
  draft_csv text,
  checks jsonb,
  pages integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (company_id, object_key),
  CONSTRAINT pdf_reads_status CHECK (status IN ('queued', 'reading', 'drafted', 'failed', 'expired')),
  CONSTRAINT pdf_reads_draft_size CHECK (draft_csv IS NULL OR octet_length(draft_csv) <= 1048576)
);

CREATE INDEX pdf_reads_due ON plugin_accounting_03d0185a67.pdf_reads (status, next_try_at);

CREATE INDEX pdf_reads_batch ON plugin_accounting_03d0185a67.pdf_reads (company_id, batch_id);

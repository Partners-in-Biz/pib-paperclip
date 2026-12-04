ALTER TABLE plugin_billing_287195dc99.bills
  ADD COLUMN IF NOT EXISTS partner_source_company_id text,
  ADD COLUMN IF NOT EXISTS partner_invoice_id text,
  ADD COLUMN IF NOT EXISTS partner_link_id text,
  ADD COLUMN IF NOT EXISTS partner_payment_status text;

CREATE UNIQUE INDEX IF NOT EXISTS bills_partner_invoice ON plugin_billing_287195dc99.bills (company_id, partner_source_company_id, partner_invoice_id) WHERE partner_invoice_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS bills_partner_source ON plugin_billing_287195dc99.bills (partner_source_company_id, partner_invoice_id) WHERE partner_invoice_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS plugin_billing_287195dc99.partner_crm_bindings (
  company_id text NOT NULL,
  link_id text NOT NULL,
  partner_company_id text NOT NULL,
  crm_company_id text NOT NULL,
  crm_company_name text,
  auto_mirror_invoices boolean NOT NULL DEFAULT true,
  bound boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, link_id)
);

CREATE INDEX IF NOT EXISTS partner_crm_bindings_crm ON plugin_billing_287195dc99.partner_crm_bindings (company_id, crm_company_id) WHERE bound;

ALTER TABLE plugin_billing_287195dc99.pops
  DROP CONSTRAINT pops_source,
  ADD CONSTRAINT pops_source CHECK (source IN ('email', 'upload', 'agent', 'partner'));

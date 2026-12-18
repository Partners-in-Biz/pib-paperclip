-- Company country on the CRM copy (PAR-20856, plan PAR-20807 rev 3 section 7, W1-29; B4). Never edit this file once it may have run: add the next number.
-- Additive only: one nullable column with no default. Campaigns 0.44.0 and kit 0.44.0 neither name nor read it, so their company upsert runs unchanged.
-- Filled by the companyCountry option of the kit projection (CRM 0.67.0 sends the country custom field of each CRM company); read by the basis verdict (a ZA company country forces ZA rules).
-- Rollback: reinstall the previous version (0.44.0). It ignores the column, so no SQL runs and no data is touched.

ALTER TABLE plugin_campaigns_d355219713.crm_companies ADD COLUMN IF NOT EXISTS country text;

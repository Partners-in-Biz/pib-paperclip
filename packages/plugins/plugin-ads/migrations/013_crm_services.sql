-- Client service gating (PAR-18735): project CRM client_profiles.services onto crm_companies
-- so Ads refuses client work unless "ads" is explicitly enabled on the client profile.
-- Additive: older code ignores the column; null/empty fails closed (service off by default).
ALTER TABLE plugin_ads_caac8387d2.crm_companies ADD COLUMN IF NOT EXISTS services jsonb;

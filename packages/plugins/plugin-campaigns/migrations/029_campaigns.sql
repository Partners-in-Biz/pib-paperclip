INSERT INTO plugin_campaigns_d355219713.suppressed_domains (company_id, domain, sender_key, reason, source, created_by)
VALUES ('b2b8f471-edba-4d05-abce-f15e99a94d9a', 'ahslaw.co.za', '', 'Client: AHS Law is never cold-contacted (16 Nov rule, PAR-20825)', 'migration:PAR-20825', NULL)
ON CONFLICT (company_id, domain, sender_key) DO NOTHING;

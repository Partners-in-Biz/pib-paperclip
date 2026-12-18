-- Prospecting schema 002 (plan PAR-20807 rev 3, 5.2 step 5, ticket W1-22, PAR-20840): promotion into the CRM. Never edit this file once it may have run: add the next number.
-- Additive only: two nullable columns with no default and one partial index. Prospecting 0.9.0 neither names nor reads them, so its inserts and reads run unchanged.
-- promotion_approval is the Campaigns approval (issue id) a candidate was promoted under, and promotion_key is the idempotency key of that
-- approval and candidate (sha256 hex of the approval id, a line break and the candidate id). A candidate goes `promoting` with both set in one statement, and
-- `promoted` once the CRM projection shows the contact with the outbound tag of the ICP.
-- Rollback: reinstall 0.9.0. It ignores both columns. `promoting` and `promoted` rows were already allowed by 001 and stay out of the
-- tranche (only `accepted` rows count). Nothing needs undoing before that.

ALTER TABLE plugin_prospecting_8ed884ee55.candidates ADD COLUMN promotion_approval text;

ALTER TABLE plugin_prospecting_8ed884ee55.candidates ADD COLUMN promotion_key text;

CREATE INDEX candidates_promotion ON plugin_prospecting_8ed884ee55.candidates (company_id, icp_id, promotion_approval) WHERE promotion_approval IS NOT NULL;

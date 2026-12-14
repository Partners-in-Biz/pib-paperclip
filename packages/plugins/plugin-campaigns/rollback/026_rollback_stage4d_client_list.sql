-- ROLLBACK PATCH ONLY (plan PAR-9192 revision 2, section 6, Stages 4c and 4d, PAR-9245). Never copy this into migrations/ on the forward line.
-- It ships only in the rollback patch release (rollback/README.md): code older than Stage 4d either refuses a client_list
-- campaign before approval (4c) or reads client_list as a tag audience over our own contacts (4b, F16). So every
-- client_list campaign that is not completed becomes completed and forgets its approval issue:
--   - the tick sends due steps only for an active campaign (dueEnrollments), so no further step goes out,
--   - resume needs paused, launch needs draft or paused, approval needs draft, enroll needs draft or active,
--   - a launch approval marked done later finds no campaign (approval_issue_id is cleared).
-- People part-way through such a campaign get no further step. Their enrollments, the list (audience_members) and the
-- events stay. Running it twice changes nothing. The file name is its own ledger key, so it never clashes with the
-- next forward NNN_campaigns.sql.
UPDATE plugin_campaigns_d355219713.campaigns
   SET status = 'completed', approval_issue_id = NULL, updated_at = now()
 WHERE audience_mode = 'client_list' AND status <> 'completed';

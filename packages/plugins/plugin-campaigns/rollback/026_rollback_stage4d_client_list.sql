UPDATE plugin_campaigns_d355219713.campaigns
   SET status = 'completed', approval_issue_id = NULL, updated_at = now()
 WHERE audience_mode = 'client_list' AND status <> 'completed';

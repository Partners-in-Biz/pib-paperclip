# Rollback patch for Stages 4c and 4d (client lists)

Plan PAR-9192 revision 2, section 6. PAR-9245.

Once a `client_list` campaign exists, rolling back is **not** a plain reinstall (F16): code older than 0.26.0 reads
`client_list` as a tag audience over our own contacts, and 0.26.0 to 0.29.0 keep sending an active one.

Roll back with the patch release instead:

- Branch `rollback/PAR-9245-campaigns-0.30.1`: plugin-campaigns 0.29.0 (the last version before client lists could be
  sent to) plus `migrations/026_rollback_stage4d_client_list.sql` (the same SQL as in this folder), version 0.30.1.
  Not merged into `development`; release it only to roll back, through Marcus.
- The migration sets every `client_list` campaign that is not completed to `completed` and clears its
  `approval_issue_id`. The older code then sends no due step (the tick sends only for `active`), cannot resume
  (needs `paused`), approve (needs `draft`), launch (needs `draft` or `paused`) or enroll into it, and a launch
  approval marked done later finds no campaign.
- Release note: **people part-way through a list campaign get no further step.** Their enrollments, the lists and
  the results stay. Running it twice changes nothing.
- Tested: `tests/rollback-4d.pg.spec.ts` (here, and on the branch against the 0.29.0 code) with an active, a draft and
  a paused `client_list` campaign, a completed one and a tag campaign that stay as they are.

The file in this folder is not in `migrations/` and is not shipped with the forward version.

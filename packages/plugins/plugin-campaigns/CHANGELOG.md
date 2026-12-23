# Campaigns changelog

## 0.60.2

- Preferences: the "Email gate: lawful basis per country" list is disabled for anyone but the company owner (PAR-23370). The server already refused their save. No migration. Rollback: deploy 0.60.1.

## 0.60.1

- In a campaign built from an ICP, a reply smart sorting cannot act on (not set up, not reachable, not confident, or something else) now stops that enrollment, by email, SMS or WhatsApp. The review issue still opens and says so. Campaigns without an ICP do not change (PAR-22861). No migration. Rollback: deploy 0.60.0.

## 0.60.0

- The cold lane can open (S5-14, PAR-22271). The Mailbox announces it (`mail.cold-lane.state`), and an ICP campaign launches only when that state is less than 24 hours old, open and with a transport, and `emailBasisGate` is `enforce`. A state or a gate that is missing, stale, malformed or unreadable refuses (`no_cold_lane`, `cold_gate_not_enforce`).
- No live cold email goes out: the Mailbox still refuses it (`COLD_REFUSED`). An open lane today means the dry-run mock.
- A contact tagged `outbound:*` is refused in every campaign without an ICP, at enrolment and at every step (email, SMS and WhatsApp), also when the lane is open. An enrolment of such a contact that is already running stops at its next step.
- A launch approval asked for while the lane was closed enrolls nobody after it opens: ask for a new one. That includes every launch approval from 0.58.0, 0.58.1 and 0.59.0.
- Each cold step goes only to the verified address the lead was promoted with. When the CRM address changed, the step is not sent and the enrolment stops with the reason.
- Preflight checks the lane's sending domains for a cold campaign, not the campaign sender's own domain. A bad, unknown or stale one blocks from the launch approval on; before that it is a warning.
- Needs Mailbox 0.24.0; with an older one the lane stays closed. No migration. Rollback: deploy 0.59.0, which keeps the lane closed.

## 0.59.0

- The Preferences tab has a Lead sourcing panel (PAR-21570, W2-19): native discovery, the pilot spend cap and manual purchases, source policies with the age of their terms check, vendors and the notice window. Writes go through Prospecting's person-only actions; the cap is the owner's. Needs Prospecting 0.25.0, deployed first. No migration. Rollback: deploy the previous version.

## 0.58.1

- A reply to any lane mailbox stops the enrollment that wrote from it (PAR-22270): a cold send keeps the lane mailbox the Mailbox names, never the campaign's Reply-To. Needs Mailbox 0.23.1. No migration, no new capability. Rollback: deploy 0.58.0.

## 0.58.0

- An ICP campaign has two approvals (S5-07, PAR-22266). The first covers the copy, the leads and the ICP criteria, and lets the leads be added to the CRM; it enrolls nobody. The second is the launch approval, asked for once no lead is pending in the CRM import. Only the launch approval enrolls, by every route: the approve button, the issue event, the catch-up job and `launch`. An approval with no kind, like every one from before this release, is an approval of the leads.
- The launch goes to the CRM contacts added under the approved tranche and to nobody else, whatever their tags. A contact the CRM would email at another address than the verified one is left out. The approval text says how many will be enrolled and emailed.
- Changed ICP criteria or a changed list of added leads needs a new launch approval. Editing the copy cancels the launch approval and keeps the approval of the leads. When only a new launch approval helps, the page and the approval issue say so instead of "click Launch".
- Preflight no longer reports an empty audience on an ICP campaign before its launch approval is asked for; after that, the fix points to the approved leads, not to a tag.
- A campaign built from an ICP must have `email` delivery: checked at create, edit, approval and launch, and a due step of one with another delivery stops with the reason. A contact cannot be added to one by hand.
- The cold sending lane stays closed: nothing here sends a cold email.
- Needs Prospecting 0.24.0, deployed first; with an older one the launch approval is refused. No migration: the launch approval is stored in `icp_snapshot`. Rollback: deploy 0.57.1.

## 0.57.1

- A call limited to a person's own companies now names that person when the run is someone else's, with the way out (take the task over, or change access in Setup under People). Who is allowed or refused is unchanged (PAR-22316, kit 0.58.1).

## 0.57.0

- A cold email step the Mailbox cannot send yet (`retryAt`) is due again at that time, and every check runs again then (S5-06, PAR-22265). Waiting never counts as a failed attempt. The key is written before the request, and the `redeliver-mail` job recovers a step that a crash left between two writes.
- A cold step never becomes a "send by hand" issue: a permanent failure, attempts used up, no email address or issue delivery stops the enrollment, with the reason on a `failed` step event. Cold means a campaign built from an ICP, or a contact tagged `outbound:*`. An email step to a contact who has left the CRM stops too, because its tags can no longer be read. Other steps work as before.
- Cold requests carry `coldSend`: time zones, when the checks ran, the pool's daily cap, and the company's cold follow-ups due today. Live cold mail is still refused by the Mailbox. No migration, no new capability. Rollback: deploy 0.55.0.

## 0.55.0

- The company owner writes the UK legitimate-interest assessment on the campaign page of an ICP draft (S5-13, PAR-22267). Preflight already required it for UK contacts, but nothing could save it. New action `campaigns.set-li-assessment`: an agent and any other person are refused; saving approves the text (at most 1500 characters) and writes one activity entry; a change cancels an open approval. No default wording. No migration, no new capability; a normal plugin reload. Rollback: deploy 0.54.1 (saved text stays in the column).

## 0.54.1

- The Campaigns page opens faster. Its load asked the host for each campaign's steps, numbers, approval and merge fields one request at a time (about 130 in a row for 40 campaigns). It now reads up to eight campaigns at once, and the page-wide reads together. The page shows the same data in the same order. No migration. Rollback: deploy 0.54.0.

## 0.54.0

- The tranche approval of an ICP campaign shows three counts: accepted, with a verified email (what the approval covers) and awaiting an email check (PAR-21568, G2). Asking for approval while every accepted lead is still awaiting its check says so. Needs Prospecting 0.23.0, deployed first; with an older Prospecting the text shows the plain count as before. No migration. Rollback: deploy 0.53.0.

## 0.53.0

- New request/reply route `tranche.approvals.requested` (kit 0.57.0, `CAMPAIGNS_ROUTE_EVENTS.approvalsRequested`, PAR-21567). It is for Prospecting's email finder freeze. It answers every ICP campaign of the asking company whose tranche approval was asked for, not refused (`approval_issue_id` set) and not promoted yet, as `{ icpId, approvalId }`. A client's approval stops counting once a person approved it, because a client's tranche is never promoted. Promotion now writes `promotedAt` on `icp_snapshot`. A read that fails (the own-brand list too), or more than 500 approvals, answers `tranche.approvals.failed`, never an empty list. Only callers on `CAMPAIGNS_ROUTE_CALLERS` are heard. Spec `tests/icp-campaign.pg.spec.ts`. No migration, no new capability; a normal plugin reload. Rollback: deploy 0.52.0. Prospecting 0.22.0 then gets no answer and its finder skips every company (fail closed).

## 0.52.0

- The CRM copy no longer keeps a company or contact the CRM deleted (PAR-21841). Live: `canary-daf7b7d3` stayed listed after `cleanup-canary`, and picking it said "This client is not in the CRM of this company." Cause: the CRM's `company.deleted` key was fixed per company before PAR-20852, so the second delete of the re-made canary was deduped and never sent, and nothing else ever told the copy a record was gone. Kit 0.54.0: the copy drops what is missing from the CRM's live-id lists (`company.present`, `contact.present`, CRM 0.69.0, sent after each full share). Spec `tests/crm-projection-present.pg.spec.ts`. No migration, no new capability; a normal plugin reload. Heals after CRM 0.69.0 is live and its nightly share (or `crm.resync`) runs. Rollback: deploy 0.51.2.

## 0.51.2

- Pick from CRM on a client campaign showed "Something went wrong / Try again" on the live host (PAR-21822). The Add people actions threw a `CampaignError` for a known refusal (live: "Set the audience to the client's own list (client_list) first: a client's people never join our CRM contacts", and "This client is not in the CRM of this company."), the host answered 502, and Cloudflare replaced the body with `error code: 502`, so the reason never reached the page. All eight `campaigns.audience-*` actions now answer a known refusal as a 200 refusal (`{ ok: false, refused: true, code: "CAMPAIGN_REFUSED", message }`, kit `refusalOf`); host and database faults still throw. The Add people dialog reads plain-object errors too (kit-ui `errorText`). A client with no leads stays an empty list. Spec `tests/audience-leads-action.spec.ts`. No migration, no new capability; a normal plugin reload. Rollback: deploy 0.51.1.

## 0.51.1

- The sidebar row now calls `useGroupedNav(key, context.companyId)`, so it reads `ui-contributions` for the viewed company like the Cockpit group (PAR-21665, follows PAR-21663). It no longer double-shows next to the group when Cockpit is restricted in another company. Source-guard spec `tests/ui-contributions-company.spec.ts`. UI-only; no migration. Rollback: deploy 0.51.0.

## 0.51.0

- Gemini Decisions spend rollup (PAR-21483 T3a, PAR-21590), kit 0.53.0: new nightly job `decisions-spend-rollup` (`15 1 * * *`) writes the Campaigns's Decisions spend per company and UTC day to the finance ledger as one `inference_charge` (key `decisions:<plugin>:<company>:<day>:<seq>`, biller google, `estimated`, an upper bound). New capability `finance.events.create` (stop-first release). New company setting `decisionsRollupEnabled` (default on) stops it at once. The first run per company backfills from the 1st of the previous month. No migration.

## 0.50.2

- src-only (kit 0.51.0, PAR-20716): `isOwnClient` now needs `ownWork`; Campaigns passes `false` at every call, so the own-work marker never opens Campaigns own work. No behaviour change, no migration, no capability change.

## 0.50.1

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on the reply reader: USD 0.25 a UTC month and USD 0.05 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

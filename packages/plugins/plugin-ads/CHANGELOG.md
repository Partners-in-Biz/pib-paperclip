# Ads changelog

## 0.13.0

(PAR-23185): two fixes, no migration, no capability change.

- **The run task goes to the Operator** when changes are on, not to the ads agent, which has no right to `execute-ad-change`. The task reads the proposal first: already executed, it only verifies; failed, it reports; still approved, it runs the change once. With changes off the assignee and steps are as before.
- **Names from the ad platform stay text** in the approval, the run task and the result notes: they are code spans and titles are one line, so a campaign name cannot add instructions.
- **A Meta daily budget under the minimum is refused** when it is proposed or revised (`create_campaign`, `create_campaign_set`, `change_budget`), before anything is saved or an approval opens. The minimum is read from Meta (`minimum_budgets`, billed by impressions). An amount at or below the highest one Meta already refused as too small on the account is refused too. If Meta cannot be read, the approval says the minimum was not checked live. Google is unchanged.

Rollback: deploy 0.12.0. No data to undo.

## 0.12.0

(PAR-22256): the `pib-ads` skill sets out the flow in order (brief, sources, ads, proposal, verdict, next brief), the source rules, that switching a campaign on is a separate approval, and that a person pauses single ads in Ads Manager. Skill text and version only: no migration, no capability change. This is the release of the new flow that the plan called 0.7.0; that number was already used.

Rollback: deploy 0.11.0. Rolling back further, past the whole-campaign versions (0.7.0 to 0.8.0): the migrations only add tables and widen one check, so they stay, but **first cancel open `create_campaign_set` proposals and leave unfinished sets paused**, because older code would not refuse to resume them.

## 0.11.0

(PAR-22255): a Briefs tab on the Ads page: each brief with its sources, draft ads, verdicts and the client's saved learnings; an Ad Library search link with a form for a person's link and note; remove a learning; and for a run that did not complete, what was made, what does not match and the owner's clear button. Two read actions, `ads.briefs` and `ads.brief`, kept to the person's own companies. No migration, no capability change. Rollback: deploy 0.10.0.

## 0.10.0

- (PAR-22254): a seven-day verdict per ad for every Meta campaign made from a brief: too little data, remake, pause or keep, on one shared window of seven full days with spend on at least five. A window with too little spend is dropped and the next starts on the next spend day, so a test switch-on does not use it up. Each verdict is stored once, one task per campaign tells the ads agent, and a winner that beat at least one other ad is saved as a learning for that client's next brief. It is advice: nothing is changed in Meta. A read that fails three days running, or spend without ad rows, raises a `sync_failed` alert and gives no verdict.
- (PAR-22254): `list-variants` marks a winner only when at least two ads of the campaign have enough data. Migration 016 adds `ad_verdict_runs` and `ad_verdicts`. The task of any ads alert now holds the alert text in a code span, since it has names from the platform. No capability change. Tested on mocks and stored data, not yet against live Meta. Rollback: deploy the version before; the two tables stay unused.

## 0.9.0

- (PAR-22924): `create_ad_creative` takes an optional `verticalImageHash` (9:16, Stories and Reels; `imageHash` 1:1 everywhere else), sent to Meta as `asset_feed_spec` with placement rules. It needs `instagramUserId` and is refused with `videoId`. `create_ad_set` takes named `placements`. The approval text shows both images with their placements, and the ad set's placements. A revision now keeps an ad set's fields and a creative's `caption`. With one image and no placements the Meta requests are unchanged. Tested on mocks only, not yet against live Meta. No migration, no capability change. Rollback: deploy 0.8.0, after cancelling open proposals that have a second image or placements (the old code would drop them).

## 0.8.0

- (PAR-22253): an approved `create_campaign_set` now runs: the campaign (daily budget on it), its cap row at once, the ad set with dates and no budget, each creative and ad with a `variants` row, all PAUSED, then a read-back from Meta. The step is saved on the proposal before each call and the new id after it. The first problem stops the run; nothing is retried. The read-back compares budgets, pixel, event, end time, status and each ad's copy; every mismatch is named and fails the run. When one of our own writes fails, the cap row and the brief's link are tried again right after the run and then hourly; one proposal that throws no longer stops the hourly check of the others.
- (PAR-22253): `resume_campaign` is refused, when proposed and when run, for a campaign from a set that failed, was cut off, is still running or did not match. The owner or an admin clears it on the Ads page ("I checked it, clear it"), which changes nothing in Meta. Meta runs are tested on mocks only, not yet against live Meta. No migration, no capability change. Rollback: deploy the version before; it does not know this refusal, so first check every failed whole campaign in Meta and leave it paused.

## 0.7.1

- src-only (PAR-22505): a Meta video creative needs a thumbnail. `create_ad_creative` now requires `imageHash` (the image, or the video's thumbnail sent with `videoId`) and `video_data` carries it as `image_hash`; a video proposal without one is refused at intake. A video creative approved before this release fails with a plain message: propose it again. The approval text no longer shows a video creative as "image null". Not yet proven by a live Meta write. No migration, no capability change. Rollback: deploy 0.7.0.

## 0.7.0

- (PAR-22252): new proposal kind `create_campaign_set`: one approval for a whole Meta campaign (one ad set, 1 to 6 image ads), built from a brief and checked again before a run. The image check and the duplicate-name check read the ad account live. Running it comes in the next version; until then a run is refused before anything is sent. An unknown proposal kind now throws in every check instead of passing. Migration 015 only widens the kind check. No capability change. Rollback: deploy the version before; the migration may stay, but first cancel any open `create_campaign_set` proposal, which older code cannot show.
- (PAR-22252): revising any proposal to another ad account of the same client now moves the proposal itself there, not only its numbers. The client's message in the "ask the client" task is now a text block to copy word for word.

## 0.6.5

- A call limited to a person's own companies now names that person when the run is someone else's, with the way out (take the task over, or change access in Setup under People). Who is allowed or refused is unchanged (PAR-22316, kit 0.58.1).

## 0.6.4

- src-only (PAR-22250): the sync also reads Meta ad-level numbers, one row per ad and day, into `ad_daily`; a failure there never fails the campaign sync. The campaign read also requests `conversions`, and Schedule is last in the default result list, so an account that only records Schedule starts showing results. Rows that already counted another event do not change. New `resultOf(row, event)` counts one named pixel event (LEAD, SCHEDULE, COMPLETE_REGISTRATION, PURCHASE). Not yet proven against live Meta. No migration, no capability change. Rollback: deploy the version before. (0.6.3 is taken by PR #1956.)

## 0.6.2

- src-only (PAR-22249): a Meta creative (image or video) is sent to `/adcreatives` with `name` and `object_story_spec` as top-level fields, not wrapped in one `creative` field. Not yet proven by a live Meta write. No migration, no capability change. Rollback: deploy 0.6.1.

## 0.6.1

- The Cockpit summary (`GET /cockpit`) reads its independent sections, budget paces and campaign days side by side instead of one after another, so it answers faster when the host is busy. Same numbers.

## 0.6.0

- Ad spend into the Cockpit cost report (PAR-21595, PAR-21483 T6). After each `sync-insights` run, and from the new daily job `resend-ad-spend` (`41 4 * * *`, last 35 days), the plugin emits `ads.spend.daily {scopeKey, day, currency, spendMinor, asOf}`: one event per scope, day and currency, carrying the full day's spend across the scope's accounts (`src/spend-event.ts`). A restated day is sent again with its new total, so the Cockpit replaces its value. A failed send never fails the sync. No migration and no new capability (`events.emit` was already listed): normal release. Rollback: deploy 0.5.11; the Cockpit keeps the values it already received.

## 0.5.11

- The sidebar row now calls `useGroupedNav(key, context.companyId)`, so it reads `ui-contributions` for the viewed company like the Cockpit group (PAR-21665, follows PAR-21663). It no longer double-shows next to the group when Cockpit is restricted in another company. Source-guard spec `tests/ui-contributions-company.spec.ts`. UI-only; no migration. Rollback: deploy 0.5.10.

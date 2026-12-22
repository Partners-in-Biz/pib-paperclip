# Ads changelog

## 0.6.2

- src-only (PAR-22249): a Meta creative (image or video) is sent to `/adcreatives` with `name` and `object_story_spec` as top-level fields, not wrapped in one `creative` field. Not yet proven by a live Meta write. No migration, no capability change. Rollback: deploy 0.6.1.

## 0.6.1

- The Cockpit summary (`GET /cockpit`) reads its independent sections, budget paces and campaign days side by side instead of one after another, so it answers faster when the host is busy. Same numbers.

## 0.6.0

- Ad spend into the Cockpit cost report (PAR-21595, PAR-21483 T6). After each `sync-insights` run, and from the new daily job `resend-ad-spend` (`41 4 * * *`, last 35 days), the plugin emits `ads.spend.daily {scopeKey, day, currency, spendMinor, asOf}`: one event per scope, day and currency, carrying the full day's spend across the scope's accounts (`src/spend-event.ts`). A restated day is sent again with its new total, so the Cockpit replaces its value. A failed send never fails the sync. No migration and no new capability (`events.emit` was already listed): normal release. Rollback: deploy 0.5.11; the Cockpit keeps the values it already received.

## 0.5.11

- The sidebar row now calls `useGroupedNav(key, context.companyId)`, so it reads `ui-contributions` for the viewed company like the Cockpit group (PAR-21665, follows PAR-21663). It no longer double-shows next to the group when Cockpit is restricted in another company. Source-guard spec `tests/ui-contributions-company.spec.ts`. UI-only; no migration. Rollback: deploy 0.5.10.

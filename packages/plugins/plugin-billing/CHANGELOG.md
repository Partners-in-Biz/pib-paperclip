# Billing changelog

## 0.28.3

- The paid-invoice filing issue now sends its assignee to the CRM Drive tools (`drive_folder_resolve`, `drive_files_list`, `drive_file_save`, `drive_transfer_status`) with the client's project id, not to the Google connector tools. The file name keeps the whole first invoice line up to 100 characters (PAR-23408). No migration or capability change. Issues already open keep their old text. Rollback: deploy 0.28.2.

## 0.28.2

- A call limited to a person's own companies now names that person when the run is someone else's, with the way out (take the task over, or change access in Setup under People). Who is allowed or refused is unchanged (PAR-22316, kit 0.58.1).

## 0.28.0

- Gemini Decisions spend rollup (PAR-21483 T3b, PAR-21597), kit 0.53.0: new nightly job `decisions-spend-rollup` (`15 1 * * *`) writes this plugin's Decisions spend per company and UTC day to the finance ledger as one `inference_charge` (key `decisions:<plugin>:<company>:<day>:<seq>`, `estimated`, an upper bound). New capability `finance.events.create` (stop-first release). New company setting `decisionsRollupEnabled` (default on) stops it at once. The first run per company backfills from the 1st of the previous month. No migration. Rollback: deploy 0.27.2.

## 0.27.2

- The sidebar row now calls `useGroupedNav(key, context.companyId)`, so it reads `ui-contributions` for the viewed company like the Cockpit group (PAR-21665, follows PAR-21663). It no longer double-shows next to the group when Cockpit is restricted in another company. Source-guard spec `tests/ui-contributions-company.spec.ts`. UI-only; no migration. Rollback: deploy 0.27.1.

## 0.27.1

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on the expense categoriser: USD 0.25 a UTC month and USD 0.05 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

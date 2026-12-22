# Mailbox changelog

## 0.20.0

- Cold sending lane, schema only (PAR-22263): migration `016_cold_lane.sql` adds `cold_mailboxes`, `cold_assignments` and `cold_sends`. No code reads or writes them yet, so nothing changes in behaviour and live cold email stays refused. **Stop-first** release (new migration). `lane_day` is text, `YYYY-MM-DD`, the calendar day in Africa/Johannesburg. The database refuses a slot or ceiling above 25, a second lane mailbox for the same address or account, one send key taking two slots on one day, and an assignment or send that points to another company's mailbox. Removing a Gmail account clears `account_id` and keeps the lane rows. Rollback: reinstall 0.19.1; the tables stay unused.

## 0.19.1

- The sidebar row now calls `useGroupedNav(key, context.companyId)`, so it reads `ui-contributions` for the viewed company like the Cockpit group (PAR-21665, follows PAR-21663). It no longer double-shows next to the group when Cockpit is restricted in another company. Source-guard spec `tests/ui-contributions-company.spec.ts`. UI-only; no migration. Rollback: deploy 0.19.0.

## 0.19.0

- Gemini Decisions spend rollup (PAR-21483 T3a, PAR-21590), kit 0.53.0: new nightly job `decisions-spend-rollup` (`15 1 * * *`) writes the Mailbox's Decisions spend per company and UTC day to the finance ledger as one `inference_charge` (key `decisions:<plugin>:<company>:<day>:<seq>`, biller google, `estimated`, an upper bound). New capability `finance.events.create` (stop-first release). New company setting `decisionsRollupEnabled` (default on) stops it at once. The first run per company backfills from the 1st of the previous month. No migration.

## 0.18.1

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on mail triage: USD 1.50 a UTC month and USD 0.15 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

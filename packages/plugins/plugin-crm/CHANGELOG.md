# Crm changelog

## 0.69.0

- Every full share (nightly and `crm.resync`) ends with `company.present` and `contact.present`: the live company and contact ids of that Paperclip company, with `asOf` taken before the reads (PAR-21841, kit 0.54.0). Consumers on kit 0.54.0 drop the records the CRM no longer has, which heals deletes they missed (the canary stayed in Campaigns because its second `company.deleted` was deduped before PAR-20852). The 15-minute window sends no lists. Spec `tests/sync.spec.ts`. No migration, no new capability; a normal plugin reload. Rollback: deploy 0.68.1 (consumers simply get no lists).

## 0.68.1

- Src-only, UI only (PAR-21663), pib-plugin-ui 0.7.0. The client workspace tabs, the Billing and work-source checks on the client pages and the CRM sidebar row ask the host's `ui-contributions` for the company being viewed (`?companyId=`), cached per company, so a person in several companies sees the tabs of the plugins installed for this one. Servers before core PR 1897 ignore the parameter (no change there). No migration, no new capability.

## 0.68.0

- Gemini Decisions spend rollup (PAR-21483 T3a, PAR-21590), kit 0.53.0: new nightly job `decisions-spend-rollup` (`15 1 * * *`) writes the CRM's Decisions spend per company and UTC day to the finance ledger as one `inference_charge` (key `decisions:<plugin>:<company>:<day>:<seq>`, biller google, `estimated`, an upper bound). New capability `finance.events.create` (stop-first release). New company setting `decisionsRollupEnabled` (default on) stops it at once. The first run per company backfills from the 1st of the previous month. No migration.

## 0.67.5

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on lead scoring, the lead spam check and the reply reader: USD 0.75 a UTC month and USD 0.10 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

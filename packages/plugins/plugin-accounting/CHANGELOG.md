# Changelog

## 0.7.0

- Gemini Decisions spend rollup (PAR-21483 T3b, PAR-21597), kit 0.53.0: new nightly job `decisions-spend-rollup` (`15 1 * * *`) writes this plugin's Decisions spend per company and UTC day to the finance ledger as one `inference_charge` (key `decisions:<plugin>:<company>:<day>:<seq>`, `estimated`, an upper bound). New capability `finance.events.create` (stop-first release). New company setting `decisionsRollupEnabled` (default on) stops it at once. The first run per company backfills from the 1st of the previous month. No migration. Rollback: deploy 0.6.3.

## 0.6.3

- The sidebar row now calls `useGroupedNav(key, context.companyId)`, so it reads `ui-contributions` for the viewed company like the Cockpit group (PAR-21665, follows PAR-21663). It no longer double-shows next to the group when Cockpit is restricted in another company. Source-guard spec `tests/ui-contributions-company.spec.ts`. UI-only; no migration. Rollback: deploy 0.6.2.

## 0.6.2

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on the bank-line categoriser (Jev) and the PDF pre-read reader settings: USD 0.50 a UTC month and USD 0.05 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

## 0.6.0

- PDF pre-read (PAR-16199, T3a + T3b), per-company `pdfPreRead`, default off. One additive migration (`pdf_reads`). Rollback: switch `pdfPreRead` off.
- Zoom: one round of `page_image` at `high` on the failing pages (at most 4), then the checks run again.
- `pdf-statements` returns `draft: {status, csv, checks, pagesZoomed}` per file; batch issue text and `pib-bookkeeping` skill use a `drafted` draft (import still re-checks).
- Retention: draft cleared on import, `expired` after 30 days, rows deleted after 90 days.
- `pdfPageCount`: stops on an inflate-cap hit and after 5,000 streams; no longer matches `endstream`.

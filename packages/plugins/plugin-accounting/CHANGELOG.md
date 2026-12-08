# Changelog

## 0.6.0

- PDF pre-read (PAR-16199, T3a + T3b), per-company `pdfPreRead`, default off. One additive migration (`pdf_reads`). Rollback: switch `pdfPreRead` off.
- Zoom: one round of `page_image` at `high` on the failing pages (at most 4), then the checks run again.
- `pdf-statements` returns `draft: {status, csv, checks, pagesZoomed}` per file; batch issue text and `pib-bookkeeping` skill use a `drafted` draft (import still re-checks).
- Retention: draft cleared on import, `expired` after 30 days, rows deleted after 90 days.
- `pdfPageCount`: stops on an inflate-cap hit and after 5,000 streams; no longer matches `endstream`.

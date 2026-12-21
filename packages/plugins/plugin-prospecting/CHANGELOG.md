# Prospecting changelog

## 0.13.0 (W2-06, PAR-21557: source policy, G1)

- Migration 004: `source_policy_audit` and the global seed rows of plan 17.2 (`native:companies-house`, `native:sec-edgar`, `native:site`, and the refused ones; sources marked "until read" are `refused`). Every seed row has `terms_checked_on` empty, so nothing is usable until a person confirms the terms. Nia's `source-policy-seed` (W2-04) is applied later by a person, not by this code.
- `src/policy.ts`: `assertSourceAllowed` is the one gate every native fetch passes. Default deny: unknown source, `refused` source, terms missing or older than 180 days. A company row only narrows a global row. A failed read throws `SourceRefusedError` (`policy_unreadable`), so refused.
- Agent tool `list-source-policies` (read only) and person-only page action `prospecting.set-source-policy` (`prospecting.settings` edit; every agent refused; one `source_policy_audit` row per write).
- Rollback: reinstall 0.12.0; the new rows stay and are not read.

## 0.12.0 (stop-first: migration 003)

- Migration 003 (W2-05, PAR-21556): `candidates.email` nullable for native rows (CHECKs: an address has an `@`; no email needs a person name and an org domain; `promoting`/`promoted` need an email), partial unique index on `(icp_id, org_domain, lower(person_name)) WHERE email IS NULL`, `notice_due_by`, `email_attempts`, `email_checked_at`, `email_outcome`; `tombstones.kind` adds `person`; `source_runs` takes `native:<key>` and gains `progress` and `lease_until`; new tables `source_policies`, `fetch_hosts`, `org_prospects`, `company_settings`. Additive for 0.11.1 writes.
- `native:*` adapter keys; the normaliser stores a null email only for them, and keeps provenance `source_kind`, `method`, `collected_at`.
- Null-safe readers: filter (domain and person tombstone, dedupe by person), Leads list/accept/reject (person tombstone), tranche (rows with no email are left out of the count and hash), promote (binds only rows with an email), purge (person tombstone; accepted rows with no email go once past `notice_due_by`), erasure (null-email rows at the email's domain, never free mail) and `export-person-data` (optional `name`).
- `run-source` inserts with `ON CONFLICT DO NOTHING` (every unique index).
- New person-only page action `prospecting.prepare-rollback`: export the null-email rows and `native:*` runs, then confirm with the returned key to delete exactly those. Run it before any reinstall of 0.11.x (see the 003 header).

## 0.11.1

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on lead scoring (not in the plan table; the smallest cap, because the compile forces one): USD 0.25 a UTC month and USD 0.05 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

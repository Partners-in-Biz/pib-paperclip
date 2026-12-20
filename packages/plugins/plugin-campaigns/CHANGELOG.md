# Campaigns changelog

## 0.50.2

- src-only (kit 0.51.0, PAR-20716): `isOwnClient` now needs `ownWork`; Campaigns passes `false` at every call, so the own-work marker never opens Campaigns own work. No behaviour change, no migration, no capability change.

## 0.50.1

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on the reply reader: USD 0.25 a UTC month and USD 0.05 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

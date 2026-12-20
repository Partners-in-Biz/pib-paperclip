# Crm changelog

## 0.67.5

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on lead scoring, the lead spam check and the reply reader: USD 0.75 a UTC month and USD 0.10 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

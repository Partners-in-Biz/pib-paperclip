# Prospecting changelog

## 0.11.1

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on lead scoring (not in the plan table; the smallest cap, because the compile forces one): USD 0.25 a UTC month and USD 0.05 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

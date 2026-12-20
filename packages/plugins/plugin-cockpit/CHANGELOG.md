# Cockpit changelog

## 0.43.2

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on the memory briefs, duplicate and client checks, and the `decide` tool (one counter): USD 6 a UTC month and USD 0.30 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

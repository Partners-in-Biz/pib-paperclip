# Studio changelog

## 0.1.117

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on asset QA (media: each attempt reserves the API ceiling, USD 0.026): USD 0.50 a UTC month and USD 0.10 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

## 0.1.116

- Studio's shared monthly Gemini cap goes from USD 30 to USD 8 (128 credits). Over the cap still answers `provider_cap_reached` and starts nothing (PAR-17829 T1, PAR-21284).

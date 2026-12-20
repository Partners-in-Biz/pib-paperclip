# SEO changelog

## 0.62.10

- The Gemini AI-visibility probe (`probe-ai-visibility`) gets a spend cap: USD 1 a UTC month and USD 0.40 a UTC day (plugin state `gemini-probe-spend`, kit counter). Each Gemini query reserves its worst case (about USD 0.2, gemini-2.5-flash rates plus the grounding fee) before the request and settles from `usageMetadata` after it. Over a cap the Gemini rows come back as `status: "error"` with `error: "Gemini probe budget used up (day|month)"`, with no request to Google; the rest of that run's Gemini queries are refused the same way. OpenAI and Perplexity are untouched (PAR-17829 T3, PAR-21286).

# Studio changelog

## 0.1.118

- Stickers (PAR-21344 part 2). Migration 012 adds `assets.tags` and `generations.sticker`. A board generate card has a Sticker preset (image models only, adds "die-cut sticker, plain background"): the estimate, payer and daily limit show first, and after the provider's file is stored the worker cuts it out (runner `matte-still`, shared two slots, input at most 10 MB) and saves a PNG with alpha tagged `sticker` as the generation's asset; the provider's picture is kept archived. Cutting out adds no cost. Photo path: new action `make-sticker` on an uploaded asset (after `upload-image`): no provider call, no credits. Viewers can do neither.

## 0.1.117

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on asset QA (media: each attempt reserves the API ceiling, USD 0.026): USD 0.50 a UTC month and USD 0.10 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

## 0.1.116

- Studio's shared monthly Gemini cap goes from USD 30 to USD 8 (128 credits). Over the cap still answers `provider_cap_reached` and starts nothing (PAR-17829 T1, PAR-21284).

# Studio changelog

## 0.1.122

- Gemini Decisions spend rollup (PAR-21483 T3b, PAR-21597), kit 0.53.0: new nightly job `decisions-spend-rollup` (`15 1 * * *`) writes this plugin's Decisions spend per company and UTC day to the finance ledger as one `inference_charge` (key `decisions:<plugin>:<company>:<day>:<seq>`, `estimated`, an upper bound). Capability `finance.events.create` was already declared here: no new capability. New company setting `decisionsRollupEnabled` (default on) stops it at once. The first run per company backfills from the 1st of the previous month. No migration. Rollback: deploy 0.1.121.

## 0.1.120

- The sidebar row now calls `useGroupedNav(key, context.companyId)`, so it reads `ui-contributions` for the viewed company like the Cockpit group (PAR-21665, follows PAR-21663). It no longer double-shows next to the group when Cockpit is restricted in another company. Source-guard spec `tests/ui-contributions-company.spec.ts`. UI-only; no migration. Rollback: deploy 0.1.119.

## 0.1.119

- Brand colours on a board (PAR-21341, plan PAR-14257 D 8a). New `canvasPanel` slot `studio-brand-palette` and action `board-brand-palette`, declared in the slot's `boardActions`, so core answers signed-in, unrestricted people only and resolves the board as the caller at edit level (unknown, unreadable and another company's board: one 404). The worker reads only that board (`actorContext.canvasBoard`), never params: a project board gives its project's client, a company or personal board gives "no client". It returns `primaryColor`, `secondaryColor` and `accentColor` only, each through the shared theme hex rule (anything else is dropped); no fonts. The panel maps primary -> blue, secondary -> violet, accent -> amber, shows a preview, and "Apply to board" calls the host's `setBoardTheme`. Hidden below edit and without `setBoardTheme`. The manifest declares `canvas.theme.write`. Rollback: deploy 0.1.118; applied themes stay as ordinary board themes and are cleared with "Reset to default theme".

## 0.1.118

- Stickers (PAR-21344 part 2). Migration 012 adds `assets.tags` and `generations.sticker`. A board generate card has a Sticker preset (image models only, adds "die-cut sticker, plain background"): the estimate, payer and daily limit show first, and after the provider's file is stored the worker cuts it out (runner `matte-still`, shared two slots, input at most 10 MB) and saves a PNG with alpha tagged `sticker` as the generation's asset; the provider's picture is kept archived. Cutting out adds no cost. Photo path: new action `make-sticker` on an uploaded asset (after `upload-image`): no provider call, no credits. Viewers can do neither.

## 0.1.117

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on asset QA (media: each attempt reserves the API ceiling, USD 0.026): USD 0.50 a UTC month and USD 0.10 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

## 0.1.116

- Studio's shared monthly Gemini cap goes from USD 30 to USD 8 (128 credits). Over the cap still answers `provider_cap_reached` and starts nothing (PAR-17829 T1, PAR-21284).

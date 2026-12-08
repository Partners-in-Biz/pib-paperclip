# Studio

Creative assets and image and video generation for people and agents. Replaces the old site's studios, in phases. Design: wiki `studio-program-2026-11`.

## Phase 1 (this version)

- **Assets:** private storage in R2 (`studio/<companyId>/<own|client>/<assetId>/v<n>.<ext>`), linked to a client, project, issue and more.
- **Generation:** priced, checked against the cap, reserved, then a one-minute job submits, polls and saves the file. Every batch unit is charged separately.
- **Caps:** per company per calendar month (UTC), with an optional client cap. A company owner sets them on the Studio page, and they apply to the next generation. No cap anywhere means generation is off.
- **Agents:** `studio-usage`, `studio-estimate`, `studio-generate`, `studio-generation-status`, `studio-list-assets`, `studio-get-asset`, `studio-import-from-attachment`, `studio-link-asset`. Agents get file paths, never signed links.

Not here yet: review, export to Social, the generate form and Photo Studio (Phase 2), the canvas (Phase 3), hosted-client entitlement and the hosted cap ceiling (Phase 4).

## Canvas share links and briefs (0.1.18)

- **Share link:** an editor makes a view-only link from the canvas toolbar (Share). It is a static page `dist/ui/s/<24 random characters>.html` served by the host to anyone with the link: the board drawn as HTML, no script, no controls. Preview links on it last 10 minutes; the one-minute job rewrites the page every 4 minutes and the page reloads. Links expire after 7 days (1 to 30) and Revoke deletes the page at once. Agents never get a share or a signed link.
- **Agent tool `canvas-create-from-brief`:** a title, prompts (image or video) and optional library asset ids become a new board: prompt cards wired to image/video cards, references as source cards feeding them. It never generates or spends; a person opens the board and presses Generate. Installing grants nobody: grant it to the agents that plan creative work.

## Generate on a Planning Canvas board (0.1.71)

A `studio-generate` card on a board: pick image or video and a model, write the prompt, tick up to 8 Studio media cards as inputs (arrows are never read), press Generate. Studio prices it; the person confirms that amount (a different price at the click is refused `estimate_changed`). The output is its own Studio media card that shows the queue state until the file is there. Viewers can't generate.

- **Who pays:** a project board charges that project's client; a company or personal board (or a project without a client) charges own work. A client is never picked by hand.
- **Switch:** `boards.generate`, off by default. Off, or a settings read that fails: refused `board_generation_off`.
- **Daily limit:** `boards.boardGenerationDailyLimit`, 20 per person per UTC day. Counts card clicks and `studio-generate` calls from a run on a board chat thread (against the run's person); not Studio's own page. Queued, running and done rows count, failed ones don't. Refused `board_daily_limit` before any provider call; the count runs again in the same lock as the cap check and the reserve. It is an abuse guard: the monthly credit cap stays the spend control.
- **Rows:** migration 007 adds `origin` (`board`), `acting_user_id` and `input_keys` (copied at the click, so rewiring later changes nothing). Rollback: switch `boards.generate` off, deploy the previous Studio build; the columns are additive and unused by it.

## Restricted members (page data and boards from 0.1.70)

A member core marks restricted (`onBehalfOfRestricted`) gets nothing filed under a client on the Studio page: no client file, generation, board, video edit, Drive or brand kit, and no client in the page data (lists hold own work only; one client row or a client filter is refused `MEMBER_RESTRICTED`). Own work stays open to him. When core's answer is missing, client work is refused `MEMBER_RESTRICTION_UNAVAILABLE`, and a list only when a client row would be in it. Deploy core (acting person on page data and actions) before Studio, or the page refuses client rows to everyone. Agents' tools keep their own client rule.

## The higgsfield skill

`skills/higgsfield/SKILL.md` is the source of the company library skill `higgsfield` (a `local_path` company skill, not shipped in `dist`). It sends agents to the Studio tools only. Cut-over after merge (a deploy step, not done by the PR): copy it over the company skill's `SKILL.md` and remove the old `hf.py` next to it. `tests/higgsfield-skill.spec.ts` keeps it in step with `src/tools.ts`.

## Settings

Per company, in the plugin's settings:

- `r2.accountId`, `r2.bucket`, `r2.accessKeyId`, `r2.secretAccessKey`: the private bucket, and the same token as Mailbox and Billing. The `studio/` folder is fixed in code, not a setting.
- `higgsfield.apiKey`: a secret reference.
- `gemini.apiKey` ("Google Gemini"): a secret reference to the Paperclip Secret `GEMINI_API_KEY`. A board user binds it (agents can't read Secrets). Without it every Gemini option stays hidden and a Gemini call refuses with `not_configured`.

## Gemini API terms

Studio calls Google's Gemini API (Interactions API) directly with one key for every company (PAR-16114). From Google's Gemini API Additional Terms of Service (https://ai.google.dev/gemini-api/terms) and docs, read 2026-12-02:

- Ownership: "Google won't claim ownership over that content. You acknowledge that Google may generate the same or similar content for others." We are responsible for lawful use of what we make. Commercial use is allowed; media output needs no attribution. Each Gemini asset records `params.licence = "gemini-api-terms"`.
- SynthID: every generated image carries an invisible SynthID watermark (image-generation doc); Lyria music and Omni video carry SynthID too. Don't try to remove it.
- Age: users of the API must be 18 or older.
- Training: the key is on the paid tier, so prompts and outputs are not used to improve Google's products.
- Retention: background jobs (images, video) need `store=true`; Google keeps stored interactions for 55 days on the paid tier. Studio deletes each interaction (`DELETE /v1beta/interactions/{id}`) once its output is stored; a failed delete is logged and does not fail the job. Music, voice and writing run with `store=false`.
- API only: no browser automation of the Gemini app or AI Studio. Every call goes through the API key.
- Spend: a hard USD 30 a month across all companies (`GEMINI_MONTHLY_USD_CAP` in `src/gemini/price.ts`, 480 credits), under Peet's USD 40 monthly credit. Prices are dated constants in the same file; a Google price change needs a PR.

## Nano Banana 3 & 2.1 images on Gemini (0.1.89, 0.1.106)

- `gemini-nano-banana-3` (primary) and `gemini-nano-banana-2.1` route to Gemini through their catalog entries; any other unknown `gemini-*` id stays on Higgsfield.
- **Nano Banana 3 (`gemini-nano-banana-3`):** same 14 ratios and 1K/2K price as 2.1 (USD 0.0336 / 0.0504), plus `4K` (USD 0.113) and `8K` (USD 0.3402), 0 to 14 inline reference images (≤ 14 MB), `background` (`auto` | `opaque` | `transparent` RGBA PNG), `thinking_level` (`minimal` | `medium` | `high`), and `task`: `upscale` (2K/4K/8K direct upsampling), `svg_layering` (sanitized editable `image/svg+xml` + flattened PNG preview), and `decompose` (3–6 registered PNG layers). Multi-output jobs store the primary output at `row.id` and companions at deterministic `${row.id}-p<i>` ids under the same `generation_id`. Ceiling: 12 credits (USD 0.75) per job, under the shared USD 30/mo Gemini cap.
- **Nano Banana 2.1 (`gemini-nano-banana-2.1`):** kept for existing cards/templates (`1K` and `2K` only, 2-credit ceiling).
- `output_url` holds the marker `gemini:interaction/<id>`; Studio reads the bytes back from Google, stores them and then deletes the interaction (best effort).
- The Studio page, Studio Canvas and Planning Canvas pickers offer Gemini models only when `gemini.apiKey` resolves (or `PIB_STUDIO_FAKE_PROVIDER=1`); otherwise the page lists them as unavailable with the reason.

## Gemini voiceover (0.1.90)

- `providers.tts` may now be `gemini` (Gemini 3.8 Flash TTS); `xai` stays the default. The voiceover dialog offers a provider only when its key is set, with that provider's voices (Gemini: 30 voices, default Kore). Agents pass `provider: "gemini"` to `video-edit-voiceover`.
- Price: chars / 12 seconds of speech at the price of the request date (USD 0.00225 per 10 s, doubling on 2027-01-01) plus the input text; the ceiling is a full 4,000-character script on that date. It counts against the USD 30 Gemini cap, checked under the `provider:gemini` lock. Usage above the estimate adjusts the row up, never down.
- Money: only a refusal Google did not bill (400, 401, 403, 404, 429) is refunded. A timeout (`GEMINI_TTS_TIMEOUT_MS`, 180 s), 5xx or a body that is not WAV keeps the credits ("It may have been charged"); a store failure after a good voice keeps them too ("charged, not saved"). xAI and ElevenLabs voiceovers are unchanged.
- A Gemini voice that takes over 12 s answers `status: "synthesizing"`; the voice lands in the Library and is added with Add audio. Probe and placement end by 27 s, else `voiceover_not_placed` (asset and charge kept).

## Gemini writing (0.1.92)

- Gemini 4 (`gemini-4-hydrogen`) writes an ad voiceover script (plain text, at most 4,000 characters) or a paired image + video JSON prompt (one json block, checked by the same parser as a pasted agent answer). Agents use the `studio-write` tool; people use "Write with Gemini" in the "Paste agent prompts" box and "Write script with Gemini" in the voiceover dialog. Both show only when `gemini.apiKey` resolves (or `PIB_STUDIO_FAKE_PROVIDER=1`).
- One unary call, `store:false`, `max_output_tokens` 2048, `thinking_level` low, 20 s timeout inside the 30 s RPC. The brief (and tone and template) is fenced in tags the fixed system instruction names as quoted data; the key is only in the header. Briefs and templates over 4,000 characters are refused before anything is written.
- Money: each call is one `generations` row (`provider = 'gemini'`, `status` `synthesizing`) with a 0.4-credit reserve (USD 0.025) under the USD 30 Gemini cap, settled `succeeded` with `asset_id` NULL (text is never a file) or `failed`. Only a refusal Google did not bill is refunded; a timeout, 5xx, `incomplete` ("cut short") or an unusable answer keeps the reserve and is never retried by Studio. Usage above the reserve adjusts up. A row left `synthesizing` (crash) is failed by the 10-minute sweeper without a refund.

## Rolling back Gemini

There is no migration, but a release with Gemini leaves rows old code mishandles: open `provider = 'gemini'` rows would be submitted to or polled on Higgsfield. Before installing a version without Gemini, in this order:

1. Stop the Studio worker: disable the plugin, so nothing is mid-write.
2. For every company whose `providers.tts` setting is `gemini`, set it back to `xai` (board settings). Old code refuses an unknown provider.
3. Run the rollback script, one transaction, as the database owner:

   ```sh
   psql "$DATABASE_URL" -v schema=<studio plugin namespace> -f packages/plugins/plugin-studio/scripts/rollback-gemini.sql
   ```

   - `queued` Gemini rows were never sent: they become `failed` / `rolled_back`, with a `refund` ledger row of minus the reserve where a reserve exists.
   - `submitting`, `submitted`, `storing` and `synthesizing` Gemini rows may have been charged: they become `failed` / `rolled_back`, credits kept.
   - `succeeded` and `failed` rows, and every other provider's rows, are not touched. A second run changes nothing.
4. Install the old version and enable it.

Rolling forward again needs nothing: the cap re-reads the ledger, and kept rows still count. `tests/gemini-rollback.pg.spec.ts` covers the script.

## Host ffmpeg (video editor)

The video engine (`src/video-edit/`) runs the host's ffmpeg; nothing is bundled. The host needs:

- `apt install ffmpeg` at 6.1 or later, built with libass and libfreetype (subtitles and text). Check: `ffmpeg -version` and `ffmpeg -filters | grep -E 'subtitles|drawtext'`.
- `/usr/bin/timeout`, `/usr/bin/prlimit` (util-linux) and `/usr/bin/nice` (coreutils).

Every run is `timeout -k 30 1200 prlimit --as=<6 GiB> --fsize=200 MB -- nice -n 10 ffmpeg -threads 4 ...`, spawned as an args array in its own process group. Cancel kills only that group. Render folders live in `<studio-files>/renders`; a render needs 8 GB free and 4x its input bytes. The `sweep-local-files` job removes folders left behind.

## Installing

First install is stop-first, from `deploy-plugins.sh --first-install studio`. Add `studio` to `ALL_NAMES` and `studio-usage` to the `SMOKE` table first. Then bind the settings above and resync the CRM so Studio learns the clients.

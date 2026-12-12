---
name: higgsfield
description: Generate images and short videos (Higgsfield models) through the Studio plugin's tools (partnersinbiz.studio). Use for any visual for social posts, ads, store screenshots, hero images or B-roll. Never call the Higgsfield API, a key or a script yourself.
---

# Higgsfield (image and video generation, through Studio)

## The one rule: use the Studio tools

- Every generation goes through the `partnersinbiz.studio` tools. Studio holds the Higgsfield account, prices each job, checks it against the company's monthly cap, saves the result as a Studio asset (private R2) and links it to your issue.
- Do not call the Higgsfield REST API, an API key from your environment or any script of your own. Do not use the Higgsfield MCP connector or `higgsfield-mcp-unified`. A key in your environment is not for you to use.
- Never print, log, comment or commit a key, and never paste a Studio file path outside the company.

## Tools

- `studio-usage`: credits used this month, the cap and what is left. Read-only.
- `studio-estimate`: free. The price of a job and what is left under the cap. Always run it before `studio-generate`.
- `studio-generate`: queue the job. Pass `model`, `prompt`, the model's own fields flat in `params` (e.g. `{"aspect_ratio":"9:16"}`), a `name`, and `batchSize` only for planned variants (each one is charged). `preset` picks a Photo Studio style that builds the prompt for you.
- `studio-lipsync`: a talking video from one portrait (`portraitAssetId`) plus either our audio (`audioAssetId`, e.g. a voiceover) or a typed `line` the model says. `provider` is optional (default: the company's setting). Charged like `studio-generate`; a job is 5 to 30 credits, so at the default run limit an agent run is refused (`run_limit`): ask a person to run it on the Studio page.
- `studio-write`: Gemini 4 writes from your `brief` (up to 4,000 characters): `task: "script"` gives a voiceover script for `video-edit-voiceover`; `task: "paired_prompts"` gives one json block with `image_prompt` and `video_prompt` (optionally following a `templateId`) to use as `studio-generate` prompts. About 0.4 credits, answers within 30 seconds, nothing is saved as a file. A timeout or a cut-short answer keeps the credits and is never retried for you: shorten the brief before you call again. Runs only when Studio's Gemini key is set.
- `studio-generation-status`: where a job is (queued, submitted, storing, succeeded, failed), its cost and asset id.
- `studio-brand-kit`: free. The client's brand kit from the CRM (voice, audience, tone, banned words, colours, fonts) and `promptText`, the exact text to add. Nothing is added for you: for client work, put `promptText` in your `studio-generate` prompt yourself and say on the issue that you did.
- `studio-list-assets`, `studio-get-asset`: find assets (`kind`: `"image"`, `"video"`, or `"audio"`) and open one. `studio-get-asset` gives a local file path to look at; it is not a link and expires after a day (ask again).
- `studio-search-stock`, `studio-import-stock`: search free commercial-safe Pexels or Pixabay B-roll videos & photos (`studio-search-stock`) and import a pick directly into private Studio Library at 0 credits (`studio-import-stock`). Use before paying for generated B-roll when real footage fits better.
- `studio-qa-asset`: grade a Studio video, image, or audio asset directly from storage using Google Gemini Decisions (`gemini-decision-1`, $0 output tokens). Automatically checks it against its original generation prompt (plus any extra `brief`) using `video-qa`, `image-qa`, `ad-compliance`, or `screenshot-qa`, and returns a `pass` / `warn` / `fail` verdict with exact defect probabilities (`visual_artifacts`, `garbled_text`, `flicker_or_glitch`, `lip_sync_off`, `audio_defect`, `watermark_or_border`, `matches_brief`, `client_ready`). Runs only when Studio's Gemini key is set.
- `studio-import-from-attachment`: save a file you made yourself (HTML slide render, ffmpeg cut) as a Studio asset: attach it to the issue, then pass its attachment id and `altText`.
- `studio-link-asset`: record where an asset is used (post, campaign, page, ...).
- `canvas-create-from-brief`: free. Lay out a Studio canvas board from a brief (title, prompts, optional library asset ids) for a person to open and press Generate. It never generates or spends.
- `canvas-list`, `canvas-get`, `canvas-update`: free. List Studio canvases in scope (`canvas-list`), inspect a canvas's cards, connections and current revision (`canvas-get`), and save edits to its cards, connections or title with an optimistic `baseRevision` lock (`canvas-update`). Always call `canvas-get` before `canvas-update` and preserve existing cards you do not intend to change.

When a task asks you to write the words for a Text card on a canvas, deliver them with `canvas-write-text` (canvasId, cardId and text, all from the task). They land on the card for a person to check, and nothing is published. Keep them plain and short, because they get set over pictures. For a card feeding several pages, put a line holding only `---` between each page's words.
- `studio-review-asset`: `approved` sends the asset to Social's media library for its client (or own work), where `list-media-assets` shows it for a post. `rejected` keeps it out. This files the asset; it does not approve or publish a post.
- `studio-request-partner-signoff`: for a draft asset of a client COMPANY that is a partner organization on Paperclip, puts a one-click Approve / Request changes card in their Inbox; their answer approves or rejects the asset through `studio-review-asset`. Nothing happens for a client that is not on Paperclip.

Scope: pass the same `client` (`company:<id>` or `contact:<id>`) on every call, or leave it out to use the client of the issue's project (own work when it has none). Never use another scope's brand or media.

## How to generate

1. `studio-estimate` with the model, prompt and params you mean to use. Too expensive or over the cap: change the request (cheaper model, shorter video, fewer variants), do not loop.
2. `studio-generate`. It returns a generation id (and a group id for a batch). Do not poll or sit waiting: Studio comments on your issue and wakes you when the file is saved. Before you end the run, set an issue monitor as a fallback (kind `external_service`, service "Studio", about 15 minutes), as for any wait on a machine.
3. When woken, run `studio-qa-asset` (when Gemini is configured) and/or `studio-get-asset` to inspect the file for artifacts (hands, faces, text, logos, flicker, lip-sync, warped products). Keep the strongest, note why, and reject duds with `studio-review-asset`.
4. Hand the keeper on: `studio-review-asset` `approved` for social work (then `list-media-assets` in Social for its media id), or `studio-link-asset` to where it is used. Record the model, prompt and asset ids on the issue so the result can be reproduced.

Models:
- **`gemini-nano-banana-3` (recommended default for images when Gemini is configured):** same 1K/2K cost as 2.1 (\$0.0336 / \$0.0504), plus `4K` (\$0.113) and `8K` (\$0.3402), up to 14 inline references, exact hex color control, custom typography, object isolation, and multi-turn consistency. Supports `params`:
  - `aspect_ratio`: `"1:1"`, `"16:9"`, `"9:16"`, `"4:5"`, `"3:4"`, `"4:3"`, `"3:2"`, `"2:3"`, `"5:4"`, `"21:9"`, etc.
  - `resolution`: `"1K"` (default), `"2K"`, `"4K"`, `"8K"`.
  - `background`: `"transparent"` (true RGBA PNG cutout — great for icons, product packshots, parallax foregrounds, video overlays), `"opaque"`, or `"auto"`.
  - `thinking_level`: `"minimal"`, `"medium"`, or `"high"` (use `"high"` for complex layouts, exact hex palettes, or multi-object edits).
  - `task`:
    - `"upscale"`: upscale 1+ `referenceAssetIds` to `"2K"`, `"4K"`, or `"8K"` while preserving composition (no prompt required).
    - `"svg_layering"`: generate an **editable layered SVG** (live `<text>` and `<g>` groups, saved as `.svg`) + flattened PNG preview (`1K`/`2K`/`4K`; both asset ids returned in `studio-generation-status.assetIds` and the wake comment).
    - `"decompose"`: split a reference image into **3–6 full-canvas registered PNG layers** (Layer 0 = inpainted opaque background; Layers 1–N = transparent RGBA foreground cutouts at exact pixel coordinates; omit `background` or leave `"auto"`, `1K`/`2K`/`4K`).
- **`gemini-omni-1.2-flash`:** video with native sound (`360p`/`720p`/`1080p`, 3–15 s, up to 6 refs).
- **Higgsfield fallbacks:** `higgsfield-ai/soul/v2/standard`, `recraft/v4.1/text-to-image`, `bytedance/seedance-2.0/text-to-video`. Always test an unfamiliar model with `studio-estimate` first (free).

## When it fails

- `studio-estimate` or `studio-generate` refuses because the cap is reached, or no cap is set (generation is off): stop. Comment the exact message and ask your manager (the company CEO for own work); only a company owner can change a cap, on the Studio page. Do not look for another way to generate.
- A generation ends `failed`: read the reason in `studio-generation-status`, fix the request, estimate again. One retry, then report.
- The Studio tools are missing from your session: comment that and set the issue blocked naming your manager. Do not fall back to the API or a key.

## Where to save (Drive rules)

- The Studio asset is the master copy. For a person to find it, also save finished files in the company's configured Shared Drive:
  - client work: `<Company Drive Root> / Clients / <Company> (<Contact>) / Assets / Images` or `Assets / Video`
  - own products: `<Company Drive Root> / Products / <Product> / Marketing assets / Images` or `Video`
- To save a Studio asset to Drive, call `studio-drive-save`. If it returns a `transferId` (videos and files over 2 MB), poll `studio-drive-transfer` until it is done.
- Never save to the Drive root, never into a personal drive folder, and never turn on "Anyone with the link".
- Human-readable file names only: `YYYY-MM-DD <Client or product> <what it is> v01.png`. No issue keys, UUIDs or Drive IDs in names.
- If the client folder doesn't exist, create it with the standard subfolders (see `pib-drive-saving`). If you can't reach Drive, say so; the Studio asset stays.

## Social content quality bar

- Follow the brand guidelines and voice for the product (company wiki / task context, `get-client-profile`). If none exist, ask rather than invent a style.
- Match the platform: 9:16 Reels/TikTok/Shorts/Stories, 4:5 or 1:1 feed, 16:9 YouTube/LinkedIn. Keep the subject inside safe margins.
- Generate 2-3 candidates only when the task needs a choice; each costs credits. For designs with copy or brand hex codes, use `gemini-nano-banana-3` (with `params.task: "svg_layering"` when you want editable SVG `<text>` layers) or set final copy in HTML/Canvas layout afterwards; always inspect rendered text with `studio-get-asset` / `studio-qa-asset`.
- Show real products, people and logos accurately. No likenesses of real people without consent. Disclose AI media where required.
- Nothing is published without the normal review path; generating an asset is not approval to post it (`pib-creative-studio`, `pib-social-content`, `pib-social-publish`).

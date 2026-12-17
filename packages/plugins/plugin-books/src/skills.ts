import { BOOKS_SKILL_KEY, BOOKS_SKILL_SLUG } from "./namespace.js";

const MARKDOWN = `# PiB Books & Amazon KDP Publishing Skill

Use the \`partnersinbiz.books\` plugin tools to research, plan, author, illustrate, preflight, stage, advertise, and scale an Amazon KDP publishing empire across comics, children's illustrated books, non-fiction guides/workbooks, fiction series, international editions, and box-set bundles.

## Core Workflows

### 1. Live Keyword Mining & Niche Validation
1. Inspect imprints, series, catalog, ads, and P&L with \`books-overview\` or \`books-list\`.
2. Call \`books-mine-keywords\` to pull live Amazon Books/Kindle buyer autocomplete phrases and auto-pack **7 clean KDP backend keyword slots** (<= 50 chars each, no title duplicates or prohibited terms).
3. Track competitor or live ASIN velocity with \`books-track-rank\` (uses Keepa/Rainforest when configured, or records manual BSR/reviews with estimated daily unit sales).
4. Record validated scorecards with \`books-save-research\` (demand/winnability/profit scores, 1-3 star competitor review gaps, 3 KDP categories, 7 keywords).

### 2. Turn a Planning Canvas or Brief Into a Book/Series Pipeline
1. **Pen name first:** find the author with \`books-list-pen-names\`, or create it with \`books-create-pen-name\` (bio, genres, voice guide, links). A pen name is the author on the cover; an imprint is the publisher. Read its voice guide and style notes with \`books-get-pen-name\` before writing; edit the profile with \`books-update-pen-name\` (a rename updates every linked book).
2. Create the imprint (\`books-create-imprint\`) if needed and the series (\`books-create-series\`), passing \`canvasBoardId\` when coming from Planning Canvas.
3. Create the book or box-set bundle with \`books-create-book\`, **set \`penNameId\`** (\`authorName\` is ignored when \`penNameId\` is set; use it for unlinked books only), with \`spawnPipeline: true\` — or call \`books-spawn-pipeline\` later — to open the standardized 5-stage Paperclip Project issues.

### 3. Build a Consistent Comic or Illustrated Book (Nano Banana 3 Workflow)
1. **Bible first:** Use \`books-upsert-bible\` to define every protagonist, location, and art style rule.
2. **Generate Character Turnaround Sheets in Studio:** Call \`studio-estimate\` + \`studio-generate\` with \`model: "gemini-nano-banana-3"\`, then save Studio asset IDs into the Bible entry's \`referenceAssetIds\` (up to 14 refs).
3. **Script pages:** Call \`books-upsert-page\` for each page with \`layoutTemplate\`, \`gutterStyle\` (\`clean\`, \`dynamic-bolt\`, \`borderless\`, \`watercolor-bleed\`), \`artStyle\`, and structured \`panels\`.
4. **Render pages via Nano Banana 3:** Call \`books-comic-prompt\` (set \`editableSvg: true\` to generate \`svg_layering\` editable speech bubbles!), then pass the returned prompt, ratio, resolution, and \`referenceAssetIds\` to Studio. Save asset IDs back with \`books-upsert-page\`.
5. **One-click International Editions & Instant SVG Bubble Translation:** Call \`books-create-translation\` (\`de\`, \`es\`, \`fr\`, \`it\`, \`ja\`) to clone a book + its comic SVG pages, then use \`books-localize-svg\` to extract and rewrite every \`<text>\` speech bubble directly inside the SVG without regenerating artwork.

### 4. Draft Prose Books, Compile Real EPUB 3 & Box-Set Bundles
- For non-fiction, workbooks, and fiction, draft chapters with \`books-upsert-chapter\`.
- For box sets / omnibuses, create a book with \`format: "bundle"\` and \`bundleBookIds: [book1, book2, book3]\`.
- Call \`books-attach-media\` to attach rendered Studio PNG/JPEG cover and comic page artwork directly to the book (base64 or Studio asset URL) so exports embed the real artwork.
- Call \`books-compile-epub\` to build a real binary \`.epub\` — automatically **Fixed-Layout Comic EPUB 3** (with embedded images + cover) for illustrated/comic books, or Reflowable EPUB 3 / stitched multi-book Box-Set Omnibus with automatic series back-matter.
- Call \`books-compile-print-pdf\` to compile a real binary **Print-Ready KDP Interior PDF 1.4** at exact Amazon KDP trim + bleed dimensions with embedded full-bleed comic spreads or paginated prose.

### 5. KDP Cover, A+ Content, Preflight, Assisted Staging & Multi-Channel Launch
1. Call \`books-cover-spec\` for exact KDP spine width, 300 DPI wrap dimensions, royalty margins, and Nano Banana 3 cover prompts, and \`books-build-aplus\` for all 5 Amazon A+ Content module specs + Studio prompts. Attach cover/A+ IDs via \`books-update-book\`.
2. Run \`books-preflight\` until \`ready: true\` (0 failures, including KDP's mandatory \`aiDisclosure\`).
3. Call \`books-export-kit\` to compile the KDP Submission Kit & print-ready HTML, then \`books-stage-kdp-draft\` to generate a \`pib-browser\` Bookshelf Draft Assist runbook. **Safety rule:** NEVER click final Publish automatically — stage as Draft (respecting Amazon's 3-titles/day cap) for human Publish approval.
4. Call \`books-launch-playbook\` (\`spawnLaunchIssues: true\`) to generate the 14-day multi-channel launch kit (\`plugin-social\` BookTok/Reels/Shorts, \`plugin-campaigns\` ARC & Reader Magnet emails, \`plugin-voice\` 45s trailer script) and open execution issues for specialist agents.
5. Import Amazon KDP Orders/Royalties/KENP via \`books-import-royalties\`, sync Amazon Ads via \`books-sync-amazon-ads\`, generate governed optimization proposals with \`books-propose-ad-changes\` (human approves every budget/campaign change), and inspect series read-through LTV via \`books-series-funnel\`.
`;

export const SKILLS = [
  {
    skillKey: BOOKS_SKILL_KEY,
    displayName: "PiB Books & Amazon KDP",
    slug: BOOKS_SKILL_SLUG,
    description: "Research KDP niches & live Amazon keywords, build series & character bibles, render Nano Banana 3 comics & covers, preflight & stage KDP drafts, and grow Amazon Ads + series LTV.",
    markdown: MARKDOWN,
    files: [] as Array<{ path: string; content: string }>,
  },
];

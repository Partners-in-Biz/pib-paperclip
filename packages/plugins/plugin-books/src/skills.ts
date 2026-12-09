import { BOOKS_SKILL_KEY, BOOKS_SKILL_SLUG } from "./namespace.js";

const MARKDOWN = `# PiB Books & Amazon KDP Publishing Skill

Use the \`partnersinbiz.books\` plugin tools to research, plan, author, illustrate, preflight, and grow an Amazon KDP publishing catalog across comics, children's illustrated books, non-fiction guides/workbooks, fiction series, and box-set bundles.

## Core Workflows

### 1. Turn a Planning Canvas or Brief Into a Book/Series Pipeline
1. Inspect existing imprints, series, and catalog with \`books-overview\` or \`books-list\`.
2. Record niche/category/keyword validation with \`books-save-research\` (demand, competition, profit scores, competitor 1-3 star review gaps, 3 KDP categories, 7 backend keywords <= 50 chars each).
3. Create the imprint (\`books-create-imprint\`) and series (\`books-create-series\`) if needed, passing \`canvasBoardId\` when coming from a Planning Canvas board.
4. Create the book or box-set bundle with \`books-create-book\` (\`spawnPipeline: true\`) — or call \`books-spawn-pipeline\` later — to open the standardized 5-stage Paperclip Project issues.

### 2. Build a Consistent Comic or Illustrated Book (Nano Banana 3 Workflow)
1. **Bible first:** Use \`books-upsert-bible\` to define every protagonist, recurring location, and art style rule.
2. **Generate Character Reference Sheets in Studio:** Call \`studio-estimate\` + \`studio-generate\` with \`model: "gemini-nano-banana-3"\` to render turnaround sheets, then save their Studio asset IDs into the Bible entry's \`referenceAssetIds\` (up to 14 refs).
3. **Script pages:** Call \`books-upsert-page\` for each page with \`layoutTemplate\`, \`gutterStyle\` (\`clean\`, \`dynamic-bolt\`, \`borderless\`, \`watercolor-bleed\`), \`artStyle\`, and structured \`panels\` (shot, visual, caption, dialogue, sfx).
4. **Render pages via Nano Banana 3:** Call \`books-comic-prompt\` (set \`editableSvg: true\` when you want live editable speech bubbles via \`svg_layering\` for typo fixes or multi-language editions!), then pass the returned \`prompt\`, \`recommendedRatio\`, \`recommendedResolution\`, and \`referenceAssetIds\` to \`studio-estimate\` + \`studio-generate\`. Save the resulting Studio asset IDs back with \`books-upsert-page\`.

### 3. Draft Prose Books & Compile Box-Set Bundles
- For non-fiction, workbooks, and fiction, outline and draft chapters with \`books-upsert-chapter\`.
- For box sets / omnibuses, create a book with \`format: "bundle"\` and \`bundleBookIds: [book1, book2, book3]\`.

### 4. KDP Cover, Preflight, Staging & Royalties
1. Call \`books-cover-spec\` to get exact Amazon KDP spine width, 300 DPI wrap dimensions, royalty margins, and Nano Banana 3 cover prompts. Generate covers & A+ modules in Studio and attach IDs with \`books-update-book\`.
2. Always run \`books-preflight\` before marking a book ready — ensure 0 failures (including KDP's mandatory \`aiDisclosure\`, <=3 categories, <=7 clean keywords, and print minimum pricing).
3. Call \`books-export-kit\` to compile the KDP Submission Kit & print-ready HTML. **Never auto-click final Publish on Amazon KDP:** stage KDP drafts for human approval and respect Amazon's 3-titles/day limit.
4. Import Amazon KDP Orders / KENP / Royalties CSVs via \`books-import-royalties\` to track revenue, KENP payout, ad spend, and **Real ACoS** across the portfolio.
`;

export const SKILLS = [
  {
    skillKey: BOOKS_SKILL_KEY,
    displayName: "PiB Books & Amazon KDP",
    slug: BOOKS_SKILL_SLUG,
    description: "Research niches, build series & character bibles, generate Nano Banana 3 comics & covers, run KDP preflight, and track KDP royalties & Real ACoS.",
    markdown: MARKDOWN,
    files: [] as Array<{ path: string; content: string }>,
  },
];

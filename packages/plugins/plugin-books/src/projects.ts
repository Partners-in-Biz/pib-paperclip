/**
 * Managed Paperclip Project & Agent Issue Pipeline for Books.
 * PiB's own imprints/books open in the managed Books project; client books route into the client's CRM project.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { resolveClientProjectId } from "@partnersinbiz/pib-plugin-kit";
import { BOOKS_PROJECT_KEY } from "./namespace.js";
import type { BookRecord } from "./domain.js";
import { updateBook } from "./db.js";

const projectCache = new Map<string, string | null>();

export async function booksProjectId(ctx: PluginContext, companyId: string): Promise<string | null> {
  if (projectCache.has(companyId)) return projectCache.get(companyId) ?? null;
  let id: string | null = null;
  try {
    id = (await ctx.projects.managed.get(BOOKS_PROJECT_KEY, companyId)).projectId ?? null;
    if (!id) id = (await ctx.projects.managed.reconcile(BOOKS_PROJECT_KEY, companyId)).projectId ?? null;
  } catch (err) {
    ctx.logger.info("Books managed project unavailable", { error: err instanceof Error ? err.message : String(err) });
  }
  projectCache.set(companyId, id);
  return id;
}

export async function projectForBook(
  ctx: PluginContext,
  companyId: string,
  book: Pick<BookRecord, "projectId" | "clientKind" | "clientRef">,
): Promise<string | undefined> {
  if (book.projectId) return book.projectId;
  const fallbackProjectId = await booksProjectId(ctx, companyId);
  const scope = book.clientKind === "company" && book.clientRef ? { kind: "company" as const, id: book.clientRef } : null;
  const resolved = await resolveClientProjectId(ctx, companyId, scope, { fallbackProjectId, kind: "books" });
  return resolved.projectId ?? undefined;
}

export interface PipelineStage {
  key: string;
  title: string;
  description: string;
}

/** Agents set the author with `penNameId`, never by typing it into `authorName`. */
function penNameStep(book: BookRecord): string {
  return book.penNameId
    ? `Author: pen name \`${book.penNameId}\` (keep it; read its voice guide with \`books-get-pen-name\`).`
    : "No pen name linked: set `penNameId` with `books-update-book`. Create the pen name first with `books-create-pen-name` (or find it with `books-list-pen-names`); do not type the author into `authorName`.";
}

export function buildPipelineStages(book: BookRecord): PipelineStage[] {
  const isVisual = book.format === "comic" || book.format === "illustrated";
  const isBundle = book.format === "bundle";
  if (isBundle) {
    return [
      {
        key: "bundle-compile",
        title: `[Book] Compile Box Set & Omnibus Front/Back Matter: ${book.title}`,
        description: `Book ID: \`${book.id}\` (Format: bundle, child books: ${book.bundleBookIds.length}).\n1. Verify child book order and cross-sell links.\n2. Compile unified omnibus interior & KDP submission kit via \`books-export-kit\`.\n3. Update bundle blurb, 3 KDP categories, and 7 backend keywords.\n4. ${penNameStep(book)}`,
      },
      {
        key: "bundle-cover",
        title: `[Book] Design Box Set Cover & 3D Bundle Mockup (Studio Nano Banana 3): ${book.title}`,
        description: `Book ID: \`${book.id}\`. Use \`books-cover-spec\` + \`studio-generate\` (model: \`gemini-nano-banana-3\`) to create the eBook cover, print wrap cover (exact spine width), and 3D box-set A+ Content banner. Attach IDs via \`books-update-book\`.`,
      },
      {
        key: "bundle-preflight",
        title: `[Book] KDP Preflight & Stage Draft for Approval: ${book.title}`,
        description: `Book ID: \`${book.id}\`. Run \`books-preflight\`. Fix every failure (categories, 7 keywords, pricing, AI disclosure). Export KDP Submission Kit and stage draft for human Publish click.`,
      },
    ];
  }
  return [
    {
      key: "research",
      title: `[Book 1/5] KDP Niche, 3 Categories & 7 Backend Keywords: ${book.title}`,
      description: `Book ID: \`${book.id}\` (${book.format}, trim ${book.trimSize}).\nFinalize competitive review gaps, 3 KDP browse categories, 7 backend keywords (<=50 chars each, no title duplicates or banned words), pricing, and blurb HTML. Save via \`books-update-book\`.\n${penNameStep(book)}`,
    },
    {
      key: "bible",
      title: `[Book 2/5] Series/Character Bible & ${isVisual ? "Page Storyboard" : "Chapter Outline"}: ${book.title}`,
      description: `Book ID: \`${book.id}\`.${book.canvasBoardId ? ` Source Planning Canvas: \`${book.canvasBoardId}\`.` : ""}\n1. Create Character & Style Bible entries via \`books-upsert-bible\`.\n2. Generate character turnaround reference sheets in Studio (\`gemini-nano-banana-3\`) and link their Studio \`referenceAssetIds\`.\n3. ${isVisual ? "Script all comic/illustrated pages (`books-upsert-page`) with panel shots, captions, and dialogue." : "Create chapter-by-chapter outlines (`books-upsert-chapter`)."}`,
    },
    {
      key: "production",
      title: `[Book 3/5] ${isVisual ? "Render Comic/Illustrated Pages (Nano Banana 3 + SVG Bubbles)" : "Draft & Edit Manuscript Chapters"}: ${book.title}`,
      description: `Book ID: \`${book.id}\`.\n${isVisual ? "For each page, call `books-comic-prompt` (with Bible referenceAssetIds) then `studio-generate` (`gemini-nano-banana-3`, `4K`, and `svg_layering` for editable speech bubbles). Save asset IDs back with `books-upsert-page`." : "Draft every chapter cleanly via `books-upsert-chapter`, verifying continuity against the Book Bible."}`,
    },
    {
      key: "cover-aplus",
      title: `[Book 4/5] KDP Front Cover, Print Wrap Cover & A+ Content: ${book.title}`,
      description: `Book ID: \`${book.id}\`. Call \`books-cover-spec\` for exact 300 DPI wrap dimensions & spine width, generate cover & A+ modules in Studio (\`gemini-nano-banana-3\`), and attach asset IDs via \`books-update-book\`.`,
    },
    {
      key: "preflight-launch",
      title: `[Book 5/5] KDP Preflight, Draft Staging & Launch Plan (Ads + Social): ${book.title}`,
      description: `Book ID: \`${book.id}\`. Run \`books-preflight\` until ready=true, generate KDP Submission Kit (\`books-export-kit\`), stage KDP Bookshelf draft for human Publish approval, and queue launch promo (Amazon Ads + BookTok/Social + Reader Magnet).`,
    },
  ];
}

export async function spawnBookPipelineIssues(
  ctx: PluginContext,
  companyId: string,
  book: BookRecord,
  assigneeAgentId?: string | null,
): Promise<{ projectId: string | null; issueIds: string[] }> {
  const projectId = (await projectForBook(ctx, companyId, book)) ?? null;
  const stages = buildPipelineStages(book);
  const issueIds: string[] = [];
  for (const stage of stages) {
    const created = await ctx.issues.create({
      companyId,
      projectId: projectId ?? undefined,
      title: stage.title,
      description: stage.description,
      status: "todo",
      priority: "medium",
      ...(assigneeAgentId ? { assigneeAgentId } : {}),
    });
    if (created?.id) issueIds.push(created.id);
  }
  await updateBook(ctx, companyId, book.id, {
    projectId: projectId ?? book.projectId,
    pipelineIssueIds: [...book.pipelineIssueIds, ...issueIds],
    status: book.status === "idea" ? "research" : book.status,
  });
  return { projectId, issueIds };
}

export async function spawnLaunchPlaybookIssues(
  ctx: PluginContext,
  companyId: string,
  book: BookRecord,
  counts: { socialPosts: number; emails: number; aplusModules: number },
): Promise<{ projectId: string | null; issueIds: string[] }> {
  const projectId = (await projectForBook(ctx, companyId, book)) ?? null;
  const tasks = [
    {
      title: `[Launch - Social] Schedule ${counts.socialPosts} BookTok / Reels / Pinterest Posts: ${book.title}`,
      description: `Book ID: \`${book.id}\`. Use the saved launch playbook (\`books-launch-playbook\`) to schedule the 14-day BookTok, Reels, Shorts, Pinterest, and LinkedIn posts inside \`plugin-social\`.`,
    },
    {
      title: `[Launch - Campaigns] Queue ${counts.emails}-Email ARC & Reader Magnet Sequence: ${book.title}`,
      description: `Book ID: \`${book.id}\`. Build the ARC review team & Reader Magnet launch sequence in \`plugin-campaigns\` using the copy from \`books-launch-playbook\`.`,
    },
    {
      title: `[Launch - Studio & Voice] Render ${counts.aplusModules} Amazon A+ Modules & 45s Video Trailer: ${book.title}`,
      description: `Book ID: \`${book.id}\`. Render the 5 Amazon KDP A+ Content modules via \`plugin-studio\` (Nano Banana 3) and record the 45-second trailer voiceover script.`,
    },
  ];
  const issueIds: string[] = [];
  for (const t of tasks) {
    const created = await ctx.issues.create({
      companyId,
      projectId: projectId ?? undefined,
      title: t.title,
      description: t.description,
      status: "todo",
      priority: "medium",
    });
    if (created?.id) issueIds.push(created.id);
  }
  return { projectId, issueIds };
}

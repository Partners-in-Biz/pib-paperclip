import {
  definePlugin,
  runWorker,
  type PluginContext,
  type PluginPerformActionContext,
  type ToolResult,
  type ToolRunContext,
} from "@paperclipai/plugin-sdk";
import {
  COCKPIT_ROUTE,
  SETUP_STATUS_ROUTE,
  normalizeToolResult,
  registerCanvasCards,
} from "@partnersinbiz/pib-plugin-kit";
import {
  createBook,
  createImprint,
  createSeries,
  getBook,
  getConnectorConfig,
  getResearch,
  importRoyaltyRows,
  listBibleEntries,
  listBooks,
  listChapters,
  listImprints,
  listPages,
  listResearch,
  listRoyalties,
  listSeries,
  saveConnectorConfig,
  updateBook,
  upsertBibleEntry,
  upsertChapter,
  upsertPage,
  upsertResearch,
} from "./db.js";
import {
  BOOK_FORMATS,
  BOOK_STATUSES,
  KDP_PAPER_STOCKS,
  isBookFormat,
  isBookStatus,
  isPaperStock,
  type BookRecord,
  type ComicPanel,
  type KdpMarketplace,
} from "./domain.js";
import {
  calculateKdpCoverSpec,
  estimateKdpRoyalties,
  parseKdpRoyaltyCsv,
  runKdpPreflight,
  summarizePnl,
} from "./kdp-math.js";
import {
  buildBookPrintHtml,
  buildCharacterSheetPrompt,
  buildComicPagePrompt,
  buildCoverPrompt,
  buildKdpSubmissionKit,
} from "./comic-engine.js";
import { bookCardKinds } from "./canvas-cards.js";
import { spawnBookPipelineIssues } from "./projects.js";
import { PLUGIN_ID, PLUGIN_VERSION } from "./namespace.js";
import { BOOKS_TOOLS } from "./tools.js";

function objParams(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function reqCompanyId(p: Record<string, unknown>, fallback?: string): string {
  const id = typeof p.companyId === "string" && p.companyId.trim() ? p.companyId.trim() : fallback?.trim() ?? "";
  if (!id) throw new Error("companyId is required.");
  return id;
}

function reqStr(p: Record<string, unknown>, key: string): string {
  const v = typeof p[key] === "string" ? (p[key] as string).trim() : "";
  if (!v) throw new Error(`${key} is required.`);
  return v;
}

const optStr = (p: Record<string, unknown>, key: string): string | undefined =>
  typeof p[key] === "string" ? (p[key] as string) : undefined;
const optNum = (p: Record<string, unknown>, key: string): number | undefined =>
  typeof p[key] === "number" && Number.isFinite(p[key] as number) ? (p[key] as number) : undefined;
const optBool = (p: Record<string, unknown>, key: string): boolean | undefined =>
  typeof p[key] === "boolean" ? (p[key] as boolean) : undefined;
const optStrArr = (p: Record<string, unknown>, key: string): string[] | undefined =>
  Array.isArray(p[key]) ? (p[key] as unknown[]).filter((x): x is string => typeof x === "string") : undefined;

async function buildOverview(ctx: PluginContext, companyId: string) {
  const [imprints, series, books, research, royalties, connector] = await Promise.all([
    listImprints(ctx, companyId),
    listSeries(ctx, companyId),
    listBooks(ctx, companyId),
    listResearch(ctx, companyId),
    listRoyalties(ctx, companyId),
    getConnectorConfig(ctx, companyId),
  ]);
  const pnl = summarizePnl(royalties);
  const byStatus: Record<string, number> = {};
  for (const s of BOOK_STATUSES) byStatus[s] = 0;
  for (const b of books) byStatus[b.status] = (byStatus[b.status] ?? 0) + 1;
  return { imprints, series, books, research, royalties, connector, pnl, byStatus };
}

async function buildBookDetail(ctx: PluginContext, companyId: string, bookId: string) {
  const book = await getBook(ctx, companyId, bookId);
  if (!book) throw new Error("Book not found.");
  const [bible, chapters, pages, royalties, seriesBooks] = await Promise.all([
    listBibleEntries(ctx, companyId, { bookId: book.id, seriesId: book.seriesId }),
    listChapters(ctx, companyId, book.id),
    listPages(ctx, companyId, book.id),
    listRoyalties(ctx, companyId, book.id),
    book.seriesId ? listBooks(ctx, companyId, { seriesId: book.seriesId }) : Promise.resolve([]),
  ]);
  const coverSpec = calculateKdpCoverSpec(book.trimSize, book.targetPages, book.paperStock);
  const royaltyEst = estimateKdpRoyalties({
    ebookPriceCents: book.ebookPriceCents,
    listPriceCents: book.listPriceCents,
    pageCount: book.targetPages,
    paperStock: book.paperStock,
  });
  const preflight = runKdpPreflight(book, {
    chapters: chapters.length,
    pages: pages.length,
    renderedPages: pages.filter((p) => Boolean(p.studioAssetId)).length,
  });
  const pnl = summarizePnl(royalties);
  return { book, bible, chapters, pages, royalties, seriesBooks, coverSpec, royaltyEst, preflight, pnl };
}

let pluginCtx: PluginContext | null = null;

const plugin = definePlugin({
  async setup(ctx: PluginContext) {
    pluginCtx = ctx;
    // --- Planning Canvas cards (`card-book`, `card-series`, `card-niche`) ---
    registerCanvasCards({
      register: (key, handler) => ctx.actions.register(key, handler),
      kinds: bookCardKinds(ctx),
    });

    // --- UI Data handlers ---
    ctx.data.register("overview", async (params) => {
      const p = objParams(params);
      return buildOverview(ctx, reqCompanyId(p));
    });

    ctx.data.register("book-detail", async (params) => {
      const p = objParams(params);
      return buildBookDetail(ctx, reqCompanyId(p), reqStr(p, "bookId"));
    });

    // --- Board / UI Actions ---
    const act = (key: string, fn: (companyId: string, p: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>) =>
      ctx.actions.register(key, async (params, context) => {
        const p = objParams(params);
        return fn(reqCompanyId(p, context?.companyId ?? undefined), p, context);
      });

    act("create-imprint", async (companyId, p) => {
      return createImprint(ctx, companyId, {
        name: reqStr(p, "name"),
        penName: optStr(p, "penName") ?? "",
        tagline: optStr(p, "tagline") ?? "",
        bio: optStr(p, "bio") ?? "",
        brandKitId: optStr(p, "brandKitId") ?? null,
        defaultMarketplace: (optStr(p, "defaultMarketplace") as KdpMarketplace) ?? "US",
      });
    });

    act("create-series", async (companyId, p) => {
      return createSeries(ctx, companyId, {
        title: reqStr(p, "title"),
        subtitle: optStr(p, "subtitle") ?? "",
        imprintId: optStr(p, "imprintId") ?? null,
        format: isBookFormat(p.format) ? p.format : "comic",
        description: optStr(p, "description") ?? "",
        styleGuide: optStr(p, "styleGuide") ?? "",
        referenceAssetIds: optStrArr(p, "referenceAssetIds") ?? [],
        targetBooks: optNum(p, "targetBooks") ?? 3,
        canvasBoardId: optStr(p, "canvasBoardId") ?? null,
      });
    });

    act("create-book", async (companyId, p) => {
      const book = await createBook(ctx, companyId, {
        title: reqStr(p, "title"),
        subtitle: optStr(p, "subtitle") ?? "",
        authorName: optStr(p, "authorName") ?? "",
        format: isBookFormat(p.format) ? p.format : "comic",
        imprintId: optStr(p, "imprintId") || null,
        seriesId: optStr(p, "seriesId") || null,
        seriesOrder: optNum(p, "seriesOrder") ?? null,
        language: optStr(p, "language") ?? "en",
        trimSize: optStr(p, "trimSize"),
        paperStock: isPaperStock(p.paperStock) ? p.paperStock : undefined,
        bleed: optBool(p, "bleed"),
        targetPages: optNum(p, "targetPages"),
        ebookPriceCents: optNum(p, "ebookPriceCents"),
        listPriceCents: optNum(p, "listPriceCents"),
        categories: optStrArr(p, "categories") ?? [],
        keywords: optStrArr(p, "keywords") ?? [],
        descriptionHtml: optStr(p, "descriptionHtml") ?? "",
        bundleBookIds: optStrArr(p, "bundleBookIds") ?? [],
        canvasBoardId: optStr(p, "canvasBoardId") || null,
      });
      let pipeline: { projectId: string | null; issueIds: string[] } | null = null;
      if (p.spawnPipeline === true) {
        pipeline = await spawnBookPipelineIssues(ctx, companyId, book);
      }
      return { book: (await getBook(ctx, companyId, book.id)) ?? book, pipeline };
    });

    act("update-book", async (companyId, p) => {
      const bookId = reqStr(p, "bookId");
      const patch: Partial<BookRecord> = {};
      if (optStr(p, "title") !== undefined) patch.title = optStr(p, "title");
      if (optStr(p, "subtitle") !== undefined) patch.subtitle = optStr(p, "subtitle");
      if (optStr(p, "authorName") !== undefined) patch.authorName = optStr(p, "authorName");
      if (isBookStatus(p.status)) patch.status = p.status;
      if (isBookFormat(p.format)) patch.format = p.format;
      if (optStr(p, "language") !== undefined) patch.language = optStr(p, "language");
      if (optStr(p, "descriptionHtml") !== undefined) patch.descriptionHtml = optStr(p, "descriptionHtml");
      if (optStrArr(p, "categories")) patch.categories = optStrArr(p, "categories");
      if (optStrArr(p, "keywords")) patch.keywords = optStrArr(p, "keywords");
      if (optStr(p, "trimSize")) patch.trimSize = optStr(p, "trimSize");
      if (isPaperStock(p.paperStock)) patch.paperStock = p.paperStock;
      if (optBool(p, "bleed") !== undefined) patch.bleed = optBool(p, "bleed");
      if (optNum(p, "targetPages") !== undefined) patch.targetPages = optNum(p, "targetPages");
      if (optNum(p, "ebookPriceCents") !== undefined) patch.ebookPriceCents = optNum(p, "ebookPriceCents");
      if (optNum(p, "listPriceCents") !== undefined) patch.listPriceCents = optNum(p, "listPriceCents");
      if ("coverAssetId" in p) patch.coverAssetId = optStr(p, "coverAssetId") || null;
      if ("wrapCoverAssetId" in p) patch.wrapCoverAssetId = optStr(p, "wrapCoverAssetId") || null;
      if (optStrArr(p, "aplusAssetIds")) patch.aplusAssetIds = optStrArr(p, "aplusAssetIds");
      if (optStrArr(p, "bundleBookIds")) patch.bundleBookIds = optStrArr(p, "bundleBookIds");
      if ("asin" in p) patch.asin = optStr(p, "asin") || null;
      if ("isbn" in p) patch.isbn = optStr(p, "isbn") || null;
      if ("kdpUrl" in p) patch.kdpUrl = optStr(p, "kdpUrl") || null;
      if (optNum(p, "bsr") !== undefined) patch.bsr = optNum(p, "bsr");
      if (optBool(p, "kdpSelectEnrolled") !== undefined) patch.kdpSelectEnrolled = optBool(p, "kdpSelectEnrolled");
      if (p.aiDisclosure && typeof p.aiDisclosure === "object") patch.aiDisclosure = p.aiDisclosure as BookRecord["aiDisclosure"];
      const updated = await updateBook(ctx, companyId, bookId, patch);
      if (!updated) throw new Error("Book not found.");
      return { book: updated };
    });

    act("spawn-pipeline", async (companyId, p) => {
      const book = await getBook(ctx, companyId, reqStr(p, "bookId"));
      if (!book) throw new Error("Book not found.");
      return spawnBookPipelineIssues(ctx, companyId, book, optStr(p, "assigneeAgentId"));
    });

    act("upsert-bible", async (companyId, p) => {
      const entry = await upsertBibleEntry(ctx, companyId, {
        id: optStr(p, "id"),
        bookId: optStr(p, "bookId") || null,
        seriesId: optStr(p, "seriesId") || null,
        entryType: (optStr(p, "entryType") as "character" | "location" | "style" | "fact" | "glossary") ?? "character",
        name: reqStr(p, "name"),
        summary: optStr(p, "summary") ?? "",
        visualPrompt: optStr(p, "visualPrompt") ?? "",
        referenceAssetIds: optStrArr(p, "referenceAssetIds") ?? [],
      });
      const sheetPrompt = entry.entryType === "character"
        ? buildCharacterSheetPrompt(entry.name, entry.visualPrompt || entry.summary, optStr(p, "artStyle") ?? "watercolor-comic")
        : null;
      return { entry, characterSheetPrompt: sheetPrompt };
    });

    act("upsert-chapter", async (companyId, p) => {
      return upsertChapter(ctx, companyId, {
        id: optStr(p, "id"),
        bookId: reqStr(p, "bookId"),
        position: optNum(p, "position") ?? 1,
        title: reqStr(p, "title"),
        outline: optStr(p, "outline") ?? "",
        contentMd: optStr(p, "contentMd") ?? "",
        status: (optStr(p, "status") as "outline" | "draft" | "edited" | "approved") ?? "outline",
      });
    });

    act("upsert-page", async (companyId, p) => {
      return upsertPage(ctx, companyId, {
        id: optStr(p, "id"),
        bookId: reqStr(p, "bookId"),
        pageNumber: optNum(p, "pageNumber") ?? 1,
        layoutTemplate: optStr(p, "layoutTemplate") ?? "dynamic-3",
        gutterStyle: (optStr(p, "gutterStyle") as "clean" | "dynamic-bolt" | "borderless" | "watercolor-bleed") ?? "clean",
        artStyle: optStr(p, "artStyle") ?? "watercolor-comic",
        panels: Array.isArray(p.panels) ? (p.panels as ComicPanel[]) : [],
        referenceAssetIds: optStrArr(p, "referenceAssetIds") ?? [],
        promptOverride: optStr(p, "promptOverride") ?? "",
        studioAssetId: optStr(p, "studioAssetId") || null,
        svgAssetId: optStr(p, "svgAssetId") || null,
        status: (optStr(p, "status") as "scripted" | "generating" | "review" | "approved") ?? "scripted",
        notes: optStr(p, "notes") ?? "",
      });
    });

    act("comic-prompt", async (companyId, p) => {
      const book = await getBook(ctx, companyId, reqStr(p, "bookId"));
      if (!book) throw new Error("Book not found.");
      const pageNumber = optNum(p, "pageNumber") ?? 1;
      const [pages, bible] = await Promise.all([
        listPages(ctx, companyId, book.id),
        listBibleEntries(ctx, companyId, { bookId: book.id, seriesId: book.seriesId }),
      ]);
      const page = pages.find((x) => x.pageNumber === pageNumber);
      if (!page) throw new Error(`Page ${pageNumber} not found for this book.`);
      return buildComicPagePrompt({ book, page, bible, editableSvg: optBool(p, "editableSvg") });
    });

    act("export-kit", async (companyId, p) => {
      const detail = await buildBookDetail(ctx, companyId, reqStr(p, "bookId"));
      const childBooks = detail.book.bundleBookIds.length
        ? (await Promise.all(detail.book.bundleBookIds.map((id) => getBook(ctx, companyId, id)))).filter((b): b is BookRecord => b !== null)
        : undefined;
      const kit = buildKdpSubmissionKit({
        book: detail.book,
        chapters: detail.chapters,
        pages: detail.pages,
        childBooks,
      });
      const printHtml = buildBookPrintHtml({
        book: detail.book,
        chapters: detail.chapters,
        pages: detail.pages,
        seriesBooks: detail.seriesBooks,
      });
      return { kit, printHtml };
    });

    act("save-research", async (companyId, p) => {
      return upsertResearch(ctx, companyId, {
        id: optStr(p, "id"),
        niche: reqStr(p, "niche"),
        format: isBookFormat(p.format) ? p.format : "comic",
        marketplace: (optStr(p, "marketplace") as KdpMarketplace) ?? "US",
        demandScore: optNum(p, "demandScore") ?? 50,
        competitionScore: optNum(p, "competitionScore") ?? 50,
        profitScore: optNum(p, "profitScore") ?? 50,
        avgBsr: optNum(p, "avgBsr") ?? null,
        avgReviews: optNum(p, "avgReviews") ?? null,
        avgPriceCents: optNum(p, "avgPriceCents") ?? null,
        recommendedCategories: optStrArr(p, "recommendedCategories") ?? [],
        recommendedKeywords: optStrArr(p, "recommendedKeywords") ?? [],
        reviewGaps: optStr(p, "reviewGaps") ?? "",
        notes: optStr(p, "notes") ?? "",
        status: (optStr(p, "status") as "draft" | "validated" | "promoted" | "rejected") ?? "draft",
        canvasBoardId: optStr(p, "canvasBoardId") || null,
      });
    });

    act("promote-research", async (companyId, p) => {
      const research = await getResearch(ctx, companyId, reqStr(p, "researchId"));
      if (!research) throw new Error("Research card not found.");
      const book = await createBook(ctx, companyId, {
        title: optStr(p, "title") || research.niche,
        format: research.format,
        categories: research.recommendedCategories,
        keywords: research.recommendedKeywords,
        listPriceCents: research.avgPriceCents ?? 1299,
        canvasBoardId: research.canvasBoardId,
        status: "bible",
      });
      await upsertResearch(ctx, companyId, {
        ...research,
        status: "promoted",
        promotedBookId: book.id,
      });
      const pipeline = p.spawnPipeline === true ? await spawnBookPipelineIssues(ctx, companyId, book) : null;
      return { book, pipeline };
    });

    act("import-royalties", async (companyId, p) => {
      const rows = parseKdpRoyaltyCsv(reqStr(p, "csvText"));
      if (!rows.length) throw new Error("No royalty rows found in CSV/TSV.");
      const res = await importRoyaltyRows(ctx, companyId, rows, optStr(p, "source") ?? "csv_import");
      return { ...res, parsed: rows.length };
    });

    act("save-connector", async (companyId, p) => {
      return saveConnectorConfig(ctx, companyId, {
        kdpAccountLabel: optStr(p, "kdpAccountLabel"),
        defaultMarketplace: optStr(p, "defaultMarketplace") as KdpMarketplace | undefined,
        researchProvider: optStr(p, "researchProvider") as "manual" | "keepa" | "rainforest" | "dataforseo" | undefined,
        amazonAdsProfileId: optStr(p, "amazonAdsProfileId"),
        browserAssistEnabled: optBool(p, "browserAssistEnabled"),
        dailyPublishCap: optNum(p, "dailyPublishCap"),
      });
    });

    // --- Agent Tools ---
    const toolDecls = new Map(BOOKS_TOOLS.map((t) => [t.name, t]));
    const tool = (name: string, fn: (companyId: string, p: Record<string, unknown>, runCtx: ToolRunContext) => Promise<unknown>) => {
      const decl = toolDecls.get(name);
      if (!decl) throw new Error(`Missing tool declaration for ${name}`);
      ctx.tools.register(
        name,
        { displayName: decl.displayName, description: decl.description, parametersSchema: decl.parametersSchema },
        async (params: unknown, runCtx: ToolRunContext): Promise<ToolResult> => {
          try {
            const out = await fn(runCtx.companyId, objParams(params), runCtx);
            return normalizeToolResult({ content: JSON.stringify(out, null, 2), data: out });
          } catch (err) {
            return normalizeToolResult({
              error: err instanceof Error ? err.message : String(err),
            });
          }
        },
      );
    };

    tool("books-overview", (companyId) => buildOverview(ctx, companyId));
    tool("books-list", (companyId, p) =>
      listBooks(ctx, companyId, {
        format: optStr(p, "format"),
        status: optStr(p, "status"),
        seriesId: optStr(p, "seriesId"),
        imprintId: optStr(p, "imprintId"),
      }),
    );
    tool("books-get", (companyId, p) => buildBookDetail(ctx, companyId, reqStr(p, "bookId")));
    tool("books-create-imprint", (companyId, p) =>
      createImprint(ctx, companyId, {
        name: reqStr(p, "name"),
        penName: optStr(p, "penName") ?? "",
        tagline: optStr(p, "tagline") ?? "",
        bio: optStr(p, "bio") ?? "",
        brandKitId: optStr(p, "brandKitId") ?? null,
        defaultMarketplace: (optStr(p, "defaultMarketplace") as KdpMarketplace) ?? "US",
      }),
    );
    tool("books-create-series", (companyId, p) =>
      createSeries(ctx, companyId, {
        title: reqStr(p, "title"),
        subtitle: optStr(p, "subtitle") ?? "",
        imprintId: optStr(p, "imprintId") ?? null,
        format: isBookFormat(p.format) ? p.format : "comic",
        description: optStr(p, "description") ?? "",
        styleGuide: optStr(p, "styleGuide") ?? "",
        referenceAssetIds: optStrArr(p, "referenceAssetIds") ?? [],
        targetBooks: optNum(p, "targetBooks") ?? 3,
        canvasBoardId: optStr(p, "canvasBoardId") ?? null,
      }),
    );
    tool("books-create-book", async (companyId, p) => {
      const book = await createBook(ctx, companyId, {
        title: reqStr(p, "title"),
        subtitle: optStr(p, "subtitle") ?? "",
        authorName: optStr(p, "authorName") ?? "",
        format: isBookFormat(p.format) ? p.format : "comic",
        imprintId: optStr(p, "imprintId") ?? null,
        seriesId: optStr(p, "seriesId") ?? null,
        seriesOrder: optNum(p, "seriesOrder") ?? null,
        language: optStr(p, "language") ?? "en",
        trimSize: optStr(p, "trimSize"),
        paperStock: isPaperStock(p.paperStock) ? p.paperStock : undefined,
        bleed: optBool(p, "bleed"),
        targetPages: optNum(p, "targetPages"),
        ebookPriceCents: optNum(p, "ebookPriceCents"),
        listPriceCents: optNum(p, "listPriceCents"),
        categories: optStrArr(p, "categories") ?? [],
        keywords: optStrArr(p, "keywords") ?? [],
        descriptionHtml: optStr(p, "descriptionHtml") ?? "",
        bundleBookIds: optStrArr(p, "bundleBookIds") ?? [],
        canvasBoardId: optStr(p, "canvasBoardId") ?? null,
      });
      const pipeline = p.spawnPipeline === true ? await spawnBookPipelineIssues(ctx, companyId, book) : null;
      return { book: (await getBook(ctx, companyId, book.id)) ?? book, pipeline };
    });
    tool("books-update-book", async (companyId, p) => {
      const bookId = reqStr(p, "bookId");
      const patch: Partial<BookRecord> = {};
      if (optStr(p, "title") !== undefined) patch.title = optStr(p, "title");
      if (optStr(p, "subtitle") !== undefined) patch.subtitle = optStr(p, "subtitle");
      if (optStr(p, "authorName") !== undefined) patch.authorName = optStr(p, "authorName");
      if (isBookStatus(p.status)) patch.status = p.status;
      if (optStr(p, "descriptionHtml") !== undefined) patch.descriptionHtml = optStr(p, "descriptionHtml");
      if (optStrArr(p, "categories")) patch.categories = optStrArr(p, "categories");
      if (optStrArr(p, "keywords")) patch.keywords = optStrArr(p, "keywords");
      if (optStr(p, "trimSize")) patch.trimSize = optStr(p, "trimSize");
      if (isPaperStock(p.paperStock)) patch.paperStock = p.paperStock;
      if (optBool(p, "bleed") !== undefined) patch.bleed = optBool(p, "bleed");
      if (optNum(p, "targetPages") !== undefined) patch.targetPages = optNum(p, "targetPages");
      if (optNum(p, "ebookPriceCents") !== undefined) patch.ebookPriceCents = optNum(p, "ebookPriceCents");
      if (optNum(p, "listPriceCents") !== undefined) patch.listPriceCents = optNum(p, "listPriceCents");
      if ("coverAssetId" in p) patch.coverAssetId = optStr(p, "coverAssetId") || null;
      if ("wrapCoverAssetId" in p) patch.wrapCoverAssetId = optStr(p, "wrapCoverAssetId") || null;
      if (optStrArr(p, "aplusAssetIds")) patch.aplusAssetIds = optStrArr(p, "aplusAssetIds");
      if ("asin" in p) patch.asin = optStr(p, "asin") || null;
      if ("isbn" in p) patch.isbn = optStr(p, "isbn") || null;
      if ("kdpUrl" in p) patch.kdpUrl = optStr(p, "kdpUrl") || null;
      if (optNum(p, "bsr") !== undefined) patch.bsr = optNum(p, "bsr");
      if (optBool(p, "kdpSelectEnrolled") !== undefined) patch.kdpSelectEnrolled = optBool(p, "kdpSelectEnrolled");
      if (p.aiDisclosure && typeof p.aiDisclosure === "object") patch.aiDisclosure = p.aiDisclosure as BookRecord["aiDisclosure"];
      const updated = await updateBook(ctx, companyId, bookId, patch);
      if (!updated) throw new Error("Book not found.");
      return updated;
    });
    tool("books-spawn-pipeline", async (companyId, p) => {
      const book = await getBook(ctx, companyId, reqStr(p, "bookId"));
      if (!book) throw new Error("Book not found.");
      return spawnBookPipelineIssues(ctx, companyId, book, optStr(p, "assigneeAgentId"));
    });
    tool("books-upsert-bible", async (companyId, p) => {
      const entry = await upsertBibleEntry(ctx, companyId, {
        id: optStr(p, "id"),
        bookId: optStr(p, "bookId") ?? null,
        seriesId: optStr(p, "seriesId") ?? null,
        entryType: (optStr(p, "entryType") as "character" | "location" | "style" | "fact" | "glossary") ?? "character",
        name: reqStr(p, "name"),
        summary: optStr(p, "summary") ?? "",
        visualPrompt: optStr(p, "visualPrompt") ?? "",
        referenceAssetIds: optStrArr(p, "referenceAssetIds") ?? [],
      });
      return {
        entry,
        characterSheetPrompt:
          entry.entryType === "character" ? buildCharacterSheetPrompt(entry.name, entry.visualPrompt || entry.summary, "watercolor-comic") : null,
      };
    });
    tool("books-upsert-chapter", (companyId, p) =>
      upsertChapter(ctx, companyId, {
        id: optStr(p, "id"),
        bookId: reqStr(p, "bookId"),
        position: optNum(p, "position") ?? 1,
        title: reqStr(p, "title"),
        outline: optStr(p, "outline") ?? "",
        contentMd: optStr(p, "contentMd") ?? "",
        status: (optStr(p, "status") as "outline" | "draft" | "edited" | "approved") ?? "outline",
      }),
    );
    tool("books-upsert-page", (companyId, p) =>
      upsertPage(ctx, companyId, {
        id: optStr(p, "id"),
        bookId: reqStr(p, "bookId"),
        pageNumber: optNum(p, "pageNumber") ?? 1,
        layoutTemplate: optStr(p, "layoutTemplate") ?? "dynamic-3",
        gutterStyle: (optStr(p, "gutterStyle") as "clean" | "dynamic-bolt" | "borderless" | "watercolor-bleed") ?? "clean",
        artStyle: optStr(p, "artStyle") ?? "watercolor-comic",
        panels: Array.isArray(p.panels) ? (p.panels as ComicPanel[]) : [],
        referenceAssetIds: optStrArr(p, "referenceAssetIds") ?? [],
        promptOverride: optStr(p, "promptOverride") ?? "",
        studioAssetId: optStr(p, "studioAssetId") ?? null,
        svgAssetId: optStr(p, "svgAssetId") ?? null,
        status: (optStr(p, "status") as "scripted" | "generating" | "review" | "approved") ?? "scripted",
        notes: optStr(p, "notes") ?? "",
      }),
    );
    tool("books-comic-prompt", async (companyId, p) => {
      const book = await getBook(ctx, companyId, reqStr(p, "bookId"));
      if (!book) throw new Error("Book not found.");
      const pageNumber = optNum(p, "pageNumber") ?? 1;
      const [pages, bible] = await Promise.all([
        listPages(ctx, companyId, book.id),
        listBibleEntries(ctx, companyId, { bookId: book.id, seriesId: book.seriesId }),
      ]);
      const page = pages.find((x) => x.pageNumber === pageNumber);
      if (!page) throw new Error(`Page ${pageNumber} not found.`);
      return buildComicPagePrompt({ book, page, bible, editableSvg: optBool(p, "editableSvg") });
    });
    tool("books-cover-spec", async (companyId, p) => {
      const book = await getBook(ctx, companyId, reqStr(p, "bookId"));
      if (!book) throw new Error("Book not found.");
      const kind = optStr(p, "kind") === "wrap" ? "wrap" : "ebook";
      const cover = buildCoverPrompt(book, optStr(p, "artDirection") ?? "vibrant editorial bookstore quality", kind);
      const royalty = estimateKdpRoyalties({
        ebookPriceCents: book.ebookPriceCents,
        listPriceCents: book.listPriceCents,
        pageCount: book.targetPages,
        paperStock: book.paperStock,
      });
      return { ...cover, royalty };
    });
    tool("books-preflight", async (companyId, p) => {
      const detail = await buildBookDetail(ctx, companyId, reqStr(p, "bookId"));
      return detail.preflight;
    });
    tool("books-export-kit", async (companyId, p) => {
      const detail = await buildBookDetail(ctx, companyId, reqStr(p, "bookId"));
      const childBooks = detail.book.bundleBookIds.length
        ? (await Promise.all(detail.book.bundleBookIds.map((id) => getBook(ctx, companyId, id)))).filter((b): b is BookRecord => b !== null)
        : undefined;
      return {
        kit: buildKdpSubmissionKit({ book: detail.book, chapters: detail.chapters, pages: detail.pages, childBooks }),
        printHtml: buildBookPrintHtml({ book: detail.book, chapters: detail.chapters, pages: detail.pages, seriesBooks: detail.seriesBooks }),
      };
    });
    tool("books-save-research", (companyId, p) =>
      upsertResearch(ctx, companyId, {
        id: optStr(p, "id"),
        niche: reqStr(p, "niche"),
        format: isBookFormat(p.format) ? p.format : "comic",
        marketplace: (optStr(p, "marketplace") as KdpMarketplace) ?? "US",
        demandScore: optNum(p, "demandScore") ?? 50,
        competitionScore: optNum(p, "competitionScore") ?? 50,
        profitScore: optNum(p, "profitScore") ?? 50,
        avgBsr: optNum(p, "avgBsr") ?? null,
        avgReviews: optNum(p, "avgReviews") ?? null,
        avgPriceCents: optNum(p, "avgPriceCents") ?? null,
        recommendedCategories: optStrArr(p, "recommendedCategories") ?? [],
        recommendedKeywords: optStrArr(p, "recommendedKeywords") ?? [],
        reviewGaps: optStr(p, "reviewGaps") ?? "",
        notes: optStr(p, "notes") ?? "",
        status: (optStr(p, "status") as "draft" | "validated" | "promoted" | "rejected") ?? "draft",
        canvasBoardId: optStr(p, "canvasBoardId") ?? null,
      }),
    );
    tool("books-import-royalties", async (companyId, p) => {
      const rows = parseKdpRoyaltyCsv(reqStr(p, "csvText"));
      if (!rows.length) throw new Error("No royalty rows found in CSV/TSV.");
      return importRoyaltyRows(ctx, companyId, rows, optStr(p, "source") ?? "csv_import");
    });

  },
  async onApiRequest(req) {
    if (!pluginCtx) return { status: 503, body: { error: "Books plugin is not ready." } };
    const companyId = req.companyId ?? "";
    if (req.routeKey === SETUP_STATUS_ROUTE.routeKey) {
      const [imprints, books, connector] = companyId
        ? await Promise.all([listImprints(pluginCtx, companyId), listBooks(pluginCtx, companyId), getConnectorConfig(pluginCtx, companyId)])
        : [[], [], null];
      return {
        status: 200,
        body: {
          pluginKey: PLUGIN_ID,
          version: PLUGIN_VERSION,
          ready: imprints.length > 0,
          checks: [
            { id: "imprint", label: "Publishing imprint configured", ok: imprints.length > 0 },
            { id: "kdp-account", label: "Amazon KDP connector profile named", ok: Boolean(connector?.kdpAccountLabel) },
            { id: "catalog", label: "At least one book or series started", ok: books.length > 0 },
          ],
        },
      };
    }
    if (req.routeKey === COCKPIT_ROUTE.routeKey) {
      if (!companyId) return { status: 400, body: { error: "companyId required" } };
      const ov = await buildOverview(pluginCtx, companyId);
      return {
        status: 200,
        body: {
          pluginKey: PLUGIN_ID,
          metrics: {
            booksTotal: ov.books.length,
            booksLive: ov.byStatus.live ?? 0,
            seriesTotal: ov.series.length,
            revenueCents: ov.pnl.totalRevenueCents,
            adSpendCents: ov.pnl.totalAdSpendCents,
            netProfitCents: ov.pnl.netProfitCents,
            realAcosPct: ov.pnl.realAcosPct,
            unitsSold: ov.pnl.totalUnits,
            kenpRead: ov.pnl.totalKenpRead,
          },
          formats: BOOK_FORMATS,
        },
      };
    }
    return { status: 404, body: { error: "Not found" } };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);

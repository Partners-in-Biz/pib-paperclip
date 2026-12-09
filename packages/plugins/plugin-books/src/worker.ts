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
  createSkillSyncer,
  normalizeToolResult,
  registerCanvasCards,
  syncManagedSkills,
} from "@partnersinbiz/pib-plugin-kit";
import {
  cloneBookForTranslation,
  countRecentDraftRuns,
  createBook,
  createDraftRun,
  createImprint,
  createSeries,
  decideAdProposal,
  getBook,
  getConnectorConfig,
  getLaunchKit,
  getResearch,
  getSeries,
  importRoyaltyRows,
  insertAdProposals,
  insertRankSnapshot,
  listAdCampaigns,
  listAdProposals,
  listBibleEntries,
  listBookMediaFull,
  listBookMediaMeta,
  listBooks,
  listChapters,
  listDraftRuns,
  listImprints,
  listPages,
  listRankSnapshots,
  listResearch,
  listRoyalties,
  listSeries,
  saveConnectorConfig,
  saveLaunchKit,
  updateBook,
  updateDraftRunStatus,
  upsertAdCampaigns,
  upsertBibleEntry,
  upsertBookMedia,
  upsertChapter,
  upsertPage,
  upsertResearch,
} from "./db.js";
import {
  BOOK_FORMATS,
  BOOK_STATUSES,
  isBookFormat,
  isBookStatus,
  isPaperStock,
  type BookRecord,
  type ComicPanel,
  type KdpConnectorConfig,
  type KdpDraftRunRecord,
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
import { estimateDailyUnitsFromBsr, fetchAmazonAutocomplete, fetchLiveAsinMetrics } from "./kdp-research.js";
import { buildKdpBrowserRunbook } from "./kdp-browser.js";
import {
  evaluateKdpAdProposals,
  fetchAmazonSpCampaigns,
  parseAmazonAdsCsv,
  refreshAmazonLwaToken,
  type AmazonAdsRegion,
} from "./amazon-ads.js";
import { TRANSLATION_TARGETS, computeSeriesFunnel } from "./growth-books.js";
import { buildAPlusContentKit, compileBookEpub, type EpubBookContent } from "./epub-compiler.js";
import { compileKdpPrintPdf, sniffImageMeta } from "./pdf-compiler.js";
import { applySvgTranslations, extractSvgTextSlots } from "./svg-localize.js";
import { buildBookLaunchPlaybook } from "./launch-playbooks.js";
import { bookCardKinds } from "./canvas-cards.js";
import { spawnBookPipelineIssues, spawnLaunchPlaybookIssues } from "./projects.js";
import { PLUGIN_ID, PLUGIN_VERSION } from "./namespace.js";
import { BOOKS_TOOLS } from "./tools.js";
import { SKILLS } from "./skills.js";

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

async function resolveSecret(ctx: PluginContext, ref: string): Promise<string> {
  const trimmed = ref.trim();
  if (!trimmed) return "";
  try {
    return (await ctx.secrets.resolve(trimmed)) ?? "";
  } catch {
    return "";
  }
}

async function buildOverview(ctx: PluginContext, companyId: string) {
  const [imprints, series, books, research, royalties, connector, rankSnapshots, draftRuns, adCampaigns, adProposals, dailyDraftsUsed] = await Promise.all([
    listImprints(ctx, companyId),
    listSeries(ctx, companyId),
    listBooks(ctx, companyId),
    listResearch(ctx, companyId),
    listRoyalties(ctx, companyId),
    getConnectorConfig(ctx, companyId),
    listRankSnapshots(ctx, companyId),
    listDraftRuns(ctx, companyId),
    listAdCampaigns(ctx, companyId),
    listAdProposals(ctx, companyId),
    countRecentDraftRuns(ctx, companyId),
  ]);
  const pnl = summarizePnl(royalties);
  const byStatus: Record<string, number> = {};
  for (const s of BOOK_STATUSES) byStatus[s] = 0;
  for (const b of books) byStatus[b.status] = (byStatus[b.status] ?? 0) + 1;
  const seriesFunnels = series.map((s) => computeSeriesFunnel(s, books, royalties));
  return {
    imprints,
    series,
    books,
    research,
    royalties,
    connector,
    rankSnapshots,
    draftRuns,
    adCampaigns,
    adProposals,
    dailyDraftsUsed,
    seriesFunnels,
    pnl,
    byStatus,
  };
}

async function buildBookDetail(ctx: PluginContext, companyId: string, bookId: string) {
  const book = await getBook(ctx, companyId, bookId);
  if (!book) throw new Error("Book not found.");
  const [bible, chapters, pages, royalties, seriesBooks, rankSnapshots, draftRuns, launchKit, media] = await Promise.all([
    listBibleEntries(ctx, companyId, { bookId: book.id, seriesId: book.seriesId }),
    listChapters(ctx, companyId, book.id),
    listPages(ctx, companyId, book.id),
    listRoyalties(ctx, companyId, book.id),
    book.seriesId ? listBooks(ctx, companyId, { seriesId: book.seriesId }) : Promise.resolve([]),
    listRankSnapshots(ctx, companyId, book.id),
    listDraftRuns(ctx, companyId, book.id),
    getLaunchKit(ctx, companyId, book.id),
    listBookMediaMeta(ctx, companyId, book.id),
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
    renderedPages: Math.max(
      pages.filter((p) => Boolean(p.studioAssetId)).length,
      media.filter((m) => m.role === "page").length,
    ),
  });
  const pnl = summarizePnl(royalties);
  return { book, bible, chapters, pages, royalties, seriesBooks, rankSnapshots, draftRuns, launchKit, media, coverSpec, royaltyEst, preflight, pnl };
}

const MAX_MEDIA_BYTES = 10 * 1024 * 1024;

async function runAttachMedia(ctx: PluginContext, companyId: string, p: Record<string, unknown>) {
  const bookId = reqStr(p, "bookId");
  const book = await getBook(ctx, companyId, bookId);
  if (!book) throw new Error("Book not found.");
  const role = (optStr(p, "role") as "cover" | "wrap_cover" | "page") ?? "page";
  const pageNumber = role === "page" ? (optNum(p, "pageNumber") ?? 1) : null;

  let buf: Buffer;
  const rawB64 = optStr(p, "base64")?.replace(/^data:image\/[a-z+.-]+;base64,/i, "").trim();
  const imageUrl = optStr(p, "imageUrl")?.trim();
  if (rawB64) {
    if (Math.floor((rawB64.length * 3) / 4) > MAX_MEDIA_BYTES) throw new Error("Image exceeds 10 MB limit.");
    buf = Buffer.from(rawB64, "base64");
  } else if (imageUrl && /^https:\/\//i.test(imageUrl)) {
    const res = await fetch(imageUrl, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Could not fetch imageUrl (HTTP ${res.status}).`);
    const ab = await res.arrayBuffer();
    if (ab.byteLength > MAX_MEDIA_BYTES) throw new Error("Remote image exceeds 10 MB limit.");
    buf = Buffer.from(ab);
  } else {
    throw new Error("Provide either base64 image data or an https:// imageUrl.");
  }

  const meta = sniffImageMeta(buf);
  const saved = await upsertBookMedia(ctx, companyId, {
    bookId,
    role,
    pageNumber,
    mime: meta.mime,
    width: meta.width,
    height: meta.height,
    bytesLen: buf.length,
    base64Data: buf.toString("base64"),
    sourceStudioAssetId: optStr(p, "sourceStudioAssetId") ?? null,
  });
  if (role === "cover" && !book.coverAssetId) {
    await updateBook(ctx, companyId, bookId, { coverAssetId: saved.sourceStudioAssetId ?? `media:${saved.id}` });
  }
  return { media: saved };
}

async function runCompileEpub(ctx: PluginContext, companyId: string, p: Record<string, unknown>) {
  const detail = await buildBookDetail(ctx, companyId, reqStr(p, "bookId"));
  const media = await listBookMediaFull(ctx, companyId, detail.book.id);
  let childContents: EpubBookContent[] | undefined;
  if (detail.book.format === "bundle" && detail.book.bundleBookIds.length > 0) {
    const loaded: EpubBookContent[] = [];
    for (const cid of detail.book.bundleBookIds) {
      const cb = await getBook(ctx, companyId, cid);
      if (!cb) continue;
      const [cChapters, cPages, cMedia] = await Promise.all([
        listChapters(ctx, companyId, cb.id),
        listPages(ctx, companyId, cb.id),
        listBookMediaFull(ctx, companyId, cb.id),
      ]);
      loaded.push({ book: cb, chapters: cChapters, pages: cPages, media: cMedia });
    }
    childContents = loaded;
  }
  return compileBookEpub({
    book: detail.book,
    chapters: detail.chapters,
    pages: detail.pages,
    media,
    seriesBooks: detail.seriesBooks,
    childContents,
    readerMagnetUrl: optStr(p, "readerMagnetUrl"),
  });
}

async function runCompilePrintPdf(ctx: PluginContext, companyId: string, p: Record<string, unknown>) {
  const detail = await buildBookDetail(ctx, companyId, reqStr(p, "bookId"));
  const media = await listBookMediaFull(ctx, companyId, detail.book.id);
  return compileKdpPrintPdf({
    book: detail.book,
    chapters: detail.chapters,
    pages: detail.pages,
    media,
    seriesBooks: detail.seriesBooks,
  });
}

async function runLaunchPlaybook(ctx: PluginContext, companyId: string, p: Record<string, unknown>) {
  const detail = await buildBookDetail(ctx, companyId, reqStr(p, "bookId"));
  const characterNames = detail.bible.filter((b) => b.entryType === "character").map((b) => b.name);
  const playbook = buildBookLaunchPlaybook({
    book: detail.book,
    chapters: detail.chapters,
    pages: detail.pages,
    seriesBooks: detail.seriesBooks,
    characterNames,
  });
  let spawned: { projectId: string | null; issueIds: string[] } | null = null;
  if (p.spawnLaunchIssues === true) {
    spawned = await spawnLaunchPlaybookIssues(ctx, companyId, detail.book, {
      socialPosts: playbook.socialPosts.length,
      emails: playbook.emailSequence.length,
      aplusModules: playbook.aplusModules.length,
    });
  }
  const saved = await saveLaunchKit(ctx, companyId, playbook, spawned?.issueIds ?? []);
  return { launchKit: saved, spawned };
}

function runLocalizeSvg(p: Record<string, unknown>) {
  const svgMarkup = reqStr(p, "svgMarkup");
  const slots = extractSvgTextSlots(svgMarkup);
  if (p.translations && typeof p.translations === "object" && !Array.isArray(p.translations)) {
    const map: Record<string, string> = {};
    for (const [k, v] of Object.entries(p.translations as Record<string, unknown>)) {
      if (typeof v === "string") map[k] = v;
    }
    const applied = applySvgTranslations(svgMarkup, map);
    return { mode: "applied", slots, ...applied };
  }
  return { mode: "extracted", slots, totalSlots: slots.length };
}

async function runTrackRank(ctx: PluginContext, companyId: string, p: Record<string, unknown>) {
  const asin = reqStr(p, "asin").toUpperCase();
  const bookId = optStr(p, "bookId") || null;
  const marketplace = (optStr(p, "marketplace") as KdpMarketplace) ?? "US";
  const conn = await getConnectorConfig(ctx, companyId);

  if (conn.researchProvider !== "manual" && conn.researchApiKeyRef && optNum(p, "bsr") === undefined) {
    const apiKey = await resolveSecret(ctx, conn.researchApiKeyRef);
    if (apiKey) {
      const live = await fetchLiveAsinMetrics({ provider: conn.researchProvider, apiKey, asin, marketplace });
      if (live) {
        return insertRankSnapshot(ctx, companyId, {
          bookId,
          asin: live.asin,
          marketplace: live.marketplace,
          bsr: live.bsr,
          categoryRank: live.categoryRank,
          categoryName: live.categoryName,
          rating: live.rating,
          reviewCount: live.reviewCount,
          priceCents: live.priceCents,
          estDailyUnits: live.estDailyUnits,
          source: live.source,
        });
      }
    }
  }

  const bsr = optNum(p, "bsr") ?? null;
  return insertRankSnapshot(ctx, companyId, {
    bookId,
    asin,
    marketplace,
    bsr,
    categoryRank: optNum(p, "categoryRank") ?? null,
    categoryName: optStr(p, "categoryName") ?? "",
    rating: optNum(p, "rating") ?? null,
    reviewCount: optNum(p, "reviewCount") ?? 0,
    priceCents: optNum(p, "priceCents") ?? null,
    estDailyUnits: estimateDailyUnitsFromBsr(bsr, "print"),
    source: "manual",
  });
}

async function runStageKdpDraft(ctx: PluginContext, companyId: string, p: Record<string, unknown>) {
  const detail = await buildBookDetail(ctx, companyId, reqStr(p, "bookId"));
  const edition = (optStr(p, "edition") as "ebook" | "paperback" | "hardcover") ?? "paperback";
  const [conn, dailyCapUsed] = await Promise.all([getConnectorConfig(ctx, companyId), countRecentDraftRuns(ctx, companyId)]);
  const runbook = buildKdpBrowserRunbook({
    book: detail.book,
    edition,
    preflight: detail.preflight,
    dailyCapUsed,
    dailyCapLimit: conn.dailyPublishCap,
  });
  const run = await createDraftRun(ctx, companyId, {
    bookId: detail.book.id,
    edition,
    preflightReady: detail.preflight.ready,
    kdpUrl: runbook.startUrl,
    runbook: runbook as unknown as Record<string, unknown>,
    notes: optStr(p, "notes") ?? "",
  });
  if (detail.book.status === "preflight" || detail.book.status === "layout") {
    await updateBook(ctx, companyId, detail.book.id, { status: "kdp_draft" });
  }
  return { run, runbook };
}

async function runSyncAmazonAds(ctx: PluginContext, companyId: string, p: Record<string, unknown>) {
  const csvText = optStr(p, "csvText")?.trim();
  if (csvText) {
    const parsed = parseAmazonAdsCsv(csvText);
    if (!parsed.length) throw new Error("No Amazon Ads campaign rows found in CSV/TSV.");
    const res = await upsertAdCampaigns(ctx, companyId, parsed, { source: "csv_import" });
    return { mode: "csv_import", ...res };
  }
  const conn = await getConnectorConfig(ctx, companyId);
  if (!conn.amazonAdsProfileId || !conn.amazonAdsClientId || !conn.amazonAdsRefreshTokenRef) {
    throw new Error("Amazon Ads API credentials not configured yet (set Profile ID, LWA Client ID & Refresh Token secret ref in KDP settings, or import an Amazon Ads CSV).");
  }
  const tokenBlob = await resolveSecret(ctx, conn.amazonAdsRefreshTokenRef);
  if (!tokenBlob) throw new Error("Could not resolve Amazon Ads secret reference.");
  // Secret may be JSON `{"clientSecret":"...","refreshToken":"..."}` or raw refresh token if clientSecret is omitted.
  let clientSecret = "";
  let refreshToken = tokenBlob;
  try {
    const parsed = JSON.parse(tokenBlob) as { clientSecret?: string; refreshToken?: string };
    if (parsed.refreshToken) {
      refreshToken = parsed.refreshToken;
      clientSecret = parsed.clientSecret ?? "";
    }
  } catch {
    // Plain string refresh token
  }
  const accessToken = await refreshAmazonLwaToken({
    clientId: conn.amazonAdsClientId,
    clientSecret,
    refreshToken,
  });
  const campaigns = await fetchAmazonSpCampaigns({
    region: conn.amazonAdsRegion as AmazonAdsRegion,
    profileId: conn.amazonAdsProfileId,
    clientId: conn.amazonAdsClientId,
    accessToken,
  });
  const res = await upsertAdCampaigns(ctx, companyId, campaigns, { profileId: conn.amazonAdsProfileId, source: "amazon_ads_api" });
  return { mode: "amazon_ads_api", ...res };
}

async function runProposeAdChanges(ctx: PluginContext, companyId: string) {
  const [books, campaigns, royalties] = await Promise.all([
    listBooks(ctx, companyId),
    listAdCampaigns(ctx, companyId),
    listRoyalties(ctx, companyId),
  ]);
  const generated = evaluateKdpAdProposals({ books, campaigns, royalties });
  const saved = generated.length ? await insertAdProposals(ctx, companyId, generated) : [];
  return { proposed: saved.length, proposals: saved };
}

let pluginCtx: PluginContext | null = null;

const plugin = definePlugin({
  async setup(ctx: PluginContext) {
    pluginCtx = ctx;
    const syncSkills = createSkillSyncer(ctx, SKILLS);

    // --- Planning Canvas cards (`card-book`, `card-series`, `card-niche`) ---
    registerCanvasCards({
      register: (key, handler) => ctx.actions.register(key, handler),
      kinds: bookCardKinds(ctx),
    });

    // --- Scheduled Job: Daily KDP BSR Rank Sync & Skill Reconciliation ---
    ctx.jobs.register("sync-kdp-ranks", async () => {
      try {
        const companies = await ctx.companies.list();
        for (const co of companies) {
          syncSkills.soon(co.id);
          const conn = await getConnectorConfig(ctx, co.id);
          if (!conn.autoRankSync || conn.researchProvider === "manual" || !conn.researchApiKeyRef) continue;
          const apiKey = await resolveSecret(ctx, conn.researchApiKeyRef);
          if (!apiKey) continue;
          const liveBooks = (await listBooks(ctx, co.id, { status: "live" })).filter((b) => Boolean(b.asin));
          for (const b of liveBooks.slice(0, 25)) {
            try {
              const snap = await fetchLiveAsinMetrics({
                provider: conn.researchProvider,
                apiKey,
                asin: b.asin!,
                marketplace: conn.defaultMarketplace,
              });
              if (snap) {
                await insertRankSnapshot(ctx, co.id, {
                  bookId: b.id,
                  asin: snap.asin,
                  marketplace: snap.marketplace,
                  bsr: snap.bsr,
                  categoryRank: snap.categoryRank,
                  categoryName: snap.categoryName,
                  rating: snap.rating,
                  reviewCount: snap.reviewCount,
                  priceCents: snap.priceCents,
                  estDailyUnits: snap.estDailyUnits,
                  source: snap.source,
                });
              }
            } catch (err) {
              ctx.logger.info("KDP rank sync skipped ASIN", { asin: b.asin, error: err instanceof Error ? err.message : String(err) });
            }
          }
        }
      } catch (err) {
        ctx.logger.info("KDP rank sync job finished with error", { error: err instanceof Error ? err.message : String(err) });
      }
    });

    // --- UI Data handlers ---
    ctx.data.register("overview", async (params) => {
      const p = objParams(params);
      const companyId = reqCompanyId(p);
      syncSkills.soon(companyId);
      return buildOverview(ctx, companyId);
    });

    ctx.data.register("book-detail", async (params) => {
      const p = objParams(params);
      return buildBookDetail(ctx, reqCompanyId(p), reqStr(p, "bookId"));
    });

    // --- Board / UI Actions ---
    const act = (key: string, fn: (companyId: string, p: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>) =>
      ctx.actions.register(key, async (params, context) => {
        const p = objParams(params);
        const companyId = reqCompanyId(p, context?.companyId ?? undefined);
        syncSkills.soon(companyId);
        return fn(companyId, p, context);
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
        researchProvider: optStr(p, "researchProvider") as KdpConnectorConfig["researchProvider"] | undefined,
        researchApiKeyRef: optStr(p, "researchApiKeyRef"),
        amazonAdsProfileId: optStr(p, "amazonAdsProfileId"),
        amazonAdsClientId: optStr(p, "amazonAdsClientId"),
        amazonAdsRefreshTokenRef: optStr(p, "amazonAdsRefreshTokenRef"),
        amazonAdsRegion: optStr(p, "amazonAdsRegion") as "NA" | "EU" | "FE" | undefined,
        browserAssistEnabled: optBool(p, "browserAssistEnabled"),
        autoRankSync: optBool(p, "autoRankSync"),
        dailyPublishCap: optNum(p, "dailyPublishCap"),
      });
    });

    // --- Phase 2 UI Actions ---
    act("mine-keywords", async (_companyId, p) => {
      return fetchAmazonAutocomplete({
        seed: reqStr(p, "seed"),
        marketplace: (optStr(p, "marketplace") as KdpMarketplace) ?? "US",
        alias: optStr(p, "alias") === "digital-text" ? "digital-text" : "stripbooks",
        titleAndSubtitle: optStr(p, "titleAndSubtitle") ?? "",
      });
    });

    act("track-rank", (companyId, p) => runTrackRank(ctx, companyId, p));
    act("stage-kdp-draft", (companyId, p) => runStageKdpDraft(ctx, companyId, p));
    act("update-draft-run", async (companyId, p) => {
      const status = (optStr(p, "status") as KdpDraftRunRecord["status"]) ?? "staged_draft";
      const updated = await updateDraftRunStatus(ctx, companyId, reqStr(p, "runId"), {
        status,
        kdpUrl: optStr(p, "kdpUrl"),
        evidencePaths: optStrArr(p, "evidencePaths"),
        notes: optStr(p, "notes"),
      });
      if (!updated) throw new Error("Draft run not found.");
      return updated;
    });
    act("sync-amazon-ads", (companyId, p) => runSyncAmazonAds(ctx, companyId, p));
    act("propose-ad-changes", (companyId) => runProposeAdChanges(ctx, companyId));
    act("decide-ad-proposal", async (companyId, p, context) => {
      const decision = optStr(p, "decision") === "approved" ? "approved" : "rejected";
      const decidedBy = context?.actor?.onBehalfOfUserId ?? "board";
      const updated = await decideAdProposal(ctx, companyId, reqStr(p, "proposalId"), decision, decidedBy);
      if (!updated) throw new Error("Proposal not found.");
      return updated;
    });
    act("create-translation", async (companyId, p) => {
      const lang = reqStr(p, "targetLanguage").toLowerCase();
      const target = TRANSLATION_TARGETS[lang];
      if (!target) throw new Error(`Unsupported targetLanguage "${lang}". Use de, es, fr, it, or ja.`);
      const out = await cloneBookForTranslation(ctx, companyId, reqStr(p, "bookId"), lang, target.currency);
      const pipeline = p.spawnPipeline === true ? await spawnBookPipelineIssues(ctx, companyId, out.book) : null;
      return { ...out, marketplace: target.marketplace, pipeline };
    });

    // --- Phase 3 UI Actions ---
    act("compile-epub", (companyId, p) => runCompileEpub(ctx, companyId, p));
    act("build-aplus", async (companyId, p) => {
      const detail = await buildBookDetail(ctx, companyId, reqStr(p, "bookId"));
      return {
        modules: buildAPlusContentKit({
          book: detail.book,
          seriesBooks: detail.seriesBooks,
          characterNames: detail.bible.filter((b) => b.entryType === "character").map((b) => b.name),
        }),
      };
    });
    act("localize-svg", async (_companyId, p) => runLocalizeSvg(p));
    act("build-launch-kit", (companyId, p) => runLaunchPlaybook(ctx, companyId, p));
    act("attach-media", (companyId, p) => runAttachMedia(ctx, companyId, p));
    act("compile-print-pdf", (companyId, p) => runCompilePrintPdf(ctx, companyId, p));
    act("books.sync-skills", (companyId) => syncManagedSkills(ctx, companyId, SKILLS, { force: true }));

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
            syncSkills.soon(runCtx.companyId);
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

    // --- Phase 2 Agent Tools ---
    tool("books-mine-keywords", (_companyId, p) =>
      fetchAmazonAutocomplete({
        seed: reqStr(p, "seed"),
        marketplace: (optStr(p, "marketplace") as KdpMarketplace) ?? "US",
        alias: optStr(p, "alias") === "digital-text" ? "digital-text" : "stripbooks",
        titleAndSubtitle: optStr(p, "titleAndSubtitle") ?? "",
      }),
    );
    tool("books-track-rank", (companyId, p) => runTrackRank(ctx, companyId, p));
    tool("books-stage-kdp-draft", (companyId, p) => runStageKdpDraft(ctx, companyId, p));
    tool("books-sync-amazon-ads", (companyId, p) => runSyncAmazonAds(ctx, companyId, p));
    tool("books-propose-ad-changes", (companyId) => runProposeAdChanges(ctx, companyId));
    tool("books-series-funnel", async (companyId, p) => {
      const series = await getSeries(ctx, companyId, reqStr(p, "seriesId"));
      if (!series) throw new Error("Series not found.");
      const [books, royalties] = await Promise.all([listBooks(ctx, companyId), listRoyalties(ctx, companyId)]);
      return computeSeriesFunnel(series, books, royalties);
    });
    tool("books-create-translation", async (companyId, p) => {
      const lang = reqStr(p, "targetLanguage").toLowerCase();
      const target = TRANSLATION_TARGETS[lang];
      if (!target) throw new Error(`Unsupported targetLanguage "${lang}". Use de, es, fr, it, or ja.`);
      const out = await cloneBookForTranslation(ctx, companyId, reqStr(p, "bookId"), lang, target.currency);
      const pipeline = p.spawnPipeline === true ? await spawnBookPipelineIssues(ctx, companyId, out.book) : null;
      return { ...out, marketplace: target.marketplace, pipeline };
    });

    // --- Phase 3 Agent Tools ---
    tool("books-compile-epub", (companyId, p) => runCompileEpub(ctx, companyId, p));
    tool("books-build-aplus", async (companyId, p) => {
      const detail = await buildBookDetail(ctx, companyId, reqStr(p, "bookId"));
      return {
        modules: buildAPlusContentKit({
          book: detail.book,
          seriesBooks: detail.seriesBooks,
          characterNames: detail.bible.filter((b) => b.entryType === "character").map((b) => b.name),
        }),
      };
    });
    tool("books-localize-svg", async (_companyId, p) => runLocalizeSvg(p));
    tool("books-launch-playbook", (companyId, p) => runLaunchPlaybook(ctx, companyId, p));
    tool("books-attach-media", (companyId, p) => runAttachMedia(ctx, companyId, p));
    tool("books-compile-print-pdf", (companyId, p) => runCompilePrintPdf(ctx, companyId, p));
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
            activeAdCampaigns: ov.adCampaigns.filter((c) => c.state === "enabled").length,
            pendingAdProposals: ov.adProposals.filter((pr) => pr.status === "in_review").length,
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

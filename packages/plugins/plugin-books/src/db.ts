import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  countWords,
  type AiDisclosure,
  type BibleEntryRecord,
  type BookFormat,
  type BookPageRecord,
  type BookRecord,
  type BookStatus,
  type ChapterRecord,
  type ComicPanel,
  type ImprintRecord,
  type KdpConnectorConfig,
  type KdpDraftRunRecord,
  type KdpMarketplace,
  type KdpPaperStock,
  type RankSnapshotRecord,
  type ResearchRecord,
  type RoyaltyRowRecord,
  type SeriesRecord,
} from "./domain.js";
import type { ParsedKdpRow } from "./kdp-math.js";
import type { AmazonAdCampaignRecord, AmazonAdProposalRecord, GeneratedAdProposal, ParsedAdRow } from "./amazon-ads.js";
import type { BookLaunchPlaybook, LaunchEmailStep, LaunchSocialPost } from "./launch-playbooks.js";
import type { APlusModuleSpec } from "./epub-compiler.js";
import type { BookMediaAsset } from "./pdf-compiler.js";

export function tbl(ctx: PluginContext, name: string): string {
  if (!/^plugin_[a-z0-9_]+$/.test(ctx.db.namespace)) throw new Error("Unsafe namespace");
  if (!/^[a-z_]+$/.test(name)) throw new Error("Unsafe table");
  return `${ctx.db.namespace}.${name}`;
}

function asJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

const asStrArr = (v: unknown): string[] => {
  const arr = asJson<unknown[]>(v, []);
  return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
};

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : new Date().toISOString());
const num = (v: unknown, fb = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v !== "" && Number.isFinite(Number(v)) ? Number(v) : fb);
const numOrNull = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

type Row = Record<string, unknown>;

function mapImprint(r: Row): ImprintRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    name: String(r.name),
    penName: String(r.pen_name ?? ""),
    tagline: String(r.tagline ?? ""),
    bio: String(r.bio ?? ""),
    brandKitId: r.brand_kit_id ? String(r.brand_kit_id) : null,
    defaultMarketplace: String(r.default_marketplace ?? "US") as KdpMarketplace,
    defaultCurrency: String(r.default_currency ?? "USD"),
    clientKind: r.client_kind ? String(r.client_kind) : null,
    clientRef: r.client_ref ? String(r.client_ref) : null,
    clientName: r.client_name ? String(r.client_name) : null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function mapSeries(r: Row): SeriesRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    imprintId: r.imprint_id ? String(r.imprint_id) : null,
    title: String(r.title),
    subtitle: String(r.subtitle ?? ""),
    format: String(r.format ?? "comic") as BookFormat,
    description: String(r.description ?? ""),
    styleGuide: String(r.style_guide ?? ""),
    referenceAssetIds: asStrArr(r.reference_asset_ids),
    targetBooks: num(r.target_books, 3),
    amazonSeriesUrl: r.amazon_series_url ? String(r.amazon_series_url) : null,
    canvasBoardId: r.canvas_board_id ? String(r.canvas_board_id) : null,
    projectId: r.project_id ? String(r.project_id) : null,
    clientKind: r.client_kind ? String(r.client_kind) : null,
    clientRef: r.client_ref ? String(r.client_ref) : null,
    clientName: r.client_name ? String(r.client_name) : null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function mapBook(r: Row): BookRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    imprintId: r.imprint_id ? String(r.imprint_id) : null,
    seriesId: r.series_id ? String(r.series_id) : null,
    seriesOrder: numOrNull(r.series_order),
    title: String(r.title),
    subtitle: String(r.subtitle ?? ""),
    authorName: String(r.author_name ?? ""),
    format: String(r.format ?? "comic") as BookFormat,
    status: String(r.status ?? "idea") as BookStatus,
    language: String(r.language ?? "en"),
    descriptionHtml: String(r.description_html ?? ""),
    categories: asStrArr(r.categories),
    keywords: asStrArr(r.keywords),
    trimSize: String(r.trim_size ?? "6.625x10.25"),
    paperStock: String(r.paper_stock ?? "premium_color") as KdpPaperStock,
    bleed: Boolean(r.bleed),
    targetPages: num(r.target_pages, 36),
    listPriceCents: num(r.list_price_cents, 999),
    ebookPriceCents: num(r.ebook_price_cents, 499),
    currency: String(r.currency ?? "USD"),
    aiDisclosure: asJson<AiDisclosure>(r.ai_disclosure, {}),
    coverAssetId: r.cover_asset_id ? String(r.cover_asset_id) : null,
    wrapCoverAssetId: r.wrap_cover_asset_id ? String(r.wrap_cover_asset_id) : null,
    aplusAssetIds: asStrArr(r.aplus_asset_ids),
    bundleBookIds: asStrArr(r.bundle_book_ids),
    asin: r.asin ? String(r.asin) : null,
    isbn: r.isbn ? String(r.isbn) : null,
    kdpUrl: r.kdp_url ? String(r.kdp_url) : null,
    bsr: numOrNull(r.bsr),
    rating: numOrNull(r.rating),
    reviewCount: num(r.review_count, 0),
    kdpSelectEnrolled: Boolean(r.kdp_select_enrolled),
    canvasBoardId: r.canvas_board_id ? String(r.canvas_board_id) : null,
    projectId: r.project_id ? String(r.project_id) : null,
    pipelineIssueIds: asStrArr(r.pipeline_issue_ids),
    clientKind: r.client_kind ? String(r.client_kind) : null,
    clientRef: r.client_ref ? String(r.client_ref) : null,
    clientName: r.client_name ? String(r.client_name) : null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function mapBible(r: Row): BibleEntryRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    bookId: r.book_id ? String(r.book_id) : null,
    seriesId: r.series_id ? String(r.series_id) : null,
    entryType: String(r.entry_type ?? "character") as BibleEntryRecord["entryType"],
    name: String(r.name),
    summary: String(r.summary ?? ""),
    visualPrompt: String(r.visual_prompt ?? ""),
    referenceAssetIds: asStrArr(r.reference_asset_ids),
    metadata: asJson<Record<string, unknown>>(r.metadata, {}),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function mapChapter(r: Row): ChapterRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    bookId: String(r.book_id),
    position: num(r.position, 1),
    title: String(r.title),
    outline: String(r.outline ?? ""),
    contentMd: String(r.content_md ?? ""),
    wordCount: num(r.word_count, 0),
    status: String(r.status ?? "outline") as ChapterRecord["status"],
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function mapPage(r: Row): BookPageRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    bookId: String(r.book_id),
    pageNumber: num(r.page_number, 1),
    layoutTemplate: String(r.layout_template ?? "dynamic-3"),
    gutterStyle: String(r.gutter_style ?? "clean") as BookPageRecord["gutterStyle"],
    artStyle: String(r.art_style ?? "watercolor-comic"),
    panels: asJson<ComicPanel[]>(r.panels, []),
    referenceAssetIds: asStrArr(r.reference_asset_ids),
    promptOverride: String(r.prompt_override ?? ""),
    studioAssetId: r.studio_asset_id ? String(r.studio_asset_id) : null,
    svgAssetId: r.svg_asset_id ? String(r.svg_asset_id) : null,
    status: String(r.status ?? "scripted") as BookPageRecord["status"],
    notes: String(r.notes ?? ""),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function mapResearch(r: Row): ResearchRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    niche: String(r.niche),
    format: String(r.format ?? "comic") as BookFormat,
    marketplace: String(r.marketplace ?? "US") as KdpMarketplace,
    demandScore: num(r.demand_score, 50),
    competitionScore: num(r.competition_score, 50),
    profitScore: num(r.profit_score, 50),
    avgBsr: numOrNull(r.avg_bsr),
    avgReviews: numOrNull(r.avg_reviews),
    avgPriceCents: numOrNull(r.avg_price_cents),
    recommendedCategories: asStrArr(r.recommended_categories),
    recommendedKeywords: asStrArr(r.recommended_keywords),
    competitors: asJson<ResearchRecord["competitors"]>(r.competitors, []),
    reviewGaps: String(r.review_gaps ?? ""),
    notes: String(r.notes ?? ""),
    status: String(r.status ?? "draft") as ResearchRecord["status"],
    promotedBookId: r.promoted_book_id ? String(r.promoted_book_id) : null,
    promotedSeriesId: r.promoted_series_id ? String(r.promoted_series_id) : null,
    canvasBoardId: r.canvas_board_id ? String(r.canvas_board_id) : null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function mapRoyalty(r: Row): RoyaltyRowRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    bookId: r.book_id ? String(r.book_id) : null,
    asin: String(r.asin ?? ""),
    title: String(r.title ?? ""),
    marketplace: String(r.marketplace ?? "US"),
    edition: String(r.edition ?? "ebook") as RoyaltyRowRecord["edition"],
    periodDate: String(r.period_date ?? ""),
    unitsSold: num(r.units_sold, 0),
    kenpRead: num(r.kenp_read, 0),
    royaltyCents: num(r.royalty_cents, 0),
    kenpPayoutCents: num(r.kenp_payout_cents, 0),
    adSpendCents: num(r.ad_spend_cents, 0),
    currency: String(r.currency ?? "USD"),
    source: String(r.source ?? "csv_import"),
    createdAt: iso(r.created_at),
  };
}

// --- Imprints ---

export async function listImprints(ctx: PluginContext, companyId: string): Promise<ImprintRecord[]> {
  const rows = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "imprints")} WHERE company_id = $1 ORDER BY created_at DESC`, [companyId]);
  return rows.map(mapImprint);
}

export async function createImprint(
  ctx: PluginContext,
  companyId: string,
  input: Partial<ImprintRecord> & { name: string },
): Promise<ImprintRecord> {
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "imprints")} (id, company_id, name, pen_name, tagline, bio, brand_kit_id, default_marketplace, default_currency, client_kind, client_ref, client_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      id,
      companyId,
      input.name.trim(),
      (input.penName ?? "").trim(),
      (input.tagline ?? "").trim(),
      (input.bio ?? "").trim(),
      input.brandKitId ?? null,
      input.defaultMarketplace ?? "US",
      input.defaultCurrency ?? "USD",
      input.clientKind ?? null,
      input.clientRef ?? null,
      input.clientName ?? null,
    ],
  );
  const [row] = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "imprints")} WHERE id = $1`, [id]);
  return mapImprint(row!);
}

// --- Series ---

export async function listSeries(ctx: PluginContext, companyId: string): Promise<SeriesRecord[]> {
  const rows = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "series")} WHERE company_id = $1 ORDER BY updated_at DESC`, [companyId]);
  return rows.map(mapSeries);
}

export async function getSeries(ctx: PluginContext, companyId: string, id: string): Promise<SeriesRecord | null> {
  const rows = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "series")} WHERE company_id = $1 AND id = $2`, [companyId, id]);
  return rows[0] ? mapSeries(rows[0]) : null;
}

export async function searchSeries(ctx: PluginContext, companyId: string, q: string, limit = 20): Promise<SeriesRecord[]> {
  const like = `%${q.trim().toLowerCase()}%`;
  const rows = await ctx.db.query<Row>(
    `SELECT * FROM ${tbl(ctx, "series")} WHERE company_id = $1 AND (LOWER(title) LIKE $2 OR LOWER(description) LIKE $2) ORDER BY updated_at DESC LIMIT $3`,
    [companyId, like, Math.min(50, Math.max(1, limit))],
  );
  return rows.map(mapSeries);
}

export async function createSeries(
  ctx: PluginContext,
  companyId: string,
  input: Partial<SeriesRecord> & { title: string },
): Promise<SeriesRecord> {
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "series")} (id, company_id, imprint_id, title, subtitle, format, description, style_guide, reference_asset_ids, target_books, amazon_series_url, canvas_board_id, project_id, client_kind, client_ref, client_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16)`,
    [
      id,
      companyId,
      input.imprintId ?? null,
      input.title.trim(),
      (input.subtitle ?? "").trim(),
      input.format ?? "comic",
      (input.description ?? "").trim(),
      (input.styleGuide ?? "").trim(),
      JSON.stringify(input.referenceAssetIds ?? []),
      Math.max(1, Math.min(50, input.targetBooks ?? 3)),
      input.amazonSeriesUrl ?? null,
      input.canvasBoardId ?? null,
      input.projectId ?? null,
      input.clientKind ?? null,
      input.clientRef ?? null,
      input.clientName ?? null,
    ],
  );
  return (await getSeries(ctx, companyId, id))!;
}

// --- Books ---

export async function listBooks(
  ctx: PluginContext,
  companyId: string,
  filters?: { status?: string; format?: string; seriesId?: string; imprintId?: string },
): Promise<BookRecord[]> {
  const where = ["company_id = $1"];
  const params: unknown[] = [companyId];
  if (filters?.status) {
    params.push(filters.status);
    where.push(`status = $${params.length}`);
  }
  if (filters?.format) {
    params.push(filters.format);
    where.push(`format = $${params.length}`);
  }
  if (filters?.seriesId) {
    params.push(filters.seriesId);
    where.push(`series_id = $${params.length}`);
  }
  if (filters?.imprintId) {
    params.push(filters.imprintId);
    where.push(`imprint_id = $${params.length}`);
  }
  const rows = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "books")} WHERE ${where.join(" AND ")} ORDER BY updated_at DESC`, params);
  return rows.map(mapBook);
}

export async function getBook(ctx: PluginContext, companyId: string, id: string): Promise<BookRecord | null> {
  const rows = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "books")} WHERE company_id = $1 AND id = $2`, [companyId, id]);
  return rows[0] ? mapBook(rows[0]) : null;
}

export async function searchBooks(ctx: PluginContext, companyId: string, q: string, limit = 20): Promise<BookRecord[]> {
  const like = `%${q.trim().toLowerCase()}%`;
  const rows = await ctx.db.query<Row>(
    `SELECT * FROM ${tbl(ctx, "books")} WHERE company_id = $1 AND (LOWER(title) LIKE $2 OR LOWER(subtitle) LIKE $2 OR LOWER(author_name) LIKE $2 OR LOWER(COALESCE(asin,'')) LIKE $2) ORDER BY updated_at DESC LIMIT $3`,
    [companyId, like, Math.min(50, Math.max(1, limit))],
  );
  return rows.map(mapBook);
}

export async function createBook(
  ctx: PluginContext,
  companyId: string,
  input: Partial<BookRecord> & { title: string },
): Promise<BookRecord> {
  const id = randomUUID();
  const fmt = input.format ?? "comic";
  const defaultTrim = fmt === "illustrated" ? "8.5x8.5" : fmt === "comic" ? "6.625x10.25" : fmt === "workbook" ? "8.5x11" : "6x9";
  const defaultPaper: KdpPaperStock = fmt === "comic" || fmt === "illustrated" ? "premium_color" : "white";
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "books")} (
       id, company_id, imprint_id, series_id, series_order, title, subtitle, author_name, format, status, language,
       description_html, categories, keywords, trim_size, paper_stock, bleed, target_pages, list_price_cents,
       ebook_price_cents, currency, ai_disclosure, cover_asset_id, wrap_cover_asset_id, aplus_asset_ids,
       bundle_book_ids, asin, isbn, kdp_url, kdp_select_enrolled, canvas_board_id, project_id, pipeline_issue_ids,
       client_kind, client_ref, client_name
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
       $12,$13::jsonb,$14::jsonb,$15,$16,$17,$18,$19,
       $20,$21,$22::jsonb,$23,$24,$25::jsonb,
       $26::jsonb,$27,$28,$29,$30,$31,$32,$33::jsonb,
       $34,$35,$36
     )`,
    [
      id,
      companyId,
      input.imprintId ?? null,
      input.seriesId ?? null,
      input.seriesOrder ?? null,
      input.title.trim(),
      (input.subtitle ?? "").trim(),
      (input.authorName ?? "").trim(),
      fmt,
      input.status ?? "idea",
      input.language ?? "en",
      input.descriptionHtml ?? "",
      JSON.stringify((input.categories ?? []).slice(0, 3)),
      JSON.stringify((input.keywords ?? []).slice(0, 7)),
      input.trimSize ?? defaultTrim,
      input.paperStock ?? defaultPaper,
      input.bleed ?? (fmt === "comic" || fmt === "illustrated"),
      Math.max(24, Math.min(828, input.targetPages ?? (fmt === "comic" || fmt === "illustrated" ? 36 : 160))),
      Math.max(99, input.listPriceCents ?? 1299),
      Math.max(99, input.ebookPriceCents ?? 499),
      input.currency ?? "USD",
      JSON.stringify(input.aiDisclosure ?? {}),
      input.coverAssetId ?? null,
      input.wrapCoverAssetId ?? null,
      JSON.stringify(input.aplusAssetIds ?? []),
      JSON.stringify(input.bundleBookIds ?? []),
      input.asin ?? null,
      input.isbn ?? null,
      input.kdpUrl ?? null,
      Boolean(input.kdpSelectEnrolled),
      input.canvasBoardId ?? null,
      input.projectId ?? null,
      JSON.stringify(input.pipelineIssueIds ?? []),
      input.clientKind ?? null,
      input.clientRef ?? null,
      input.clientName ?? null,
    ],
  );
  return (await getBook(ctx, companyId, id))!;
}

export async function updateBook(
  ctx: PluginContext,
  companyId: string,
  id: string,
  patch: Partial<BookRecord>,
): Promise<BookRecord | null> {
  const existing = await getBook(ctx, companyId, id);
  if (!existing) return null;
  const next: BookRecord = {
    ...existing,
    ...patch,
    categories: (patch.categories ?? existing.categories).slice(0, 3),
    keywords: (patch.keywords ?? existing.keywords).slice(0, 7),
    aiDisclosure: patch.aiDisclosure ? { ...existing.aiDisclosure, ...patch.aiDisclosure } : existing.aiDisclosure,
  };
  await ctx.db.execute(
    `UPDATE ${tbl(ctx, "books")}
     SET imprint_id=$3, series_id=$4, series_order=$5, title=$6, subtitle=$7, author_name=$8, format=$9, status=$10,
         language=$11, description_html=$12, categories=$13::jsonb, keywords=$14::jsonb, trim_size=$15, paper_stock=$16,
         bleed=$17, target_pages=$18, list_price_cents=$19, ebook_price_cents=$20, currency=$21, ai_disclosure=$22::jsonb,
         cover_asset_id=$23, wrap_cover_asset_id=$24, aplus_asset_ids=$25::jsonb, bundle_book_ids=$26::jsonb,
         asin=$27, isbn=$28, kdp_url=$29, bsr=$30, rating=$31, review_count=$32, kdp_select_enrolled=$33,
         canvas_board_id=$34, project_id=$35, pipeline_issue_ids=$36::jsonb, updated_at=now()
     WHERE company_id=$1 AND id=$2`,
    [
      companyId,
      id,
      next.imprintId,
      next.seriesId,
      next.seriesOrder,
      next.title.trim(),
      next.subtitle.trim(),
      next.authorName.trim(),
      next.format,
      next.status,
      next.language,
      next.descriptionHtml,
      JSON.stringify(next.categories),
      JSON.stringify(next.keywords),
      next.trimSize,
      next.paperStock,
      next.bleed,
      next.targetPages,
      next.listPriceCents,
      next.ebookPriceCents,
      next.currency,
      JSON.stringify(next.aiDisclosure),
      next.coverAssetId,
      next.wrapCoverAssetId,
      JSON.stringify(next.aplusAssetIds),
      JSON.stringify(next.bundleBookIds),
      next.asin,
      next.isbn,
      next.kdpUrl,
      next.bsr,
      next.rating,
      next.reviewCount,
      next.kdpSelectEnrolled,
      next.canvasBoardId,
      next.projectId,
      JSON.stringify(next.pipelineIssueIds),
    ],
  );
  return getBook(ctx, companyId, id);
}

// --- Bible Entries ---

export async function listBibleEntries(
  ctx: PluginContext,
  companyId: string,
  filter: { bookId?: string | null; seriesId?: string | null },
): Promise<BibleEntryRecord[]> {
  if (filter.bookId && filter.seriesId) {
    const rows = await ctx.db.query<Row>(
      `SELECT * FROM ${tbl(ctx, "book_bible_entries")} WHERE company_id=$1 AND (book_id=$2 OR series_id=$3) ORDER BY entry_type, name`,
      [companyId, filter.bookId, filter.seriesId],
    );
    return rows.map(mapBible);
  }
  if (filter.bookId) {
    const rows = await ctx.db.query<Row>(
      `SELECT * FROM ${tbl(ctx, "book_bible_entries")} WHERE company_id=$1 AND book_id=$2 ORDER BY entry_type, name`,
      [companyId, filter.bookId],
    );
    return rows.map(mapBible);
  }
  if (filter.seriesId) {
    const rows = await ctx.db.query<Row>(
      `SELECT * FROM ${tbl(ctx, "book_bible_entries")} WHERE company_id=$1 AND series_id=$2 ORDER BY entry_type, name`,
      [companyId, filter.seriesId],
    );
    return rows.map(mapBible);
  }
  return [];
}

export async function upsertBibleEntry(
  ctx: PluginContext,
  companyId: string,
  input: Partial<BibleEntryRecord> & { name: string },
): Promise<BibleEntryRecord> {
  const id = input.id ?? randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "book_bible_entries")} (id, company_id, book_id, series_id, entry_type, name, summary, visual_prompt, reference_asset_ids, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb)
     ON CONFLICT (id) DO UPDATE SET
       entry_type=EXCLUDED.entry_type, name=EXCLUDED.name, summary=EXCLUDED.summary,
       visual_prompt=EXCLUDED.visual_prompt, reference_asset_ids=EXCLUDED.reference_asset_ids,
       metadata=EXCLUDED.metadata, updated_at=now()`,
    [
      id,
      companyId,
      input.bookId ?? null,
      input.seriesId ?? null,
      input.entryType ?? "character",
      input.name.trim(),
      input.summary ?? "",
      input.visualPrompt ?? "",
      JSON.stringify(input.referenceAssetIds ?? []),
      JSON.stringify(input.metadata ?? {}),
    ],
  );
  const [row] = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "book_bible_entries")} WHERE id=$1`, [id]);
  return mapBible(row!);
}

// --- Chapters ---

export async function listChapters(ctx: PluginContext, companyId: string, bookId: string): Promise<ChapterRecord[]> {
  const rows = await ctx.db.query<Row>(
    `SELECT * FROM ${tbl(ctx, "book_chapters")} WHERE company_id=$1 AND book_id=$2 ORDER BY position ASC`,
    [companyId, bookId],
  );
  return rows.map(mapChapter);
}

export async function upsertChapter(
  ctx: PluginContext,
  companyId: string,
  input: Partial<ChapterRecord> & { bookId: string; position: number; title: string },
): Promise<ChapterRecord> {
  const id = input.id ?? randomUUID();
  const contentMd = input.contentMd ?? "";
  const wordCount = countWords(contentMd);
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "book_chapters")} (id, company_id, book_id, position, title, outline, content_md, word_count, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (id) DO UPDATE SET
       position=EXCLUDED.position, title=EXCLUDED.title, outline=EXCLUDED.outline,
       content_md=EXCLUDED.content_md, word_count=EXCLUDED.word_count, status=EXCLUDED.status, updated_at=now()`,
    [id, companyId, input.bookId, Math.max(1, Math.round(input.position)), input.title.trim(), input.outline ?? "", contentMd, wordCount, input.status ?? "outline"],
  );
  const [row] = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "book_chapters")} WHERE id=$1`, [id]);
  return mapChapter(row!);
}

// --- Comic / Illustrated Pages ---

export async function listPages(ctx: PluginContext, companyId: string, bookId: string): Promise<BookPageRecord[]> {
  const rows = await ctx.db.query<Row>(
    `SELECT * FROM ${tbl(ctx, "book_pages")} WHERE company_id=$1 AND book_id=$2 ORDER BY page_number ASC`,
    [companyId, bookId],
  );
  return rows.map(mapPage);
}

export async function upsertPage(
  ctx: PluginContext,
  companyId: string,
  input: Partial<BookPageRecord> & { bookId: string; pageNumber: number },
): Promise<BookPageRecord> {
  const id = input.id ?? randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "book_pages")} (
       id, company_id, book_id, page_number, layout_template, gutter_style, art_style,
       panels, reference_asset_ids, prompt_override, studio_asset_id, svg_asset_id, status, notes
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14)
     ON CONFLICT (id) DO UPDATE SET
       page_number=EXCLUDED.page_number, layout_template=EXCLUDED.layout_template, gutter_style=EXCLUDED.gutter_style,
       art_style=EXCLUDED.art_style, panels=EXCLUDED.panels, reference_asset_ids=EXCLUDED.reference_asset_ids,
       prompt_override=EXCLUDED.prompt_override, studio_asset_id=EXCLUDED.studio_asset_id,
       svg_asset_id=EXCLUDED.svg_asset_id, status=EXCLUDED.status, notes=EXCLUDED.notes, updated_at=now()`,
    [
      id,
      companyId,
      input.bookId,
      Math.max(1, Math.round(input.pageNumber)),
      input.layoutTemplate ?? "dynamic-3",
      input.gutterStyle ?? "clean",
      input.artStyle ?? "watercolor-comic",
      JSON.stringify(input.panels ?? []),
      JSON.stringify(input.referenceAssetIds ?? []),
      input.promptOverride ?? "",
      input.studioAssetId ?? null,
      input.svgAssetId ?? null,
      input.status ?? "scripted",
      input.notes ?? "",
    ],
  );
  const [row] = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "book_pages")} WHERE id=$1`, [id]);
  return mapPage(row!);
}

// --- Research ---

export async function listResearch(ctx: PluginContext, companyId: string): Promise<ResearchRecord[]> {
  const rows = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "book_research")} WHERE company_id=$1 ORDER BY updated_at DESC`, [companyId]);
  return rows.map(mapResearch);
}

export async function getResearch(ctx: PluginContext, companyId: string, id: string): Promise<ResearchRecord | null> {
  const rows = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "book_research")} WHERE company_id=$1 AND id=$2`, [companyId, id]);
  return rows[0] ? mapResearch(rows[0]) : null;
}

export async function searchResearch(ctx: PluginContext, companyId: string, q: string, limit = 20): Promise<ResearchRecord[]> {
  const like = `%${q.trim().toLowerCase()}%`;
  const rows = await ctx.db.query<Row>(
    `SELECT * FROM ${tbl(ctx, "book_research")} WHERE company_id=$1 AND (LOWER(niche) LIKE $2 OR LOWER(review_gaps) LIKE $2) ORDER BY updated_at DESC LIMIT $3`,
    [companyId, like, Math.min(50, Math.max(1, limit))],
  );
  return rows.map(mapResearch);
}

export async function upsertResearch(
  ctx: PluginContext,
  companyId: string,
  input: Partial<ResearchRecord> & { niche: string },
): Promise<ResearchRecord> {
  const id = input.id ?? randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "book_research")} (
       id, company_id, niche, format, marketplace, demand_score, competition_score, profit_score,
       avg_bsr, avg_reviews, avg_price_cents, recommended_categories, recommended_keywords,
       competitors, review_gaps, notes, status, promoted_book_id, promoted_series_id, canvas_board_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16,$17,$18,$19,$20)
     ON CONFLICT (id) DO UPDATE SET
       niche=EXCLUDED.niche, format=EXCLUDED.format, marketplace=EXCLUDED.marketplace,
       demand_score=EXCLUDED.demand_score, competition_score=EXCLUDED.competition_score, profit_score=EXCLUDED.profit_score,
       avg_bsr=EXCLUDED.avg_bsr, avg_reviews=EXCLUDED.avg_reviews, avg_price_cents=EXCLUDED.avg_price_cents,
       recommended_categories=EXCLUDED.recommended_categories, recommended_keywords=EXCLUDED.recommended_keywords,
       competitors=EXCLUDED.competitors, review_gaps=EXCLUDED.review_gaps, notes=EXCLUDED.notes,
       status=EXCLUDED.status, promoted_book_id=EXCLUDED.promoted_book_id, promoted_series_id=EXCLUDED.promoted_series_id,
       canvas_board_id=EXCLUDED.canvas_board_id, updated_at=now()`,
    [
      id,
      companyId,
      input.niche.trim(),
      input.format ?? "comic",
      input.marketplace ?? "US",
      Math.max(0, Math.min(100, Math.round(input.demandScore ?? 50))),
      Math.max(0, Math.min(100, Math.round(input.competitionScore ?? 50))),
      Math.max(0, Math.min(100, Math.round(input.profitScore ?? 50))),
      input.avgBsr ?? null,
      input.avgReviews ?? null,
      input.avgPriceCents ?? null,
      JSON.stringify((input.recommendedCategories ?? []).slice(0, 3)),
      JSON.stringify((input.recommendedKeywords ?? []).slice(0, 7)),
      JSON.stringify(input.competitors ?? []),
      input.reviewGaps ?? "",
      input.notes ?? "",
      input.status ?? "draft",
      input.promotedBookId ?? null,
      input.promotedSeriesId ?? null,
      input.canvasBoardId ?? null,
    ],
  );
  return (await getResearch(ctx, companyId, id))!;
}

// --- KDP Royalties & Connector Config ---

export async function listRoyalties(ctx: PluginContext, companyId: string, bookId?: string): Promise<RoyaltyRowRecord[]> {
  if (bookId) {
    const rows = await ctx.db.query<Row>(
      `SELECT * FROM ${tbl(ctx, "kdp_royalties")} WHERE company_id=$1 AND book_id=$2 ORDER BY period_date DESC LIMIT 500`,
      [companyId, bookId],
    );
    return rows.map(mapRoyalty);
  }
  const rows = await ctx.db.query<Row>(
    `SELECT * FROM ${tbl(ctx, "kdp_royalties")} WHERE company_id=$1 ORDER BY period_date DESC LIMIT 500`,
    [companyId],
  );
  return rows.map(mapRoyalty);
}

export async function importRoyaltyRows(
  ctx: PluginContext,
  companyId: string,
  rows: readonly ParsedKdpRow[],
  source = "csv_import",
): Promise<{ inserted: number; matchedBooks: number }> {
  const catalog = await listBooks(ctx, companyId);
  const byAsin = new Map<string, string>();
  const byTitle = new Map<string, string>();
  for (const b of catalog) {
    if (b.asin) byAsin.set(b.asin.trim().toUpperCase(), b.id);
    byTitle.set(b.title.trim().toLowerCase(), b.id);
  }
  let matchedBooks = 0;
  for (const r of rows) {
    const bookId = (r.asin && byAsin.get(r.asin.trim().toUpperCase())) || byTitle.get(r.title.trim().toLowerCase()) || null;
    if (bookId) matchedBooks += 1;
    await ctx.db.execute(
      `INSERT INTO ${tbl(ctx, "kdp_royalties")} (id, company_id, book_id, asin, title, marketplace, edition, period_date, units_sold, kenp_read, royalty_cents, kenp_payout_cents, ad_spend_cents, currency, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        randomUUID(),
        companyId,
        bookId,
        r.asin,
        r.title,
        r.marketplace,
        r.edition,
        r.periodDate,
        r.unitsSold,
        r.kenpRead,
        r.royaltyCents,
        r.kenpPayoutCents,
        r.adSpendCents,
        r.currency,
        source,
      ],
    );
  }
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "kdp_connector_config")} (company_id, last_royalty_sync_at, updated_at)
     VALUES ($1, now(), now())
     ON CONFLICT (company_id) DO UPDATE SET last_royalty_sync_at=now(), updated_at=now()`,
    [companyId],
  );
  return { inserted: rows.length, matchedBooks };
}

export async function getConnectorConfig(ctx: PluginContext, companyId: string): Promise<KdpConnectorConfig> {
  const [r] = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "kdp_connector_config")} WHERE company_id=$1`, [companyId]);
  if (!r) {
    return {
      companyId,
      kdpAccountLabel: "",
      defaultMarketplace: "US",
      researchProvider: "manual",
      researchApiKeyRef: "",
      amazonAdsProfileId: "",
      amazonAdsClientId: "",
      amazonAdsRefreshTokenRef: "",
      amazonAdsRegion: "NA",
      browserAssistEnabled: false,
      autoRankSync: false,
      dailyPublishCap: 3,
      lastRoyaltySyncAt: null,
      lastRankSyncAt: null,
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    companyId: String(r.company_id),
    kdpAccountLabel: String(r.kdp_account_label ?? ""),
    defaultMarketplace: String(r.default_marketplace ?? "US") as KdpMarketplace,
    researchProvider: String(r.research_provider ?? "manual") as KdpConnectorConfig["researchProvider"],
    researchApiKeyRef: String(r.research_api_key_ref ?? ""),
    amazonAdsProfileId: String(r.amazon_ads_profile_id ?? ""),
    amazonAdsClientId: String(r.amazon_ads_client_id ?? ""),
    amazonAdsRefreshTokenRef: String(r.amazon_ads_refresh_token_ref ?? ""),
    amazonAdsRegion: (String(r.amazon_ads_region ?? "NA") as "NA" | "EU" | "FE"),
    browserAssistEnabled: Boolean(r.browser_assist_enabled),
    autoRankSync: Boolean(r.auto_rank_sync),
    dailyPublishCap: num(r.daily_publish_cap, 3),
    lastRoyaltySyncAt: r.last_royalty_sync_at ? iso(r.last_royalty_sync_at) : null,
    lastRankSyncAt: r.last_rank_sync_at ? iso(r.last_rank_sync_at) : null,
    updatedAt: iso(r.updated_at),
  };
}

export async function saveConnectorConfig(
  ctx: PluginContext,
  companyId: string,
  patch: Partial<KdpConnectorConfig>,
): Promise<KdpConnectorConfig> {
  const cur = await getConnectorConfig(ctx, companyId);
  const next = { ...cur, ...patch };
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "kdp_connector_config")} (
       company_id, kdp_account_label, default_marketplace, research_provider, research_api_key_ref,
       amazon_ads_profile_id, amazon_ads_client_id, amazon_ads_refresh_token_ref, amazon_ads_region,
       browser_assist_enabled, auto_rank_sync, daily_publish_cap, updated_at
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now())
     ON CONFLICT (company_id) DO UPDATE SET
       kdp_account_label=EXCLUDED.kdp_account_label, default_marketplace=EXCLUDED.default_marketplace,
       research_provider=EXCLUDED.research_provider, research_api_key_ref=EXCLUDED.research_api_key_ref,
       amazon_ads_profile_id=EXCLUDED.amazon_ads_profile_id, amazon_ads_client_id=EXCLUDED.amazon_ads_client_id,
       amazon_ads_refresh_token_ref=EXCLUDED.amazon_ads_refresh_token_ref, amazon_ads_region=EXCLUDED.amazon_ads_region,
       browser_assist_enabled=EXCLUDED.browser_assist_enabled, auto_rank_sync=EXCLUDED.auto_rank_sync,
       daily_publish_cap=EXCLUDED.daily_publish_cap, updated_at=now()`,
    [
      companyId,
      next.kdpAccountLabel.trim(),
      next.defaultMarketplace,
      next.researchProvider,
      next.researchApiKeyRef.trim(),
      next.amazonAdsProfileId.trim(),
      next.amazonAdsClientId.trim(),
      next.amazonAdsRefreshTokenRef.trim(),
      next.amazonAdsRegion,
      next.browserAssistEnabled,
      next.autoRankSync,
      Math.max(1, Math.min(3, Math.round(next.dailyPublishCap))),
    ],
  );
  return getConnectorConfig(ctx, companyId);
}

// --- Phase 2: Rank Snapshots, KDP Draft Runs, Amazon Ads Campaigns & Proposals ---

function mapRank(r: Row): RankSnapshotRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    bookId: r.book_id ? String(r.book_id) : null,
    asin: String(r.asin ?? ""),
    marketplace: String(r.marketplace ?? "US"),
    bsr: numOrNull(r.bsr),
    categoryRank: numOrNull(r.category_rank),
    categoryName: String(r.category_name ?? ""),
    rating: numOrNull(r.rating),
    reviewCount: num(r.review_count, 0),
    priceCents: numOrNull(r.price_cents),
    estDailyUnits: num(r.est_daily_units, 0),
    source: String(r.source ?? "manual"),
    capturedAt: iso(r.captured_at),
  };
}

export async function listRankSnapshots(ctx: PluginContext, companyId: string, bookId?: string): Promise<RankSnapshotRecord[]> {
  const rows = bookId
    ? await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "book_rank_snapshots")} WHERE company_id=$1 AND book_id=$2 ORDER BY captured_at DESC LIMIT 90`, [companyId, bookId])
    : await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "book_rank_snapshots")} WHERE company_id=$1 ORDER BY captured_at DESC LIMIT 120`, [companyId]);
  return rows.map(mapRank);
}

export async function insertRankSnapshot(
  ctx: PluginContext,
  companyId: string,
  input: Omit<RankSnapshotRecord, "id" | "companyId" | "capturedAt">,
): Promise<RankSnapshotRecord> {
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "book_rank_snapshots")} (id, company_id, book_id, asin, marketplace, bsr, category_rank, category_name, rating, review_count, price_cents, est_daily_units, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id,
      companyId,
      input.bookId,
      input.asin.trim().toUpperCase(),
      input.marketplace,
      input.bsr,
      input.categoryRank,
      input.categoryName,
      input.rating,
      input.reviewCount,
      input.priceCents,
      input.estDailyUnits,
      input.source,
    ],
  );
  if (input.bookId && (input.bsr !== null || input.rating !== null)) {
    await ctx.db.execute(
      `UPDATE ${tbl(ctx, "books")} SET bsr=COALESCE($3, bsr), rating=COALESCE($4, rating), review_count=GREATEST(review_count, $5), updated_at=now() WHERE company_id=$1 AND id=$2`,
      [companyId, input.bookId, input.bsr, input.rating, input.reviewCount],
    );
  }
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "kdp_connector_config")} (company_id, last_rank_sync_at, updated_at)
     VALUES ($1, now(), now())
     ON CONFLICT (company_id) DO UPDATE SET last_rank_sync_at=now(), updated_at=now()`,
    [companyId],
  );
  const [row] = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "book_rank_snapshots")} WHERE id=$1`, [id]);
  return mapRank(row!);
}

function mapDraftRun(r: Row): KdpDraftRunRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    bookId: String(r.book_id),
    edition: String(r.edition ?? "paperback") as KdpDraftRunRecord["edition"],
    status: String(r.status ?? "planned") as KdpDraftRunRecord["status"],
    preflightReady: Boolean(r.preflight_ready),
    stopBeforePublish: Boolean(r.stop_before_publish),
    kdpUrl: String(r.kdp_url ?? ""),
    runbook: asJson<Record<string, unknown>>(r.runbook, {}),
    evidencePaths: asStrArr(r.evidence_paths),
    notes: String(r.notes ?? ""),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export async function listDraftRuns(ctx: PluginContext, companyId: string, bookId?: string): Promise<KdpDraftRunRecord[]> {
  const rows = bookId
    ? await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "kdp_draft_runs")} WHERE company_id=$1 AND book_id=$2 ORDER BY created_at DESC LIMIT 30`, [companyId, bookId])
    : await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "kdp_draft_runs")} WHERE company_id=$1 ORDER BY created_at DESC LIMIT 50`, [companyId]);
  return rows.map(mapDraftRun);
}

export async function countRecentDraftRuns(ctx: PluginContext, companyId: string): Promise<number> {
  const [row] = await ctx.db.query<Row>(
    `SELECT COUNT(*)::int AS cnt FROM ${tbl(ctx, "kdp_draft_runs")} WHERE company_id=$1 AND status != 'failed' AND created_at >= now() - interval '24 hours'`,
    [companyId],
  );
  return num(row?.cnt, 0);
}

export async function createDraftRun(
  ctx: PluginContext,
  companyId: string,
  input: { bookId: string; edition: "ebook" | "paperback" | "hardcover"; preflightReady: boolean; kdpUrl: string; runbook: Record<string, unknown>; notes?: string },
): Promise<KdpDraftRunRecord> {
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "kdp_draft_runs")} (id, company_id, book_id, edition, status, preflight_ready, stop_before_publish, kdp_url, runbook, notes)
     VALUES ($1,$2,$3,$4,'planned',$5,true,$6,$7::jsonb,$8)`,
    [id, companyId, input.bookId, input.edition, input.preflightReady, input.kdpUrl, JSON.stringify(input.runbook), input.notes ?? ""],
  );
  const [row] = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "kdp_draft_runs")} WHERE id=$1`, [id]);
  return mapDraftRun(row!);
}

export async function updateDraftRunStatus(
  ctx: PluginContext,
  companyId: string,
  id: string,
  patch: { status: KdpDraftRunRecord["status"]; kdpUrl?: string; evidencePaths?: string[]; notes?: string },
): Promise<KdpDraftRunRecord | null> {
  await ctx.db.execute(
    `UPDATE ${tbl(ctx, "kdp_draft_runs")}
     SET status=$3, kdp_url=COALESCE($4, kdp_url), evidence_paths=COALESCE($5::jsonb, evidence_paths), notes=COALESCE($6, notes), updated_at=now()
     WHERE company_id=$1 AND id=$2`,
    [companyId, id, patch.status, patch.kdpUrl ?? null, patch.evidencePaths ? JSON.stringify(patch.evidencePaths) : null, patch.notes ?? null],
  );
  const [row] = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "kdp_draft_runs")} WHERE company_id=$1 AND id=$2`, [companyId, id]);
  return row ? mapDraftRun(row) : null;
}

function mapAdCampaign(r: Row): AmazonAdCampaignRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    bookId: r.book_id ? String(r.book_id) : null,
    asin: String(r.asin ?? ""),
    profileId: String(r.profile_id ?? ""),
    externalCampaignId: String(r.external_campaign_id ?? ""),
    name: String(r.name ?? ""),
    adType: String(r.ad_type ?? "sponsored_products") as AmazonAdCampaignRecord["adType"],
    targetingType: String(r.targeting_type ?? "auto") as AmazonAdCampaignRecord["targetingType"],
    state: String(r.state ?? "paused") as AmazonAdCampaignRecord["state"],
    dailyBudgetCents: num(r.daily_budget_cents, 500),
    impressions: num(r.impressions, 0),
    clicks: num(r.clicks, 0),
    spendCents: num(r.spend_cents, 0),
    salesCents: num(r.sales_cents, 0),
    orders: num(r.orders, 0),
    kenpRead: num(r.kenp_read, 0),
    currency: String(r.currency ?? "USD"),
    source: String(r.source ?? "csv_import"),
    lastSyncedAt: iso(r.last_synced_at),
    createdAt: iso(r.created_at),
  };
}

export async function listAdCampaigns(ctx: PluginContext, companyId: string): Promise<AmazonAdCampaignRecord[]> {
  const rows = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "amazon_ad_campaigns")} WHERE company_id=$1 ORDER BY spend_cents DESC, last_synced_at DESC LIMIT 200`, [companyId]);
  return rows.map(mapAdCampaign);
}

export async function upsertAdCampaigns(
  ctx: PluginContext,
  companyId: string,
  rows: readonly ParsedAdRow[],
  opts: { profileId?: string; source?: string } = {},
): Promise<{ imported: number; matchedBooks: number }> {
  const books = await listBooks(ctx, companyId);
  const byAsin = new Map<string, string>();
  for (const b of books) if (b.asin) byAsin.set(b.asin.trim().toUpperCase(), b.id);
  let matchedBooks = 0;

  for (const r of rows) {
    let bookId = r.asin ? byAsin.get(r.asin.trim().toUpperCase()) ?? null : null;
    if (!bookId) {
      const lower = r.name.toLowerCase();
      const byName = books.find((b) => (b.asin && lower.includes(b.asin.toLowerCase())) || lower.includes(b.title.toLowerCase()));
      bookId = byName?.id ?? null;
    }
    if (bookId) matchedBooks += 1;

    const existing = await ctx.db.query<Row>(
      `SELECT id FROM ${tbl(ctx, "amazon_ad_campaigns")} WHERE company_id=$1 AND external_campaign_id=$2 LIMIT 1`,
      [companyId, r.externalCampaignId],
    );
    const id = existing[0] ? String(existing[0].id) : randomUUID();
    await ctx.db.execute(
      `INSERT INTO ${tbl(ctx, "amazon_ad_campaigns")} (
         id, company_id, book_id, asin, profile_id, external_campaign_id, name, ad_type, targeting_type,
         state, daily_budget_cents, impressions, clicks, spend_cents, sales_cents, orders, kenp_read, currency, source, last_synced_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,now())
       ON CONFLICT (id) DO UPDATE SET
         book_id=COALESCE(EXCLUDED.book_id, ${tbl(ctx, "amazon_ad_campaigns")}.book_id),
         asin=CASE WHEN EXCLUDED.asin != '' THEN EXCLUDED.asin ELSE ${tbl(ctx, "amazon_ad_campaigns")}.asin END,
         name=EXCLUDED.name, state=EXCLUDED.state, daily_budget_cents=EXCLUDED.daily_budget_cents,
         impressions=EXCLUDED.impressions, clicks=EXCLUDED.clicks, spend_cents=EXCLUDED.spend_cents,
         sales_cents=EXCLUDED.sales_cents, orders=EXCLUDED.orders, kenp_read=EXCLUDED.kenp_read,
         source=EXCLUDED.source, last_synced_at=now()`,
      [
        id,
        companyId,
        bookId,
        r.asin,
        opts.profileId ?? "",
        r.externalCampaignId,
        r.name,
        r.adType,
        r.targetingType,
        r.state,
        r.dailyBudgetCents,
        r.impressions,
        r.clicks,
        r.spendCents,
        r.salesCents,
        r.orders,
        r.kenpRead,
        r.currency,
        opts.source ?? "csv_import",
      ],
    );
  }
  return { imported: rows.length, matchedBooks };
}

function mapAdProposal(r: Row): AmazonAdProposalRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    bookId: r.book_id ? String(r.book_id) : null,
    campaignId: r.campaign_id ? String(r.campaign_id) : null,
    kind: String(r.kind ?? "launch_sp_campaign") as AmazonAdProposalRecord["kind"],
    title: String(r.title ?? ""),
    rationale: String(r.rationale ?? ""),
    payload: asJson<Record<string, unknown>>(r.payload, {}),
    status: String(r.status ?? "in_review") as AmazonAdProposalRecord["status"],
    decidedBy: r.decided_by ? String(r.decided_by) : null,
    decidedAt: r.decided_at ? iso(r.decided_at) : null,
    createdAt: iso(r.created_at),
  };
}

export async function listAdProposals(ctx: PluginContext, companyId: string): Promise<AmazonAdProposalRecord[]> {
  const rows = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "amazon_ad_proposals")} WHERE company_id=$1 ORDER BY created_at DESC LIMIT 80`, [companyId]);
  return rows.map(mapAdProposal);
}

export async function insertAdProposals(
  ctx: PluginContext,
  companyId: string,
  items: readonly GeneratedAdProposal[],
): Promise<AmazonAdProposalRecord[]> {
  const created: AmazonAdProposalRecord[] = [];
  for (const item of items) {
    const id = randomUUID();
    await ctx.db.execute(
      `INSERT INTO ${tbl(ctx, "amazon_ad_proposals")} (id, company_id, book_id, campaign_id, kind, title, rationale, payload, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,'in_review')`,
      [id, companyId, item.bookId, item.campaignId, item.kind, item.title, item.rationale, JSON.stringify(item.payload)],
    );
    const [row] = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "amazon_ad_proposals")} WHERE id=$1`, [id]);
    if (row) created.push(mapAdProposal(row));
  }
  return created;
}

export async function decideAdProposal(
  ctx: PluginContext,
  companyId: string,
  proposalId: string,
  decision: "approved" | "rejected",
  decidedBy: string,
): Promise<AmazonAdProposalRecord | null> {
  await ctx.db.execute(
    `UPDATE ${tbl(ctx, "amazon_ad_proposals")} SET status=$3, decided_by=$4, decided_at=now() WHERE company_id=$1 AND id=$2`,
    [companyId, proposalId, decision, decidedBy],
  );
  const [row] = await ctx.db.query<Row>(`SELECT * FROM ${tbl(ctx, "amazon_ad_proposals")} WHERE company_id=$1 AND id=$2`, [companyId, proposalId]);
  return row ? mapAdProposal(row) : null;
}

export async function cloneBookForTranslation(
  ctx: PluginContext,
  companyId: string,
  sourceBookId: string,
  targetLang: string,
  currency: string,
): Promise<{ book: BookRecord; clonedPages: number; clonedChapters: number; clonedBible: number }> {
  const src = await getBook(ctx, companyId, sourceBookId);
  if (!src) throw new Error("Source book not found.");
  const [bible, chapters, pages] = await Promise.all([
    listBibleEntries(ctx, companyId, { bookId: src.id }),
    listChapters(ctx, companyId, src.id),
    listPages(ctx, companyId, src.id),
  ]);
  const copy = await createBook(ctx, companyId, {
    imprintId: src.imprintId,
    seriesId: src.seriesId,
    seriesOrder: src.seriesOrder,
    title: `${src.title} [${targetLang.toUpperCase()}]`,
    subtitle: src.subtitle,
    authorName: src.authorName,
    format: src.format,
    status: "drafting",
    language: targetLang,
    descriptionHtml: src.descriptionHtml,
    categories: src.categories,
    keywords: [],
    trimSize: src.trimSize,
    paperStock: src.paperStock,
    bleed: src.bleed,
    targetPages: src.targetPages,
    listPriceCents: src.listPriceCents,
    ebookPriceCents: src.ebookPriceCents,
    currency,
    aiDisclosure: { ...src.aiDisclosure, translations: "ai_assisted" },
    coverAssetId: src.coverAssetId,
    canvasBoardId: src.canvasBoardId,
  });
  for (const b of bible) {
    await upsertBibleEntry(ctx, companyId, {
      bookId: copy.id,
      seriesId: b.seriesId,
      entryType: b.entryType,
      name: b.name,
      summary: b.summary,
      visualPrompt: b.visualPrompt,
      referenceAssetIds: b.referenceAssetIds,
    });
  }
  for (const ch of chapters) {
    await upsertChapter(ctx, companyId, {
      bookId: copy.id,
      position: ch.position,
      title: ch.title,
      outline: ch.outline,
      contentMd: ch.contentMd,
      status: "outline",
    });
  }
  for (const p of pages) {
    await upsertPage(ctx, companyId, {
      bookId: copy.id,
      pageNumber: p.pageNumber,
      layoutTemplate: p.layoutTemplate,
      gutterStyle: p.gutterStyle,
      artStyle: p.artStyle,
      panels: p.panels,
      referenceAssetIds: p.referenceAssetIds,
      studioAssetId: p.studioAssetId,
      svgAssetId: p.svgAssetId,
      status: "scripted",
      notes: `Localize speech bubbles/captions to ${targetLang.toUpperCase()} (edit SVG text layers in Studio SVG Editor without re-rendering artwork).`,
    });
  }
  return { book: copy, clonedPages: pages.length, clonedChapters: chapters.length, clonedBible: bible.length };
}

// --- Phase 3: Launch Playbook & A+ Content Persistence ---

export interface LaunchKitRecord {
  id: string;
  companyId: string;
  bookId: string;
  socialPosts: LaunchSocialPost[];
  emailSequence: LaunchEmailStep[];
  voiceTrailerScript: string;
  aplusModules: APlusModuleSpec[];
  spawnedIssueIds: string[];
  createdAt: string;
  updatedAt: string;
}

function mapLaunchKit(r: Row): LaunchKitRecord {
  return {
    id: String(r.id),
    companyId: String(r.company_id),
    bookId: String(r.book_id),
    socialPosts: asJson<LaunchSocialPost[]>(r.social_posts, []),
    emailSequence: asJson<LaunchEmailStep[]>(r.email_sequence, []),
    voiceTrailerScript: String(r.voice_trailer_script ?? ""),
    aplusModules: asJson<APlusModuleSpec[]>(r.aplus_modules, []),
    spawnedIssueIds: asStrArr(r.spawned_issue_ids),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export async function getLaunchKit(ctx: PluginContext, companyId: string, bookId: string): Promise<LaunchKitRecord | null> {
  const rows = await ctx.db.query<Row>(
    `SELECT * FROM ${tbl(ctx, "book_launch_kits")} WHERE company_id=$1 AND book_id=$2 ORDER BY updated_at DESC LIMIT 1`,
    [companyId, bookId],
  );
  return rows[0] ? mapLaunchKit(rows[0]) : null;
}

export async function saveLaunchKit(
  ctx: PluginContext,
  companyId: string,
  playbook: BookLaunchPlaybook,
  spawnedIssueIds: string[] = [],
): Promise<LaunchKitRecord> {
  const existing = await getLaunchKit(ctx, companyId, playbook.bookId);
  const id = existing?.id ?? randomUUID();
  const mergedIssues = [...new Set([...(existing?.spawnedIssueIds ?? []), ...spawnedIssueIds])];
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "book_launch_kits")} (id, company_id, book_id, social_posts, email_sequence, voice_trailer_script, aplus_modules, spawned_issue_ids)
     VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7::jsonb,$8::jsonb)
     ON CONFLICT (id) DO UPDATE SET
       social_posts=EXCLUDED.social_posts, email_sequence=EXCLUDED.email_sequence,
       voice_trailer_script=EXCLUDED.voice_trailer_script, aplus_modules=EXCLUDED.aplus_modules,
       spawned_issue_ids=EXCLUDED.spawned_issue_ids, updated_at=now()`,
    [
      id,
      companyId,
      playbook.bookId,
      JSON.stringify(playbook.socialPosts),
      JSON.stringify(playbook.emailSequence),
      playbook.voiceTrailerScript,
      JSON.stringify(playbook.aplusModules),
      JSON.stringify(mergedIssues),
    ],
  );
  return (await getLaunchKit(ctx, companyId, playbook.bookId))!;
}

// --- Phase 4: Book Media (Cover & Interior Page Images for Fixed-Layout EPUB & Print PDF) ---

export interface BookMediaMeta {
  id: string;
  role: "cover" | "wrap_cover" | "page";
  pageNumber: number | null;
  mime: "image/png" | "image/jpeg";
  width: number;
  height: number;
  bytesLen: number;
  sourceStudioAssetId: string | null;
  updatedAt: string;
}

export async function listBookMediaMeta(ctx: PluginContext, companyId: string, bookId: string): Promise<BookMediaMeta[]> {
  const rows = await ctx.db.query<Row>(
    `SELECT id, role, page_number, mime, width, height, bytes_len, source_studio_asset_id, updated_at
     FROM ${tbl(ctx, "book_media")} WHERE company_id=$1 AND book_id=$2 ORDER BY role, page_number NULLS FIRST`,
    [companyId, bookId],
  );
  return rows.map((r) => ({
    id: String(r.id),
    role: String(r.role ?? "page") as BookMediaMeta["role"],
    pageNumber: numOrNull(r.page_number),
    mime: String(r.mime) as "image/png" | "image/jpeg",
    width: num(r.width, 0),
    height: num(r.height, 0),
    bytesLen: num(r.bytes_len, 0),
    sourceStudioAssetId: r.source_studio_asset_id ? String(r.source_studio_asset_id) : null,
    updatedAt: iso(r.updated_at),
  }));
}

export async function listBookMediaFull(ctx: PluginContext, companyId: string, bookId: string): Promise<BookMediaAsset[]> {
  const rows = await ctx.db.query<Row>(
    `SELECT id, role, page_number, mime, width, height, base64_data, source_studio_asset_id
     FROM ${tbl(ctx, "book_media")} WHERE company_id=$1 AND book_id=$2 ORDER BY role, page_number NULLS FIRST`,
    [companyId, bookId],
  );
  return rows.map((r) => ({
    id: String(r.id),
    role: String(r.role ?? "page") as BookMediaAsset["role"],
    pageNumber: numOrNull(r.page_number),
    mime: String(r.mime) as "image/png" | "image/jpeg",
    width: num(r.width, 0),
    height: num(r.height, 0),
    base64Data: String(r.base64_data ?? ""),
    sourceStudioAssetId: r.source_studio_asset_id ? String(r.source_studio_asset_id) : null,
  }));
}

export async function upsertBookMedia(
  ctx: PluginContext,
  companyId: string,
  input: {
    bookId: string;
    role: "cover" | "wrap_cover" | "page";
    pageNumber: number | null;
    mime: "image/png" | "image/jpeg";
    width: number;
    height: number;
    bytesLen: number;
    base64Data: string;
    sourceStudioAssetId?: string | null;
  },
): Promise<BookMediaMeta> {
  const existing = input.role === "page"
    ? await ctx.db.query<Row>(
        `SELECT id FROM ${tbl(ctx, "book_media")} WHERE company_id=$1 AND book_id=$2 AND role='page' AND page_number=$3 LIMIT 1`,
        [companyId, input.bookId, input.pageNumber],
      )
    : await ctx.db.query<Row>(
        `SELECT id FROM ${tbl(ctx, "book_media")} WHERE company_id=$1 AND book_id=$2 AND role=$3 LIMIT 1`,
        [companyId, input.bookId, input.role],
      );
  const id = existing[0] ? String(existing[0].id) : randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${tbl(ctx, "book_media")} (id, company_id, book_id, role, page_number, mime, width, height, bytes_len, base64_data, source_studio_asset_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (id) DO UPDATE SET
       mime=EXCLUDED.mime, width=EXCLUDED.width, height=EXCLUDED.height, bytes_len=EXCLUDED.bytes_len,
       base64_data=EXCLUDED.base64_data, source_studio_asset_id=COALESCE(EXCLUDED.source_studio_asset_id, ${tbl(ctx, "book_media")}.source_studio_asset_id), updated_at=now()`,
    [
      id,
      companyId,
      input.bookId,
      input.role,
      input.pageNumber,
      input.mime,
      input.width,
      input.height,
      input.bytesLen,
      input.base64Data,
      input.sourceStudioAssetId ?? null,
    ],
  );
  const list = await listBookMediaMeta(ctx, companyId, input.bookId);
  return list.find((m) => m.id === id)!;
}

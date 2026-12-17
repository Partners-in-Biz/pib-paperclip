export const BOOK_FORMATS = ["comic", "illustrated", "nonfiction", "fiction", "workbook", "bundle"] as const;
export type BookFormat = (typeof BOOK_FORMATS)[number];

export const BOOK_STATUSES = [
  "idea",
  "research",
  "bible",
  "drafting",
  "art",
  "layout",
  "preflight",
  "kdp_draft",
  "live",
  "paused",
] as const;
export type BookStatus = (typeof BOOK_STATUSES)[number];

export const KDP_PAPER_STOCKS = ["white", "cream", "standard_color", "premium_color"] as const;
export type KdpPaperStock = (typeof KDP_PAPER_STOCKS)[number];

export const KDP_MARKETPLACES = ["US", "UK", "DE", "FR", "ES", "IT", "JP", "CA", "AU"] as const;
export type KdpMarketplace = (typeof KDP_MARKETPLACES)[number];

export const KDP_TRIM_SIZES: ReadonlyArray<{
  id: string;
  label: string;
  widthIn: number;
  heightIn: number;
  bestFor: string;
}> = [
  { id: "6.625x10.25", label: '6.625" × 10.25" (Comic Book)', widthIn: 6.625, heightIn: 10.25, bestFor: "Comics & graphic novels" },
  { id: "8.5x8.5", label: '8.5" × 8.5" (Square Picture Book)', widthIn: 8.5, heightIn: 8.5, bestFor: "Children's illustrated books" },
  { id: "8.5x11", label: '8.5" × 11" (Large Format / Workbook)', widthIn: 8.5, heightIn: 11, bestFor: "Educational comics, workbooks & guides" },
  { id: "6x9", label: '6" × 9" (Trade Non-Fiction / Fiction)', widthIn: 6, heightIn: 9, bestFor: "Non-fiction, fiction & omnibuses" },
  { id: "5.5x8.5", label: '5.5" × 8.5" (Digest / Novel)', widthIn: 5.5, heightIn: 8.5, bestFor: "Fiction series & novellas" },
  { id: "5x8", label: '5" × 8" (Manga / Pocket)', widthIn: 5, heightIn: 8, bestFor: "Manga & compact handbooks" },
];

export const COMIC_LAYOUTS = [
  { id: "splash-1", label: "Full-page splash (1 panel)", panels: 1 },
  { id: "dynamic-3", label: "Hero top + 2 split panels (3 panels)", panels: 3 },
  { id: "grid-4", label: "Classic 2×2 (4 panels)", panels: 4 },
  { id: "story-5", label: "Wide opener + 4 beats (5 panels)", panels: 5 },
  { id: "grid-6", label: "Classic 2×3 (6 panels)", panels: 6 },
  { id: "spread-illustrated", label: "Illustrated picture-book spread", panels: 1 },
] as const;
export type ComicLayoutId = (typeof COMIC_LAYOUTS)[number]["id"];

export const COMIC_ART_STYLES = [
  { id: "watercolor-comic", label: "Editorial watercolor comic (Golden Age of Athens style)", prompt: "lush hand-painted watercolor and fine ink editorial comic illustration, warm sunlit atmosphere, expressive character acting, readable crisp speech bubbles and clean white narrative boxes" },
  { id: "ligne-claire", label: "Ligne Claire European graphic novel", prompt: "clean ligne claire European graphic novel illustration, uniform crisp ink outlines, rich flat gouache colors, architectural detail" },
  { id: "manga-color", label: "Modern full-color manga / webtoon", prompt: "modern full-color anime graphic novel art, crisp cel shading, dramatic camera angles, emotive character framing" },
  { id: "storybook-gouache", label: "Children's storybook gouache", prompt: "warm textured children's picture-book gouache and colored pencil illustration, charming expressive characters, soft painterly lighting" },
  { id: "noir-ink", label: "High-contrast graphic noir", prompt: "dramatic graphic novel ink illustration with bold chiaroscuro lighting, limited spot-color accents, sharp panel borders" },
] as const;

export interface AiDisclosure {
  text?: "none" | "ai_assisted" | "ai_generated";
  images?: "none" | "ai_assisted" | "ai_generated";
  translations?: "none" | "ai_assisted" | "ai_generated";
  toolsUsed?: string;
}

export interface ComicPanel {
  panelNumber: number;
  shot: string;
  visual: string;
  caption?: string;
  dialogue?: Array<{ speaker: string; text: string; style?: "speech" | "thought" | "shout" }>;
  sfx?: string;
}

export interface ImprintRecord {
  id: string;
  companyId: string;
  name: string;
  penName: string;
  tagline: string;
  bio: string;
  brandKitId: string | null;
  defaultMarketplace: KdpMarketplace;
  defaultCurrency: string;
  clientKind: string | null;
  clientRef: string | null;
  clientName: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PenNameStatus = "active" | "archived";

export interface PenNameSocial {
  platform: string;
  url: string;
}

/** The author on the cover (KDP "Author"), with a profile. Not the imprint (KDP "Publisher"). */
export interface PenNameRecord {
  id: string;
  companyId: string;
  imprintId: string | null;
  name: string;
  status: PenNameStatus;
  archivedAt: string | null;
  tagline: string;
  bioShort: string;
  bioLong: string;
  aboutTheAuthor: string;
  genres: string[];
  voiceGuide: string;
  styleNotes: string;
  headshotAssetId: string | null;
  logoAssetId: string | null;
  websiteUrl: string | null;
  /** Amazon Author Central URL by marketplace code (US, UK, DE, ...). */
  authorCentralUrls: Record<string, string>;
  mailingListUrl: string | null;
  socials: PenNameSocial[];
  clientKind: string | null;
  clientRef: string | null;
  clientName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SeriesRecord {
  id: string;
  companyId: string;
  imprintId: string | null;
  title: string;
  subtitle: string;
  format: BookFormat;
  description: string;
  styleGuide: string;
  referenceAssetIds: string[];
  targetBooks: number;
  amazonSeriesUrl: string | null;
  canvasBoardId: string | null;
  projectId: string | null;
  clientKind: string | null;
  clientRef: string | null;
  clientName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BookRecord {
  id: string;
  companyId: string;
  imprintId: string | null;
  seriesId: string | null;
  seriesOrder: number | null;
  title: string;
  subtitle: string;
  /** The linked pen name. When set, `authorName` is that pen name's name, resolved at read time. */
  penNameId: string | null;
  /** Read: the linked pen name's name, else the stored free-text author. Ignored on write when a pen name is linked. */
  authorName: string;
  format: BookFormat;
  status: BookStatus;
  language: string;
  descriptionHtml: string;
  categories: string[];
  keywords: string[];
  trimSize: string;
  paperStock: KdpPaperStock;
  bleed: boolean;
  targetPages: number;
  listPriceCents: number;
  ebookPriceCents: number;
  currency: string;
  aiDisclosure: AiDisclosure;
  coverAssetId: string | null;
  wrapCoverAssetId: string | null;
  aplusAssetIds: string[];
  bundleBookIds: string[];
  asin: string | null;
  isbn: string | null;
  kdpUrl: string | null;
  bsr: number | null;
  rating: number | null;
  reviewCount: number;
  kdpSelectEnrolled: boolean;
  canvasBoardId: string | null;
  projectId: string | null;
  pipelineIssueIds: string[];
  clientKind: string | null;
  clientRef: string | null;
  clientName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BibleEntryRecord {
  id: string;
  companyId: string;
  bookId: string | null;
  seriesId: string | null;
  entryType: "character" | "location" | "style" | "fact" | "glossary";
  name: string;
  summary: string;
  visualPrompt: string;
  referenceAssetIds: string[];
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface ChapterRecord {
  id: string;
  companyId: string;
  bookId: string;
  position: number;
  title: string;
  outline: string;
  contentMd: string;
  wordCount: number;
  status: "outline" | "draft" | "edited" | "approved";
  createdAt: string;
  updatedAt: string;
}

export interface BookPageRecord {
  id: string;
  companyId: string;
  bookId: string;
  pageNumber: number;
  layoutTemplate: string;
  gutterStyle: "clean" | "dynamic-bolt" | "borderless" | "watercolor-bleed";
  artStyle: string;
  panels: ComicPanel[];
  referenceAssetIds: string[];
  promptOverride: string;
  studioAssetId: string | null;
  svgAssetId: string | null;
  status: "scripted" | "generating" | "review" | "approved";
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchRecord {
  id: string;
  companyId: string;
  niche: string;
  format: BookFormat;
  marketplace: KdpMarketplace;
  demandScore: number;
  competitionScore: number;
  profitScore: number;
  avgBsr: number | null;
  avgReviews: number | null;
  avgPriceCents: number | null;
  recommendedCategories: string[];
  recommendedKeywords: string[];
  competitors: Array<{ title: string; asin?: string; bsr?: number; reviews?: number; priceCents?: number; gapNote?: string }>;
  reviewGaps: string;
  notes: string;
  status: "draft" | "validated" | "promoted" | "rejected";
  promotedBookId: string | null;
  promotedSeriesId: string | null;
  canvasBoardId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RoyaltyRowRecord {
  id: string;
  companyId: string;
  bookId: string | null;
  asin: string;
  title: string;
  marketplace: string;
  edition: "ebook" | "paperback" | "hardcover" | "kenp";
  periodDate: string;
  unitsSold: number;
  kenpRead: number;
  royaltyCents: number;
  kenpPayoutCents: number;
  adSpendCents: number;
  currency: string;
  source: string;
  createdAt: string;
}

export interface KdpConnectorConfig {
  companyId: string;
  kdpAccountLabel: string;
  defaultMarketplace: KdpMarketplace;
  researchProvider: "manual" | "keepa" | "rainforest" | "dataforseo";
  researchApiKeyRef: string;
  amazonAdsProfileId: string;
  amazonAdsClientId: string;
  amazonAdsRefreshTokenRef: string;
  amazonAdsRegion: "NA" | "EU" | "FE";
  browserAssistEnabled: boolean;
  autoRankSync: boolean;
  dailyPublishCap: number;
  lastRoyaltySyncAt: string | null;
  lastRankSyncAt: string | null;
  updatedAt: string;
}

export interface RankSnapshotRecord {
  id: string;
  companyId: string;
  bookId: string | null;
  asin: string;
  marketplace: string;
  bsr: number | null;
  categoryRank: number | null;
  categoryName: string;
  rating: number | null;
  reviewCount: number;
  priceCents: number | null;
  estDailyUnits: number;
  source: string;
  capturedAt: string;
}

export interface KdpDraftRunRecord {
  id: string;
  companyId: string;
  bookId: string;
  edition: "ebook" | "paperback" | "hardcover";
  status: "planned" | "running" | "staged_draft" | "approved_published" | "failed";
  preflightReady: boolean;
  stopBeforePublish: boolean;
  kdpUrl: string;
  runbook: Record<string, unknown>;
  evidencePaths: string[];
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export function isBookFormat(v: unknown): v is BookFormat {
  return typeof v === "string" && (BOOK_FORMATS as readonly string[]).includes(v);
}

export function isBookStatus(v: unknown): v is BookStatus {
  return typeof v === "string" && (BOOK_STATUSES as readonly string[]).includes(v);
}

export function isPaperStock(v: unknown): v is KdpPaperStock {
  return typeof v === "string" && (KDP_PAPER_STOCKS as readonly string[]).includes(v);
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

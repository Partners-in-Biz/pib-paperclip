/**
 * pib-browser Assisted Amazon KDP Bookshelf Draft Staging.
 * Enforces two hard safety rails:
 *   1. Daily KDP submission cap (max 3 titles per 24h, matching Amazon KDP's anti-spam rule).
 *   2. Stage-as-Draft ONLY (`stopBeforePublish: true` always): human reviews evidence screenshots
 *      and clicks the final Publish button inside Amazon KDP Bookshelf.
 */
import type { BookRecord } from "./domain.js";
import { calculateKdpCoverSpec, type KdpPreflightReport } from "./kdp-math.js";

export interface KdpBrowserStep {
  step: number;
  phase: "auth" | "details" | "content" | "pricing" | "save_draft";
  action: string;
  targetUrl?: string;
  fields?: Record<string, unknown>;
  captureEvidence: boolean;
}

export interface KdpBrowserRunbook {
  schema: "pib.kdp.browser-runbook.v1";
  bookId: string;
  edition: "ebook" | "paperback" | "hardcover";
  stopBeforePublish: true;
  preflightReady: boolean;
  startUrl: string;
  dailyCapUsed: number;
  dailyCapLimit: number;
  steps: KdpBrowserStep[];
  cliHint: string;
}

export function buildKdpBrowserRunbook(input: {
  book: BookRecord;
  edition: "ebook" | "paperback" | "hardcover";
  preflight: KdpPreflightReport;
  dailyCapUsed: number;
  dailyCapLimit: number;
}): KdpBrowserRunbook {
  const limit = Math.max(1, Math.min(3, Math.round(input.dailyCapLimit || 3)));
  if (input.dailyCapUsed >= limit) {
    throw new Error(
      `KDP daily safety cap reached (${input.dailyCapUsed}/${limit} titles staged in the last 24h). Wait before staging another title to protect your Amazon KDP account.`,
    );
  }
  const spec = calculateKdpCoverSpec(input.book.trimSize, input.book.targetPages, input.book.paperStock);
  const startUrl =
    input.edition === "ebook"
      ? "https://kdp.amazon.com/en_US/title-setup/kindle/new/details"
      : input.edition === "hardcover"
        ? "https://kdp.amazon.com/en_US/title-setup/hardcover/new/details"
        : "https://kdp.amazon.com/en_US/title-setup/paperback/new/details";

  const steps: KdpBrowserStep[] = [
    {
      step: 1,
      phase: "auth",
      action: "Open KDP Bookshelf in pib-browser managed session. If Amazon prompts for login or 2FA/OTP, trigger `pib-browser handoff` for human sign-in and wait for Bookshelf dashboard.",
      targetUrl: "https://kdp.amazon.com/en_US/bookshelf",
      captureEvidence: true,
    },
    {
      step: 2,
      phase: "details",
      action: `Open new ${input.edition} setup form and fill Title, Subtitle, Series, Author, Description HTML, Publishing Rights, 3 Categories, and 7 Backend Keywords.`,
      targetUrl: startUrl,
      fields: {
        language: input.book.language,
        title: input.book.title,
        subtitle: input.book.subtitle,
        seriesOrder: input.book.seriesOrder,
        authorName: input.book.authorName,
        descriptionHtml: input.book.descriptionHtml,
        categories: input.book.categories.slice(0, 3),
        keywords: input.book.keywords.slice(0, 7),
      },
      captureEvidence: true,
    },
    {
      step: 3,
      phase: "content",
      action: `Fill KDP Content tab: trim ${spec.trimWidthIn}x${spec.trimHeightIn}in, paper=${spec.paperStock}, bleed=${input.book.bleed}, answer mandatory AI-Generated Content disclosure, upload manuscript & cover (Studio cover=${input.book.coverAssetId ?? "missing"}, wrap=${input.book.wrapCoverAssetId ?? "missing"}), and run KDP Previewer check.`,
      fields: {
        trimSize: input.book.trimSize,
        paperStock: input.book.paperStock,
        bleed: input.book.bleed,
        aiDisclosure: input.book.aiDisclosure,
        coverAssetId: input.book.coverAssetId,
        wrapCoverAssetId: input.book.wrapCoverAssetId,
      },
      captureEvidence: true,
    },
    {
      step: 4,
      phase: "pricing",
      action: `Fill Rights & Pricing tab: list price ${input.book.currency} ${(input.edition === "ebook" ? input.book.ebookPriceCents : input.book.listPriceCents) / 100}, KDP Select=${input.book.kdpSelectEnrolled}.`,
      fields: {
        currency: input.book.currency,
        priceCents: input.edition === "ebook" ? input.book.ebookPriceCents : input.book.listPriceCents,
        kdpSelectEnrolled: input.book.kdpSelectEnrolled,
      },
      captureEvidence: true,
    },
    {
      step: 5,
      phase: "save_draft",
      action: "Click ONLY 'Save as Draft' (NEVER click Publish). Capture final Bookshelf draft screenshot and post the draft URL on the approval issue for human Publish review.",
      captureEvidence: true,
    },
  ];

  return {
    schema: "pib.kdp.browser-runbook.v1",
    bookId: input.book.id,
    edition: input.edition,
    stopBeforePublish: true,
    preflightReady: input.preflight.ready,
    startUrl,
    dailyCapUsed: input.dailyCapUsed,
    dailyCapLimit: limit,
    steps,
    cliHint: `pib-browser open "${startUrl}" --handoff-on-auth --evidence-dir "/tmp/kdp-draft-${input.book.id}"`,
  };
}

/**
 * Series Read-Through Funnel Analyzer & Multi-Language Edition Spec Builder.
 */
import type { BookRecord, RoyaltyRowRecord, SeriesRecord } from "./domain.js";
import { summarizePnl } from "./kdp-math.js";

export interface SeriesFunnelStep {
  bookId: string;
  order: number;
  title: string;
  status: string;
  unitsSold: number;
  kenpRead: number;
  revenueCents: number;
  readThroughFromPrevPct: number | null;
  readThroughFromBook1Pct: number | null;
}

export interface SeriesFunnelReport {
  seriesId: string;
  seriesTitle: string;
  steps: SeriesFunnelStep[];
  totalSeriesRevenueCents: number;
  estReaderLtvCents: number;
  recommendations: string[];
}

export function computeSeriesFunnel(
  series: SeriesRecord,
  books: readonly BookRecord[],
  royalties: readonly RoyaltyRowRecord[],
): SeriesFunnelReport {
  const ordered = books
    .filter((b) => b.seriesId === series.id && b.format !== "bundle")
    .slice()
    .sort((a, b) => (a.seriesOrder ?? 999) - (b.seriesOrder ?? 999));

  let book1Volume = 0;
  let prevVolume = 0;
  let totalSeriesRevenueCents = 0;
  const steps: SeriesFunnelStep[] = [];

  ordered.forEach((b, idx) => {
    const pnl = summarizePnl(royalties.filter((r) => r.bookId === b.id));
    // Normalize KENP into rough full-book read equivalents (~200 pages/book) so KU series show read-through.
    const eqUnits = pnl.totalUnits + Math.round(pnl.totalKenpRead / Math.max(30, b.targetPages || 150));
    if (idx === 0) book1Volume = eqUnits;
    const readThroughFromPrevPct = idx > 0 && prevVolume > 0 ? Math.round((eqUnits / prevVolume) * 1000) / 10 : null;
    const readThroughFromBook1Pct = idx > 0 && book1Volume > 0 ? Math.round((eqUnits / book1Volume) * 1000) / 10 : null;
    prevVolume = eqUnits;
    totalSeriesRevenueCents += pnl.totalRevenueCents;
    steps.push({
      bookId: b.id,
      order: b.seriesOrder ?? idx + 1,
      title: b.title,
      status: b.status,
      unitsSold: pnl.totalUnits,
      kenpRead: pnl.totalKenpRead,
      revenueCents: pnl.totalRevenueCents,
      readThroughFromPrevPct,
      readThroughFromBook1Pct,
    });
  });

  const estReaderLtvCents = book1Volume > 0 ? Math.round(totalSeriesRevenueCents / book1Volume) : 0;
  const recommendations: string[] = [];
  if (steps.length < series.targetBooks) {
    recommendations.push(`Series has ${steps.length}/${series.targetBooks} planned titles; shipping Book ${steps.length + 1} compounds Book 1 ad ROI.`);
  }
  if (steps.length >= 3 && !books.some((b) => b.seriesId === series.id && b.format === "bundle")) {
    recommendations.push(`Compile Books 1–${steps.length} into a Box Set / Omnibus Bundle to capture 70% eBook royalty at $7.99–$9.99.`);
  }
  const weakStep = steps.find((s) => s.readThroughFromPrevPct !== null && s.readThroughFromPrevPct < 35);
  if (weakStep) {
    recommendations.push(`Read-through dropped to ${weakStep.readThroughFromPrevPct}% at Book ${weakStep.order} ("${weakStep.title}") — strengthen back-matter cliffhanger CTA at the end of Book ${weakStep.order - 1}.`);
  }

  return {
    seriesId: series.id,
    seriesTitle: series.title,
    steps,
    totalSeriesRevenueCents,
    estReaderLtvCents,
    recommendations,
  };
}

export const TRANSLATION_TARGETS: Record<string, { label: string; marketplace: "DE" | "ES" | "FR" | "IT" | "JP"; currency: string }> = {
  de: { label: "German (Amazon.de)", marketplace: "DE", currency: "EUR" },
  es: { label: "Spanish (Amazon.es / US)", marketplace: "ES", currency: "EUR" },
  fr: { label: "French (Amazon.fr)", marketplace: "FR", currency: "EUR" },
  it: { label: "Italian (Amazon.it)", marketplace: "IT", currency: "EUR" },
  ja: { label: "Japanese (Amazon.co.jp)", marketplace: "JP", currency: "JPY" },
};

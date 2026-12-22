/** Longest wait between checks of work that has stayed unsettled for a long time. */
export const UNSETTLED_RETRY_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * Next delay for a check that found nothing to do. The wait grows with the time
 * the work has already been unsettled, so recent work is still checked at
 * `minimumMs` while an old backlog costs one check a day per entry. Derived from
 * a stored timestamp, so it needs no attempt counter and survives a restart.
 */
export function unsettledRetryDelayMs(unsettledSince: Date | number | null | undefined, options: {
  minimumMs: number; divisor: number; now?: number;
}): number {
  const since = unsettledSince instanceof Date ? unsettledSince.getTime() : unsettledSince;
  if (since === null || since === undefined || !Number.isFinite(since)) return options.minimumMs;
  const waited = (options.now ?? Date.now()) - since;
  return Math.max(options.minimumMs, Math.min(UNSETTLED_RETRY_MAX_MS, Math.floor(waited / options.divisor)));
}

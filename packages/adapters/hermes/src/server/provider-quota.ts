/**
 * Provider quota classification for `hermes_local` failed runs (PAR-19108).
 *
 * When Hermes surfaces a subscription or API quota exhaustion error (e.g.
 * `You've hit your weekly limit · resets 6am (UTC)`), classifying it as
 * `provider_quota` with `errorFamily: "provider_quota"` and a parsed
 * `retryNotBefore` timestamp lets Paperclip keep the agent idle and schedule
 * a quota-reset wait instead of burning a 30s `transient_failure` retry.
 */

const PROVIDER_QUOTA_RE =
  /(?:you(?:'|’)ve\s+hit\s+your\s+(?:\w+\s+)?limit|session\s+limit\s+(?:reached|exceeded)|out\s+of\s+extra\s+usage|extra\s+usage\b|(?:claude\s+)?usage\s+(?:limit|cap)\s+(?:reached|exceeded)|(?:5[-\s]?hour|weekly)\s+limit\s+(?:reached|exceeded)|servicequotaexceededexception)/i;

const CLOCK_RESET_RE =
  /(?:try\s+again\s+at|resets?(?:\s+at)?)\s+(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?\s*m\.?)?(?:\s*\(([^)]+)\)|\s+([A-Z]{2,5}))?/i;

export interface HermesProviderQuotaFailure {
  errorCode: "provider_quota";
  errorFamily: "provider_quota";
  retryNotBefore: string | null;
}

export function parseProviderQuotaResetAt(text: string, now = new Date()): Date | null {
  const match = CLOCK_RESET_RE.exec(text);
  if (!match) return null;

  const hourValue = Number.parseInt(match[1] ?? "", 10);
  const minute = Number.parseInt(match[2] ?? "0", 10);
  const meridiem = (match[3] ?? "").toLowerCase();
  if (!Number.isInteger(hourValue)) return null;
  if (meridiem ? hourValue < 1 || hourValue > 12 : hourValue < 0 || hourValue > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

  let hour = meridiem ? hourValue % 12 : hourValue;
  if (meridiem === "p") hour += 12;

  const timeZone = (match[4] ?? match[5])?.trim();
  if (!timeZone) {
    const retryAt = new Date(now);
    retryAt.setUTCHours(hour, minute, 0, 0);
    if (retryAt.getTime() <= now.getTime()) retryAt.setUTCDate(retryAt.getUTCDate() + 1);
    return retryAt;
  }

  try {
    const wallClock = (date: Date) =>
      Object.fromEntries(
        new Intl.DateTimeFormat("en-US", {
          timeZone,
          hourCycle: "h23",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        })
          .formatToParts(date)
          .map((part) => [part.type, part.value]),
      );
    const nowParts = wallClock(now);
    const buildRetryAt = (dayOffset: number) => {
      const targetDay = new Date(
        Date.UTC(
          Number(nowParts.year),
          Number(nowParts.month) - 1,
          Number(nowParts.day) + dayOffset,
          hour,
          minute,
        ),
      );
      let candidate = targetDay;
      const targetMs = targetDay.getTime();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const actual = wallClock(candidate);
        const actualMs = Date.UTC(
          Number(actual.year),
          Number(actual.month) - 1,
          Number(actual.day),
          Number(actual.hour),
          Number(actual.minute),
        );
        const adjustment = targetMs - actualMs;
        if (adjustment === 0) break;
        candidate = new Date(candidate.getTime() + adjustment);
      }
      return candidate;
    };
    const today = buildRetryAt(0);
    return today.getTime() > now.getTime() ? today : buildRetryAt(1);
  } catch {
    return null;
  }
}

export function classifyHermesProviderQuota(
  input: {
    errorMessage?: string | null;
    stdout?: string | null;
    stderr?: string | null;
  },
  now = new Date(),
): HermesProviderQuotaFailure | null {
  const haystack = [input.errorMessage, input.stderr, input.stdout]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n");
  if (!haystack || !PROVIDER_QUOTA_RE.test(haystack)) return null;

  const resetAt = parseProviderQuotaResetAt(haystack, now);
  return {
    errorCode: "provider_quota",
    errorFamily: "provider_quota",
    retryNotBefore: resetAt ? resetAt.toISOString() : null,
  };
}

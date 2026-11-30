/**
 * Is the sprint's site live? (PAR-15787, plan T3.) Pure: it reads one GET of the site's root URL (or the error it threw) and
 * says live, waiting or unknown. Only the page `<title>` is read: a "coming soon" line in the body of a normal page is not a hold.
 *
 * - A new sprint (no daily run before its first check) waits on anything but a plain 2xx: a title marker, a parking-host
 *   redirect, a final 4xx/5xx or any fetch error (Peet's rule).
 * - An established ("grandfathered") sprint already did paid work: only a title marker or a parking-host redirect holds it; a
 *   status code or fetch error is "unknown" (one warning, no hold).
 */

export type LaunchGate = "off" | "observe" | "enforce";
export const LAUNCH_GATES: LaunchGate[] = ["off", "observe", "enforce"];
export const DEFAULT_LAUNCH_GATE: LaunchGate = "observe";

export type LaunchVerdict = "live" | "waiting" | "unknown";
export type LaunchKind = "ok" | "marker" | "parking" | "status" | "dns" | "refused" | "tls" | "timeout" | "redirects" | "blocked" | "error";

export interface LaunchClassification {
  verdict: LaunchVerdict;
  kind: LaunchKind;
  reason: string;
}

/** What the fetch returned (the kit's SafeFetchResult has more; these are the fields read). */
export interface LaunchResponse {
  status: number;
  url: string;
  text: string;
}

/** Title phrases a placeholder page uses (case-insensitive). */
export const TITLE_MARKERS = ["coming soon", "launching soon", "under construction", "domain for sale", "parked domain"] as const;
/** Domain parking and for-sale hosts a not-yet-used domain redirects to. */
export const PARKING_HOSTS = ["sedo.com", "dan.com", "afternic.com", "bodis.com", "parkingcrew.net"] as const;

/** The page's `<title>` text, whitespace collapsed; null when it has none. */
export function pageTitle(html: string): string | null {
  const match = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (!match) return null;
  const title = match[1]!.replace(/\s+/g, " ").trim();
  return title || null;
}

function parkingHost(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
  return PARKING_HOSTS.find((p) => host === p || host.endsWith(`.${p}`)) ?? null;
}

/** The kind of a fetch error, from its message (the host's SSRF guard, the kit's redirect follower, Node's network errors). */
export function errorKind(message: string): Exclude<LaunchKind, "ok" | "marker" | "parking" | "status"> {
  const m = message.toLowerCase();
  if (/timed? ?out|timeout|etimedout|aborted/.test(m) && !m.includes("dns lookup")) return "timeout";
  if (m.includes("too many redirects")) return "redirects";
  if (/private\/reserved|disallowed (scheme|protocol)|redirect to disallowed|blocked|not allowed/.test(m)) return "blocked";
  if (/enotfound|eai_again|dns (resolution|lookup)|getaddrinfo/.test(m)) return "dns";
  if (/econnrefused|connection refused|econnreset|socket hang up/.test(m)) return "refused";
  if (/certificate|ssl|tls|cert_|self[- ]signed/.test(m)) return "tls";
  return "error";
}

const ERROR_REASON: Record<ReturnType<typeof errorKind>, string> = {
  dns: "the site's domain does not resolve (DNS)",
  refused: "the site refused the connection",
  tls: "the site's HTTPS certificate failed",
  timeout: "the site did not answer in time",
  redirects: "the site redirects in a loop",
  blocked: "the site's address is not allowed (private address or bad scheme)",
  error: "the site could not be fetched",
};

export function classifyLaunch(input: LaunchResponse | { error: unknown }, opts: { grandfathered: boolean }): LaunchClassification {
  const hold = (kind: LaunchKind, reason: string): LaunchClassification => ({ verdict: opts.grandfathered ? "unknown" : "waiting", kind, reason });
  if ("error" in input) {
    const message = input.error instanceof Error ? input.error.message : String(input.error);
    const kind = errorKind(message);
    return hold(kind, `${ERROR_REASON[kind]}: ${message.slice(0, 200)}`);
  }
  const parked = parkingHost(input.url);
  if (parked) return { verdict: "waiting", kind: "parking", reason: `the site redirects to the domain parking host ${parked}` };
  const title = pageTitle(input.text ?? "");
  const marker = title ? TITLE_MARKERS.find((m) => title.toLowerCase().includes(m)) : undefined;
  if (marker) return { verdict: "waiting", kind: "marker", reason: `the home page title says "${title!.slice(0, 120)}"` };
  if (input.status >= 400) return hold("status", `the home page answers HTTP ${input.status}`);
  if (input.status >= 200 && input.status < 300) return { verdict: "live", kind: "ok", reason: `the home page answers HTTP ${input.status}` };
  // A 1xx or an unfollowed 3xx is not a page.
  return hold("status", `the home page answers HTTP ${input.status}`);
}

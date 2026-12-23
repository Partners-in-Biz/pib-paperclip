/**
 * Signed picture links stop working at a time written in the link, after which the CDN answers 403. Meta (Facebook, Instagram,
 * Threads) writes it as `oe` (Unix seconds, hex), TikTok as `x-expires` (Unix seconds, decimal).
 */
export function avatarExpiresAt(url: string | null | undefined): number | null {
  if (!url) return null;
  try {
    const { hostname, searchParams } = new URL(url);
    if (/(^|\.)(fbcdn\.net|cdninstagram\.com)$/i.test(hostname)) {
      const oe = searchParams.get("oe");
      return oe && /^[0-9a-f]+$/i.test(oe) ? parseInt(oe, 16) * 1000 : null;
    }
    // TikTok has regional hosts too (tiktokcdn-eu.com, tiktokcdn-us.com).
    if (/(^|\.)tiktokcdn(-[a-z]+)?\.com$/i.test(hostname)) {
      const expires = searchParams.get("x-expires");
      return expires && /^\d+$/.test(expires) ? Number(expires) * 1000 : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** The link, or null once its signature has run out (the page then shows the platform's logo without asking for it). */
export function liveAvatarUrl(url: string | null | undefined, now = Date.now()): string | null {
  const expires = avatarExpiresAt(url);
  return url && (expires === null || expires > now) ? url : null;
}

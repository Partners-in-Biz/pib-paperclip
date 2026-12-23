/**
 * Meta (Facebook, Instagram, Threads) picture links are signed: the `oe` parameter is the Unix time (hex) they stop working, after
 * which the CDN answers 403.
 */
export function avatarExpiresAt(url: string | null | undefined): number | null {
  if (!url) return null;
  try {
    const { hostname, searchParams } = new URL(url);
    if (!/(^|\.)(fbcdn\.net|cdninstagram\.com)$/i.test(hostname)) return null;
    const oe = searchParams.get("oe");
    return oe && /^[0-9a-f]+$/i.test(oe) ? parseInt(oe, 16) * 1000 : null;
  } catch {
    return null;
  }
}

/** The link, or null once its signature has run out (the page then shows the platform's logo without asking for it). */
export function liveAvatarUrl(url: string | null | undefined, now = Date.now()): string | null {
  const expires = avatarExpiresAt(url);
  return url && (expires === null || expires > now) ? url : null;
}

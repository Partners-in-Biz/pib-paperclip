import { PLANNING_CANVAS_LIMITS } from "./types/planning-canvas.js";

/**
 * Web link node rules (plan PAR-14389 C.5).
 *
 * The stored `url` rule is enforced by the shared validator for every writer
 * (people, agents, the ops route). Provider parsers validate known embed
 * providers and return bare ids so renderers rebuild embed frame URLs on every
 * render rather than storing frame URLs.
 */

// Whitespace and control characters: `new URL` would silently drop or trim them.
const UNSAFE_URL_CHARS = /[\u0000-\u0020\u007f-\u009f\u2028\u2029]/;

/** Why `url` may not be stored on a web link node, or null when it may. */
export function planningCanvasWebLinkUrlProblem(url: unknown): string | null {
  if (typeof url !== "string" || url.length === 0) return "url is required";
  if (url.length > PLANNING_CANVAS_LIMITS.webLinkUrlMaxLength) return "url is too long";
  if (UNSAFE_URL_CHARS.test(url)) return "url has spaces or control characters";
  // Checked on the raw text as well as the parsed URL: `https:host` and `https:/host` parse as https too.
  if (!/^https:\/\//i.test(url)) return "url must start with https://";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "url is not a valid URL";
  }
  if (parsed.protocol !== "https:") return "url must be https";
  // An empty userinfo (`https://@host`) parses to empty username and password, so look at the raw authority too.
  if (parsed.username || parsed.password || /^https:\/\/[^/?#]*@/i.test(url)) return "url must not carry a user name or password";
  if (!parsed.hostname) return "url has no host";
  return null;
}

export function isPlanningCanvasWebLinkUrl(url: unknown): url is string {
  return planningCanvasWebLinkUrlProblem(url) === null;
}

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "www.youtube-nocookie.com"]);
const YOUTUBE_SHORT_HOST = "youtu.be";
const YOUTUBE_PATH_FORM = /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})\/?$/;
const YOUTU_BE_PATH_FORM = /^\/([A-Za-z0-9_-]{11})\/?$/;

/**
 * The 11-character YouTube video id of `url`, or null.
 *
 * Hosts: `youtube.com`, `www.youtube.com`, `m.youtube.com`,
 * `www.youtube-nocookie.com` and `youtu.be`. Forms: `/watch?v=<id>`,
 * `youtu.be/<id>`, `/shorts/<id>`, `/embed/<id>`, `/live/<id>`. The host is
 * compared exactly (no suffix or path match), the URL must pass the web link
 * rule, and any other query (`?autoplay=1&...`) is dropped: callers get the
 * bare id and build `https://www.youtube-nocookie.com/embed/<id>` themselves.
 */
export function parseYouTubeUrl(url: string): string | null {
  if (!isPlanningCanvasWebLinkUrl(url)) return null;
  const parsed = new URL(url);
  if (parsed.port !== "") return null;
  const host = parsed.hostname.toLowerCase();
  if (host === YOUTUBE_SHORT_HOST) return YOUTU_BE_PATH_FORM.exec(parsed.pathname)?.[1] ?? null;
  if (!YOUTUBE_HOSTS.has(host)) return null;
  if (parsed.pathname === "/watch" || parsed.pathname === "/watch/") {
    const ids = parsed.searchParams.getAll("v");
    return ids.length === 1 && YOUTUBE_ID.test(ids[0]!) ? ids[0]! : null;
  }
  return YOUTUBE_PATH_FORM.exec(parsed.pathname)?.[1] ?? null;
}

const YOUTUBE_START_MAX_SECONDS = 359_999;
const YOUTUBE_START_UNITS = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s)?$/i;

/**
 * Start offset in whole seconds from the `t=` or `start=` query value of a YouTube url
 * (`90`, `90s`, `1m30s`, `1h2m3s`), or null when the url is not YouTube, the value is
 * missing or invalid, or it is 0. `t` wins over `start`.
 */
export function parseYouTubeStartSeconds(url: string): number | null {
  if (parseYouTubeUrl(url) === null) return null;
  const params = new URL(url).searchParams;
  const raw = params.get("t") ?? params.get("start");
  if (raw === null) return null;
  let seconds: number;
  if (/^\d{1,6}$/.test(raw)) {
    seconds = Number(raw);
  } else {
    const m = YOUTUBE_START_UNITS.exec(raw);
    if (!m || raw === "" || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return null;
    seconds = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  }
  return seconds > 0 && seconds <= YOUTUBE_START_MAX_SECONDS ? seconds : null;
}

/** `754` -> "12:34", `3723` -> "1:02:03". */
export function formatYouTubeStart(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

const X_HOSTS = new Set(["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com", "m.twitter.com"]);
const X_STATUS_PATH_FORM = /^\/(?:i\/web|i|[A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{1,20})(?:\/(?:video|photo)\/\d{1,2})?\/?$/i;

/** Numeric X/Twitter status id of `url`, or null. */
export function parseXStatusUrl(url: string): string | null {
  if (!isPlanningCanvasWebLinkUrl(url)) return null;
  const parsed = new URL(url);
  if (parsed.port !== "") return null;
  if (!X_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  return X_STATUS_PATH_FORM.exec(parsed.pathname)?.[1] ?? null;
}

const VIMEO_HOSTS = new Set(["vimeo.com", "www.vimeo.com", "player.vimeo.com"]);
const VIMEO_PATH_FORM = /^\/(?:video\/|channels\/[^/]+\/|groups\/[^/]+\/videos\/)?(\d{1,15})\/?$/i;

/** Numeric Vimeo video id of `url`, or null. */
export function parseVimeoUrl(url: string): string | null {
  if (!isPlanningCanvasWebLinkUrl(url)) return null;
  const parsed = new URL(url);
  if (parsed.port !== "") return null;
  if (!VIMEO_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  return VIMEO_PATH_FORM.exec(parsed.pathname)?.[1] ?? null;
}

const LOOM_HOSTS = new Set(["loom.com", "www.loom.com"]);
const LOOM_PATH_FORM = /^\/(?:share|embed)\/([A-Za-z0-9]{16,40})\/?$/i;

/** Loom share/embed video id of `url`, or null. */
export function parseLoomUrl(url: string): string | null {
  if (!isPlanningCanvasWebLinkUrl(url)) return null;
  const parsed = new URL(url);
  if (parsed.port !== "") return null;
  if (!LOOM_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  return LOOM_PATH_FORM.exec(parsed.pathname)?.[1] ?? null;
}

const TIKTOK_HOSTS = new Set(["tiktok.com", "www.tiktok.com", "m.tiktok.com"]);
const TIKTOK_PATH_FORM = /^\/(?:@[^/]+\/video|v|embed\/v2)\/(\d{1,25})\/?$/i;

/** Numeric TikTok video id of `url`, or null. */
export function parseTikTokUrl(url: string): string | null {
  if (!isPlanningCanvasWebLinkUrl(url)) return null;
  const parsed = new URL(url);
  if (parsed.port !== "") return null;
  if (!TIKTOK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  return TIKTOK_PATH_FORM.exec(parsed.pathname)?.[1] ?? null;
}

const INSTAGRAM_HOSTS = new Set(["instagram.com", "www.instagram.com"]);
const INSTAGRAM_PATH_FORM = /^\/(p|reel|tv)\/([A-Za-z0-9_-]{5,40})\/?$/i;

/** Instagram post/reel/tv kind and shortcode of `url`, or null. */
export function parseInstagramUrl(url: string): { kind: "p" | "reel" | "tv"; code: string } | null {
  if (!isPlanningCanvasWebLinkUrl(url)) return null;
  const parsed = new URL(url);
  if (parsed.port !== "") return null;
  if (!INSTAGRAM_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const m = INSTAGRAM_PATH_FORM.exec(parsed.pathname);
  if (!m) return null;
  return { kind: m[1]!.toLowerCase() as "p" | "reel" | "tv", code: m[2]! };
}

const SPOTIFY_HOSTS = new Set(["open.spotify.com"]);
const SPOTIFY_PATH_FORM = /^\/(?:intl-[a-z]{2}\/)?(track|album|playlist|episode|show)\/([A-Za-z0-9]{10,40})\/?$/i;

/** Spotify content kind and id of `url`, or null. */
export function parseSpotifyUrl(url: string): { kind: "track" | "album" | "playlist" | "episode" | "show"; id: string } | null {
  if (!isPlanningCanvasWebLinkUrl(url)) return null;
  const parsed = new URL(url);
  if (parsed.port !== "") return null;
  if (!SPOTIFY_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const m = SPOTIFY_PATH_FORM.exec(parsed.pathname);
  if (!m) return null;
  return { kind: m[1]!.toLowerCase() as "track" | "album" | "playlist" | "episode" | "show", id: m[2]! };
}

const FIGMA_HOSTS = new Set(["figma.com", "www.figma.com"]);
const FIGMA_PATH_FORM = /^\/(?:file|design|proto|board|deck|slides)\/[A-Za-z0-9_-]+(?:\/.*)?$/i;

/** Validated Figma design/proto/board URL, or null. */
export function parseFigmaUrl(url: string): string | null {
  if (!isPlanningCanvasWebLinkUrl(url)) return null;
  const parsed = new URL(url);
  if (parsed.port !== "") return null;
  if (!FIGMA_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  if (!FIGMA_PATH_FORM.test(parsed.pathname)) return null;
  return parsed.toString();
}

const DIRECT_IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif)$/i;
const DIRECT_VIDEO_EXT = /\.(?:mp4|webm|mov|m4v|ogv)$/i;

/** Direct image or video URL detected from pathname extension, or null. */
export function parseDirectMediaUrl(url: string): { kind: "image" | "video"; url: string } | null {
  if (!isPlanningCanvasWebLinkUrl(url)) return null;
  const parsed = new URL(url);
  if (DIRECT_IMAGE_EXT.test(parsed.pathname)) return { kind: "image", url: parsed.toString() };
  if (DIRECT_VIDEO_EXT.test(parsed.pathname)) return { kind: "video", url: parsed.toString() };
  return null;
}

/** True when `url` matches a known rich embed provider or direct media asset. */
export function isRichEmbedWebLinkUrl(url: string): boolean {
  return (
    parseYouTubeUrl(url) !== null ||
    parseXStatusUrl(url) !== null ||
    parseVimeoUrl(url) !== null ||
    parseLoomUrl(url) !== null ||
    parseTikTokUrl(url) !== null ||
    parseInstagramUrl(url) !== null ||
    parseSpotifyUrl(url) !== null ||
    parseFigmaUrl(url) !== null ||
    parseDirectMediaUrl(url) !== null
  );
}

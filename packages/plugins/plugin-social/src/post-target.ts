/**
 * Reply and quote targets on a draft (`replyToUrl`, `quoteUrl`) and the
 * internal `note`. X supports replies and quotes; Reddit supports thread/comment replies (`replyToUrl`).
 */
import { SocialError } from "./domain.js";

/** A string param, trimmed. Not imported from service.ts: the X provider imports this file. */
function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new SocialError(`${key} must be text`);
  return value.trim();
}

export interface TweetRef {
  id: string;
  /** The author handle from the URL, without "@". Null for /i/web/status links. */
  handle: string | null;
  /** The canonical x.com link. */
  url: string;
}

const X_HOSTS = new Set(["x.com", "twitter.com", "mobile.twitter.com", "mobile.x.com"]);

/** The tweet an x.com / twitter.com status link points at, or null when it is not one. */
export function parseTweetUrl(raw: string): TweetRef | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!X_HOSTS.has(url.hostname.toLowerCase().replace(/^www\./, ""))) return null;
  const match = /^\/(?:([A-Za-z0-9_]{1,15})|i\/web)\/status(?:es)?\/(\d{1,25})(?:\/|$)/.exec(url.pathname);
  if (!match) return null;
  const handle = match[1] ?? null;
  return { id: match[2]!, handle, url: `https://x.com/${handle ?? "i/web"}/status/${match[2]}` };
}

export interface RedditRef {
  /** Reddit fullname: `t3_<postId>` for a thread or `t1_<commentId>` for a comment. */
  thingId: string;
  subreddit: string;
  postId: string;
  commentId: string | null;
  url: string;
}

const REDDIT_HOSTS = new Set(["reddit.com", "old.reddit.com", "np.reddit.com", "m.reddit.com"]);

/** The Reddit thread or comment a reddit.com link points at, or null when it is not one. */
export function parseRedditUrl(raw: string): RedditRef | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!REDDIT_HOSTS.has(url.hostname.toLowerCase().replace(/^www\./, ""))) return null;
  const match = /^\/r\/([A-Za-z0-9_]{2,32})\/comments\/([a-z0-9]{4,16})(?:\/[^/]*\/([a-z0-9]{4,16}))?/i.exec(url.pathname);
  if (!match) return null;
  const subreddit = match[1]!;
  const postId = match[2]!.toLowerCase();
  const commentId = match[3] ? match[3].toLowerCase() : null;
  const thingId = commentId ? `t1_${commentId}` : `t3_${postId}`;
  const canonical = commentId
    ? `https://www.reddit.com/r/${subreddit}/comments/${postId}/comment/${commentId}/`
    : `https://www.reddit.com/r/${subreddit}/comments/${postId}/`;
  return { thingId, subreddit, postId, commentId, url: canonical };
}

export interface TargetSummary {
  kind: "reply" | "quote";
  /** "Replying to @handle" / "Replying in r/subreddit" / "Quoting @handle". */
  label: string;
  url: string;
}

/** What a reader (client, Reviewer) must see about a draft's reply or quote target. Never includes the internal note. Pure. */
export function summarizeTarget(post: { reply_to_url?: string | null; quote_url?: string | null }): TargetSummary | null {
  const pick = (raw: string | null | undefined, kind: "reply" | "quote", verb: string): TargetSummary | null => {
    if (!raw) return null;
    const tweet = parseTweetUrl(raw);
    if (tweet) {
      const who = tweet.handle ? `@${tweet.handle}` : "an X post";
      return { kind, label: `${verb} ${who}`, url: tweet.url };
    }
    const reddit = kind === "reply" ? parseRedditUrl(raw) : null;
    if (reddit) return { kind, label: `Replying in r/${reddit.subreddit}`, url: reddit.url };
    return { kind, label: `${verb} a post`, url: raw };
  };
  return pick(post.reply_to_url, "reply", "Replying to") ?? pick(post.quote_url, "quote", "Quoting");
}

export const MAX_NOTE_LENGTH = 500;

export interface TargetFields {
  reply_to_url?: string | null;
  quote_url?: string | null;
}

function targetParam(params: Record<string, unknown>, key: "replyToUrl" | "quoteUrl"): string | null | undefined {
  if (params[key] === undefined) return undefined;
  const value = optionalString(params, key);
  if (value == null || value === "") return null;
  const tweet = parseTweetUrl(value);
  if (tweet) return tweet.url;
  if (key === "replyToUrl") {
    const reddit = parseRedditUrl(value);
    if (reddit) return reddit.url;
    throw new SocialError("replyToUrl must be an x.com post link or a reddit.com thread/comment link.");
  }
  throw new SocialError("quoteUrl must be an x.com post link like https://x.com/<handle>/status/<id>. Only X quotes are supported.");
}

/** The reply, quote and note a create or update call sets. `undefined` = not passed (keep), `null` = cleared. */
export function targetFromParams(params: Record<string, unknown>): { replyToUrl?: string | null; quoteUrl?: string | null; note?: string | null } {
  const replyToUrl = targetParam(params, "replyToUrl");
  const quoteUrl = targetParam(params, "quoteUrl");
  if (replyToUrl && quoteUrl) throw new SocialError("A post is either a reply (replyToUrl) or a quote (quoteUrl), not both.");
  let note: string | null | undefined;
  if (params.note !== undefined) {
    note = optionalString(params, "note")?.trim() || null;
    if (note && note.length > MAX_NOTE_LENGTH) throw new SocialError(`note is at most ${MAX_NOTE_LENGTH} characters`);
  }
  return { replyToUrl, quoteUrl, note };
}

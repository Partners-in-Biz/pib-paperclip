/**
 * TikTok Content Posting API: direct post. When an admin has marked the video's
 * host as verified with TikTok, TikTok pulls the file itself (PULL_FROM_URL).
 * Otherwise (the default) the video is fetched from its public URL and PUT to
 * TikTok in chunks (FILE_UPLOAD), which needs no verified domain (r2.dev hosts
 * cannot be verified).
 * Unaudited apps can only post SELF_ONLY.
 */
import { clip } from "../../domain.js";
import { assertPublicUrl, downloadMedia, expiresAtFrom, fetchPublic, getJson, pollUntil, postForm, postJson, ProviderHttpError, PublishRejected, request, readText, str } from "../http.js";
import {
  scopesFor,
  type ExchangeResult,
  type MetricsSnapshot,
  type ProviderAccount,
  type ProviderEnv,
  type PublishOutcome,
  type PublishRequest,
  type SocialProvider,
} from "../types.js";
import { buildTikTokPostInfo, tiktokRequestProblems, type TikTokCreator } from "./tiktok-post.js";
import { count, guard, images, requireCode, videos } from "./common.js";

const API = "https://open.tiktokapis.com/v2";
export const TIKTOK_SCOPES = ["user.info.basic", "video.publish", "video.list"];
// Every field here must be covered by TIKTOK_SCOPES (open_id, display_name, avatar_url = user.info.basic).
// username needs user.info.profile and makes TikTok refuse the whole call with 401.
export const TIKTOK_USER_INFO_FIELDS = ["open_id", "display_name", "avatar_url"];

interface TikTokEnvelope<T> {
  data?: T;
  error?: { code?: string; message?: string; log_id?: string };
}

function unwrap<T>(res: TikTokEnvelope<T>, label: string): T {
  if (res.error && res.error.code && res.error.code !== "ok") {
    const retryable = ["rate_limit_exceeded", "internal_error"].includes(res.error.code);
    const status = res.error.code === "access_token_invalid" ? 401 : retryable ? 503 : 400;
    throw new ProviderHttpError(status, JSON.stringify({ error: { message: `${res.error.code}: ${res.error.message ?? ""}`.trim() } }), label);
  }
  return (res.data ?? {}) as T;
}

async function userInfo(accessToken: string) {
  return unwrap(await getJson<TikTokEnvelope<{ user?: { open_id?: string; display_name?: string; avatar_url?: string } }>>(
    `${API}/user/info/?fields=${TIKTOK_USER_INFO_FIELDS.join(",")}`,
    { Authorization: `Bearer ${accessToken}` },
    "TikTok profile",
  ), "TikTok profile");
}

interface PublishStatus {
  status?: string;
  fail_reason?: string;
  publicaly_available_post_id?: Array<string | number>;
}

const TIKTOK_JSON = { "Content-Type": "application/json; charset=UTF-8" };

const MB = 1_048_576;
const MIN_CHUNK = 5 * MB;
const DEFAULT_CHUNK = 10 * MB;
const MAX_CHUNK = 64 * MB;
const MAX_TOTAL = 4096 * MB;
const MAX_BUFFERED = 512 * MB;

/**
 * TikTok chunk rules: a file under 5 MB goes as one chunk; otherwise chunks are
 * 5-64 MB and the last chunk absorbs the remainder (up to 128 MB), so the count
 * is floor(size / chunk_size).
 */
export function tiktokChunkPlan(size: number): { chunkSize: number; totalChunks: number } {
  if (!Number.isFinite(size) || size <= 0) throw new PublishRejected("TikTok video is empty");
  if (size <= DEFAULT_CHUNK) return { chunkSize: size, totalChunks: 1 };
  const chunkSize = Math.min(MAX_CHUNK, Math.max(MIN_CHUNK, DEFAULT_CHUNK));
  return { chunkSize, totalChunks: Math.floor(size / chunkSize) };
}

/** Yield the body as the exact chunks TikTok expects (last one carries the remainder). */
async function* chunked(body: ReadableStream<Uint8Array>, size: number, plan: { chunkSize: number; totalChunks: number }): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let pending: Uint8Array[] = [];
  let have = 0;
  let sent = 0;
  const take = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    let off = 0;
    while (off < n) {
      const head = pending[0]!;
      const need = n - off;
      if (head.byteLength <= need) { out.set(head, off); off += head.byteLength; pending.shift(); }
      else { out.set(head.subarray(0, need), off); pending[0] = head.subarray(need); off += need; }
    }
    have -= n;
    return out;
  };
  try {
    for (let i = 0; i < plan.totalChunks; i += 1) {
      const last = i === plan.totalChunks - 1;
      const target = last ? size - sent : plan.chunkSize;
      while (have < target) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`TikTok source video ended early (${sent + have} of ${size} bytes)`);
        pending.push(value);
        have += value.byteLength;
      }
      const piece = take(target);
      sent += target;
      yield piece;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Map a friendly privacy value onto the options this creator allows. */
export function chooseTikTokPrivacy(requested: string | undefined, options: string[]): string {
  const aliases: Record<string, string> = {
    public: "PUBLIC_TO_EVERYONE",
    everyone: "PUBLIC_TO_EVERYONE",
    friends: "MUTUAL_FOLLOW_FRIENDS",
    followers: "FOLLOWER_OF_CREATOR",
    private: "SELF_ONLY",
    self: "SELF_ONLY",
  };
  const wanted = requested ? aliases[requested.toLowerCase()] ?? requested.toUpperCase() : "SELF_ONLY";
  if (options.length === 0) return wanted;
  if (options.includes(wanted)) return wanted;
  if (requested) throw new PublishRejected(`TikTok does not allow privacy ${wanted} for this account. Allowed: ${options.join(", ")}`);
  return options.includes("SELF_ONLY") ? "SELF_ONLY" : options[0]!;
}

/** Who is posting and what they may choose: shown in the composer and checked again at publish. */
export async function tiktokCreatorInfo(account: ProviderAccount): Promise<TikTokCreator> {
  const auth = { Authorization: `Bearer ${account.token.accessToken}`, ...TIKTOK_JSON };
  return unwrap(await postJson<TikTokEnvelope<TikTokCreator>>(`${API}/post/publish/creator_info/query/`, {}, auth, "TikTok creator info"), "TikTok creator info");
}

interface TikTokInit {
  publish_id?: string;
  upload_url?: string;
}

async function initPublish(auth: Record<string, string>, postInfo: unknown, sourceInfo: Record<string, unknown>): Promise<TikTokInit> {
  return unwrap(await postJson<TikTokEnvelope<TikTokInit>>(`${API}/post/publish/video/init/`, { post_info: postInfo, source_info: sourceInfo }, auth, "TikTok publish init"), "TikTok publish init");
}

/**
 * True when TikTok may pull this video itself: an https URL on a host an admin
 * marked as verified, that answers without a redirect (TikTok follows none).
 */
async function canPullFrom(url: string, verifiedHosts: string[] | undefined): Promise<boolean> {
  if (!verifiedHosts?.length) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.port || !verifiedHosts.includes(parsed.hostname)) return false;
  await assertPublicUrl(url, "Video URL");
  const res = await request(url, { method: "HEAD", redirect: "manual" });
  // A redirect or an error: FILE_UPLOAD follows the first and reports the second.
  return res.ok;
}

/** With PULL_FROM_URL the init call itself starts the post, so an unclear answer is never retried. */
function unconfirmedPull(reason: string): PublishOutcome {
  return { ok: false, retryable: false, error: `TikTok did not confirm the post (not retried, it could post twice; check the TikTok account first): ${reason}` };
}

/** FILE_UPLOAD: returns the publish id, or the outcome when the upload failed after it existed. */
async function uploadFile(auth: Record<string, string>, postInfo: unknown, video: PublishRequest["media"][number]): Promise<string | PublishOutcome> {
  const source = await fetchPublic(video.url, { label: "Video URL", timeoutMs: 3_600_000 });
  const mime = (source.headers.get("content-type") ?? video.mime ?? "video/mp4").split(";")[0]!.trim() || "video/mp4";
  let size = Number(source.headers.get("content-length") ?? "0");
  let stream: ReadableStream<Uint8Array> | null = source.body;
  if (!size || !stream) {
    // No length header: buffer (capped) so init can declare video_size.
    await source.body?.cancel().catch(() => undefined);
    const media = await downloadMedia(video.url, { maxBytes: MAX_BUFFERED, label: "Video URL", fallbackMime: mime });
    size = media.size;
    stream = new Response(media.bytes).body;
  }
  if (size > MAX_TOTAL) throw new PublishRejected("TikTok video is larger than 4 GB");
  const plan = tiktokChunkPlan(size);
  const init = await initPublish(auth, postInfo, { source: "FILE_UPLOAD", video_size: size, chunk_size: plan.chunkSize, total_chunk_count: plan.totalChunks });
  const publishId = init.publish_id;
  if (!publishId) throw new Error("TikTok did not return a publish id");
  if (!init.upload_url || !stream) throw new Error("TikTok did not return an upload URL");
  // The publish id exists now: every failure from here on is non-retryable (a retry would post twice).
  try {
    let start = 0;
    for await (const piece of chunked(stream, size, plan)) {
      const end = start + piece.byteLength - 1;
      const res = await request(init.upload_url, {
        method: "PUT",
        headers: { "Content-Type": mime, "Content-Length": String(piece.byteLength), "Content-Range": `bytes ${start}-${end}/${size}` },
        body: piece as unknown as BodyInit,
        timeoutMs: 600_000,
      });
      // 201 for the final chunk, 206 for the others.
      if (res.status !== 201 && res.status !== 206 && res.status !== 200) {
        throw new Error(`TikTok upload failed (${res.status}) ${(await readText(res)).slice(0, 200)}`.trim());
      }
      await res.body?.cancel().catch(() => undefined);
      start = end + 1;
    }
  } catch (err) {
    return { ok: false, retryable: false, error: `TikTok upload failed after init (not retried, it could post twice): ${err instanceof Error ? err.message : String(err)}` };
  }
  return publishId;
}

async function tiktokPublish(env: ProviderEnv, account: ProviderAccount, req: PublishRequest): Promise<PublishOutcome> {
  const auth = { Authorization: `Bearer ${account.token.accessToken}`, ...TIKTOK_JSON };
  const vids = videos(req.media);
  if (vids.length !== 1 || images(req.media).length) throw new PublishRejected("TikTok needs exactly one video");
  const creator = await tiktokCreatorInfo(account);
  const video = vids[0]!;
  if (creator.max_video_post_duration_sec && video.durationS && video.durationS > creator.max_video_post_duration_sec) {
    throw new PublishRejected(`This TikTok account allows videos up to ${creator.max_video_post_duration_sec}s`);
  }
  // TikTok's guidelines: no default privacy. The person (or agent) must have chosen one.
  const problems = tiktokRequestProblems(req);
  if (problems.length) throw new PublishRejected(problems.join(". "));
  const privacy = chooseTikTokPrivacy(req.privacy, creator.privacy_level_options ?? []);
  if (req.tiktok?.brandContent && privacy === "SELF_ONLY") throw new PublishRejected("Branded content cannot be private (Only me)");
  const postInfo = buildTikTokPostInfo({
    title: clip(req.title ? `${req.title}\n\n${req.text}` : req.text, 2200),
    privacy,
    options: req.tiktok,
    creator,
  });
  let publishId: string;
  if (await canPullFrom(video.url, env.app.verifiedMediaHosts)) {
    let init: TikTokInit;
    try {
      init = await initPublish(auth, postInfo, { source: "PULL_FROM_URL", video_url: video.url });
    } catch (err) {
      // A clear refusal (4xx) created nothing and is handled as usual. Anything else may have reached TikTok.
      if (err instanceof ProviderHttpError && err.status >= 400 && err.status < 500 && err.status !== 408) throw err;
      return unconfirmedPull(err instanceof Error ? err.message : String(err));
    }
    if (!init.publish_id) return unconfirmedPull("TikTok did not return a publish id");
    publishId = init.publish_id;
  } else {
    const uploaded = await uploadFile(auth, postInfo, video);
    if (typeof uploaded !== "string") return uploaded;
    publishId = uploaded;
  }
  let status: PublishStatus = {};
  try {
    status = await pollUntil<PublishStatus>(async () => {
      const s = unwrap(await postJson<TikTokEnvelope<PublishStatus>>(`${API}/post/publish/status/fetch/`, { publish_id: publishId }, auth, "TikTok publish status"), "TikTok publish status");
      if (s.status === "PUBLISH_COMPLETE" || s.status === "FAILED" || s.status === "SEND_TO_USER_INBOX") return { done: true, value: s };
      return { done: false };
    }, { intervalMs: 5_000, timeoutMs: 120_000, label: "TikTok processing" });
  } catch {
    return {
      ok: true,
      externalId: publishId,
      url: account.handle ? `https://www.tiktok.com/@${account.handle}` : undefined,
      detail: { publishId, state: "processing", privacy },
    };
  }
  if (status.status === "FAILED") return { ok: false, retryable: false, error: `TikTok rejected the video: ${status.fail_reason ?? "unknown reason"}` };
  const postId = status.publicaly_available_post_id?.[0];
  const handle = account.handle ?? str(creator.creator_username);
  return {
    ok: true,
    externalId: postId ? String(postId) : publishId,
    url: postId && handle ? `https://www.tiktok.com/@${handle}/video/${postId}` : handle ? `https://www.tiktok.com/@${handle}` : undefined,
    detail: { publishId, state: status.status, privacy },
  };
}

export const tiktokProvider: SocialProvider = {
  platform: "tiktok",
  refreshKind: "refresh_token",
  defaultScopes: () => TIKTOK_SCOPES,
  authorize(env, state) {
    const qs = new URLSearchParams({
      client_key: env.app.clientId,
      scope: scopesFor(tiktokProvider, env).join(","),
      response_type: "code",
      redirect_uri: env.redirectUri,
      state,
      // Always show TikTok's consent page, and let the user pick another TikTok account.
      disable_auto_auth: "1",
    });
    return { url: `https://www.tiktok.com/v2/auth/authorize/?${qs.toString()}` };
  },
  async exchange(env, params): Promise<ExchangeResult> {
    const code = requireCode(params, "TikTok");
    const data = await postForm<{
      access_token?: string; refresh_token?: string; expires_in?: number; refresh_expires_in?: number; open_id?: string; scope?: string;
      error?: string; error_description?: string;
    }>(`${API}/oauth/token/`, {
      client_key: env.app.clientId,
      client_secret: env.app.clientSecret ?? "",
      code,
      grant_type: "authorization_code",
      redirect_uri: env.redirectUri,
    }, {}, "TikTok code exchange");
    if (!data.access_token) throw new Error(data.error_description ?? data.error ?? "TikTok did not return an access token");
    const info = await userInfo(data.access_token);
    const openId = info.user?.open_id ?? data.open_id;
    if (!openId) throw new Error("TikTok did not return the account id");
    const scopes = data.scope ? data.scope.split(/[\s,]+/).filter(Boolean) : scopesFor(tiktokProvider, env);
    const expiresAt = expiresAtFrom(data.expires_in);
    return {
      candidates: [{
        key: `tiktok:${openId}`,
        platform: "tiktok",
        kind: "profile",
        externalId: openId,
        displayName: info.user?.display_name ?? "TikTok",
        // username needs user.info.profile, which we do not request: no handle.
        handle: null,
        avatarUrl: info.user?.avatar_url ?? null,
        token: { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt, refreshExpiresAt: expiresAtFrom(data.refresh_expires_in), scopes },
        expiresAt,
        scopes,
        meta: {},
      }],
    };
  },
  async refresh(env, account) {
    if (!account.token.refreshToken) throw new Error("No TikTok refresh token stored; reconnect the account");
    const data = await postForm<{ access_token?: string; refresh_token?: string; expires_in?: number; refresh_expires_in?: number; error_description?: string }>(`${API}/oauth/token/`, {
      client_key: env.app.clientId,
      client_secret: env.app.clientSecret ?? "",
      grant_type: "refresh_token",
      refresh_token: account.token.refreshToken,
    }, {}, "TikTok token refresh");
    if (!data.access_token) throw new Error(data.error_description ?? "TikTok did not return a refreshed token");
    const expiresAt = expiresAtFrom(data.expires_in);
    return {
      token: {
        ...account.token,
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? account.token.refreshToken,
        expiresAt,
        refreshExpiresAt: expiresAtFrom(data.refresh_expires_in) ?? account.token.refreshExpiresAt ?? null,
      },
      expiresAt,
    };
  },
  async avatar(_env, account) {
    return (await userInfo(account.token.accessToken)).user?.avatar_url ?? null;
  },
  publish: (env, account, req) => guard(() => tiktokPublish(env, account, req)),
  async metrics(_env, account, externalId): Promise<MetricsSnapshot | null> {
    const auth = { Authorization: `Bearer ${account.token.accessToken}`, ...TIKTOK_JSON };
    let videoId = externalId;
    let url: string | undefined;
    if (!/^\d+$/.test(videoId)) {
      // Still a publish id: ask TikTok whether the public post id is known yet.
      const s = unwrap(await postJson<TikTokEnvelope<{ publicaly_available_post_id?: Array<string | number> }>>(`${API}/post/publish/status/fetch/`, { publish_id: externalId }, auth, "TikTok publish status"), "TikTok publish status");
      const id = s.publicaly_available_post_id?.[0];
      if (!id) return null;
      videoId = String(id);
      url = account.handle ? `https://www.tiktok.com/@${account.handle}/video/${videoId}` : undefined;
    }
    const data = unwrap(await postJson<TikTokEnvelope<{ videos?: Array<{ id?: string; view_count?: number; like_count?: number; comment_count?: number; share_count?: number; share_url?: string }> }>>(
      `${API}/video/query/?fields=id,view_count,like_count,comment_count,share_count,share_url`,
      { filters: { video_ids: [videoId] } },
      auth,
      "TikTok metrics",
    ), "TikTok metrics");
    const v = data.videos?.[0];
    if (!v) return null;
    return {
      views: count(v.view_count),
      likes: count(v.like_count),
      comments: count(v.comment_count),
      shares: count(v.share_count),
      externalId: videoId !== externalId ? videoId : undefined,
      url: v.share_url ?? url,
      raw: { video: v },
    };
  },
};

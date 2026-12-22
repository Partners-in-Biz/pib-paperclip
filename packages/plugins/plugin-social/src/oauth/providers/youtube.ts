/**
 * YouTube Data API v3: resumable upload streamed straight from the media URL
 * (no buffering), privacy from the post override (default public). The video is
 * read back after the upload, because Google can keep it private (it does for
 * apps it has not verified) while the upload itself succeeds.
 */
import { clip } from "../../domain.js";
import {
  expiresAtFrom,
  fetchPublic,
  getJson,
  postForm,
  postJson,
  ProviderHttpError,
  PublishRejected,
  readJson,
  readText,
  request,
} from "../http.js";
import {
  scopesFor,
  type ExchangeResult,
  type InboxCandidate,
  type MetricsSnapshot,
  type PrivacyChange,
  type ProviderAccount,
  type ProviderEnv,
  type PublishOutcome,
  type PublishRequest,
  type SocialProvider,
  type VideoPrivacy,
} from "../types.js";
import { bestEffort, count, guard, images, perPostInbox, requireCode, videos } from "./common.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/youtube/v3";
export const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.force-ssl",
];

function privacyOf(value: string | undefined): "private" | "unlisted" | "public" {
  const v = (value?.trim() || "public").toLowerCase();
  if (v === "public" || v === "unlisted" || v === "private") return v;
  throw new PublishRejected("YouTube privacy must be private, unlisted or public");
}

type VideoStatus = Record<string, unknown> & { privacyStatus?: string };

/** `status` of up to 50 videos by id. A video YouTube no longer returns (deleted, not ours) is absent. */
async function readStatuses(token: string, ids: string[]): Promise<Map<string, VideoStatus>> {
  const data = await getJson<{ items?: Array<{ id: string; status?: VideoStatus }> }>(
    `${API}/videos?part=status&id=${ids.map(encodeURIComponent).join(",")}`,
    { Authorization: `Bearer ${token}` },
    "YouTube video status",
  );
  return new Map((data.items ?? []).flatMap((item) => (item.status ? [[item.id, item.status] as const] : [])));
}

const NOT_RETURNED = "YouTube did not return this video";

async function privacyStatuses(token: string, ids: string[]): Promise<Map<string, VideoPrivacy>> {
  const found = await readStatuses(token, ids);
  return new Map(ids.map((id) => {
    const privacy = found.get(id)?.privacyStatus;
    return [id, privacy ? { privacy } : { error: NOT_RETURNED }] as const;
  }));
}

/** The fields `videos.update?part=status` accepts. It clears any of them left out, so the current ones are sent back. */
const WRITABLE_STATUS = ["embeddable", "license", "publicStatsViewable", "selfDeclaredMadeForKids", "containsSyntheticMedia", "publishAt"];

async function setPrivacy(token: string, videoId: string, privacy: string): Promise<PrivacyChange> {
  const wanted = privacyOf(privacy);
  const current = (await readStatuses(token, [videoId])).get(videoId);
  if (!current) throw new PublishRejected(NOT_RETURNED);
  const status: VideoStatus = { privacyStatus: wanted };
  for (const key of WRITABLE_STATUS) if (current[key] !== undefined) status[key] = current[key];
  if (status.selfDeclaredMadeForKids === undefined && typeof current.madeForKids === "boolean") status.selfDeclaredMadeForKids = current.madeForKids;
  // A scheduled release time is only valid on a private video.
  if (wanted !== "private") delete status.publishAt;
  const change = await bestEffort(async () => {
    const res = await request(`${API}/videos?part=status`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ id: videoId, status }),
    });
    if (!res.ok) throw new ProviderHttpError(res.status, await readText(res), "YouTube visibility change");
  });
  // Read back whether or not the change was accepted: the report is what YouTube holds now.
  const read = await bestEffort(() => privacyStatuses(token, [videoId]));
  const after = read.value?.get(videoId);
  return {
    ...(after?.privacy ? { actual: after.privacy } : { readError: after?.error ?? read.error ?? NOT_RETURNED }),
    ...(change.error ? { error: change.error } : {}),
  };
}

async function youtubePublish(_env: ProviderEnv, account: ProviderAccount, req: PublishRequest): Promise<PublishOutcome> {
  const vids = videos(req.media);
  if (vids.length !== 1 || images(req.media).length) throw new PublishRejected("YouTube needs exactly one video");
  const video = vids[0]!;
  const token = account.token.accessToken;
  const source = await fetchPublic(video.url, { label: "Video URL", timeoutMs: 3_600_000 });
  const length = source.headers.get("content-length");
  const mime = (source.headers.get("content-type") ?? video.mime ?? "video/mp4").split(";")[0]!;
  const title = clip((req.title ?? req.text.split("\n")[0] ?? "").trim() || "Untitled", 100);
  const init = await request("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": mime,
      ...(length ? { "X-Upload-Content-Length": length } : {}),
    },
    body: JSON.stringify({
      snippet: { title, description: clip(req.text, 5000), categoryId: "22" },
      status: { privacyStatus: privacyOf(req.privacy), selfDeclaredMadeForKids: false },
    }),
  });
  if (!init.ok) {
    await source.body?.cancel().catch(() => undefined);
    throw new ProviderHttpError(init.status, await readText(init), "YouTube upload init");
  }
  const uploadUrl = init.headers.get("location");
  if (!uploadUrl || !source.body) throw new Error("YouTube did not return an upload URL");
  const put = await request(uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": mime, ...(length ? { "Content-Length": length } : {}) },
    body: source.body,
    duplex: "half",
    timeoutMs: 3_600_000,
  } as RequestInit & { duplex: "half"; timeoutMs: number });
  const created = await readJson<{ id?: string }>(put, "YouTube upload");
  if (!created.id) throw new Error("YouTube did not return a video id");
  const detail: Record<string, unknown> = { privacy: privacyOf(req.privacy) };
  // The video exists from here on: a failed read-back is recorded, never thrown, so nothing uploads it again.
  const read = await bestEffort(() => privacyStatuses(token, [created.id!]));
  const seen = read.value?.get(created.id);
  detail.privacyCheckedAt = new Date().toISOString();
  if (seen?.privacy) detail.actualPrivacy = seen.privacy;
  else detail.privacyError = seen?.error ?? read.error ?? NOT_RETURNED;
  if (req.firstComment) {
    const comment = await bestEffort(() => postJson<{ id?: string }>(`${API}/commentThreads?part=snippet`, {
      snippet: { videoId: created.id, topLevelComment: { snippet: { textOriginal: clip(req.firstComment!, 10000) } } },
    }, { Authorization: `Bearer ${token}` }, "YouTube first comment"));
    if (comment.value?.id) detail.firstCommentId = comment.value.id;
    if (comment.error) detail.firstCommentError = comment.error;
  }
  return { ok: true, externalId: created.id, url: `https://www.youtube.com/watch?v=${created.id}`, detail };
}

export const youtubeProvider: SocialProvider = {
  platform: "youtube",
  refreshKind: "refresh_token",
  defaultScopes: () => YOUTUBE_SCOPES,
  authorize(env, state) {
    const qs = new URLSearchParams({
      response_type: "code",
      client_id: env.app.clientId,
      redirect_uri: env.redirectUri,
      scope: scopesFor(youtubeProvider, env).join(" "),
      access_type: "offline",
      prompt: "consent",
      // No include_granted_scopes: every PiB Google connection shares one OAuth client, so it would pull other
      // connections' scopes (YouTube, Drive, Gmail) into this request, and Google refuses YouTube mixed with others.
      state,
    });
    return { url: `https://accounts.google.com/o/oauth2/v2/auth?${qs.toString()}` };
  },
  async exchange(env, params): Promise<ExchangeResult> {
    const code = requireCode(params, "Google");
    const data = await postForm<{ access_token?: string; refresh_token?: string; expires_in?: number; scope?: string }>(TOKEN_URL, {
      client_id: env.app.clientId,
      client_secret: env.app.clientSecret ?? "",
      code,
      grant_type: "authorization_code",
      redirect_uri: env.redirectUri,
    }, {}, "Google code exchange");
    if (!data.access_token) throw new Error("Google did not return an access token");
    const channels = await getJson<{ items?: Array<{ id: string; snippet?: { title?: string; customUrl?: string; thumbnails?: Record<string, { url?: string }> } }> }>(
      `${API}/channels?part=snippet&mine=true&maxResults=50`,
      { Authorization: `Bearer ${data.access_token}` },
      "YouTube channels",
    );
    const items = channels.items ?? [];
    if (items.length === 0) throw new Error("This Google account has no YouTube channel. Create one, then connect again.");
    const scopes = data.scope ? data.scope.split(/\s+/).filter(Boolean) : scopesFor(youtubeProvider, env);
    const expiresAt = expiresAtFrom(data.expires_in);
    return {
      candidates: items.map((ch) => ({
        key: `channel:${ch.id}`,
        platform: "youtube" as const,
        kind: "channel",
        externalId: ch.id,
        displayName: ch.snippet?.title ?? "YouTube channel",
        handle: ch.snippet?.customUrl ?? null,
        avatarUrl: ch.snippet?.thumbnails?.default?.url ?? null,
        token: { accessToken: data.access_token!, refreshToken: data.refresh_token, expiresAt, scopes },
        expiresAt,
        scopes,
        meta: { channelId: ch.id },
      })),
    };
  },
  async refresh(env, account) {
    if (!account.token.refreshToken) throw new Error("No Google refresh token stored; reconnect the account");
    const data = await postForm<{ access_token?: string; refresh_token?: string; expires_in?: number }>(TOKEN_URL, {
      client_id: env.app.clientId,
      client_secret: env.app.clientSecret ?? "",
      refresh_token: account.token.refreshToken,
      grant_type: "refresh_token",
    }, {}, "Google token refresh");
    if (!data.access_token) throw new Error("Google did not return a refreshed token");
    const expiresAt = expiresAtFrom(data.expires_in);
    return { token: { ...account.token, accessToken: data.access_token, refreshToken: data.refresh_token ?? account.token.refreshToken, expiresAt }, expiresAt };
  },
  publish: (env, account, req) => guard(() => youtubePublish(env, account, req)),
  videoPrivacy: (_env, account, ids) => privacyStatuses(account.token.accessToken, ids),
  setVideoPrivacy: (_env, account, videoId, privacy) => setPrivacy(account.token.accessToken, videoId, privacy),
  async metrics(_env, account, externalId): Promise<MetricsSnapshot | null> {
    const data = await getJson<{ items?: Array<{ statistics?: { viewCount?: string; likeCount?: string; commentCount?: string; favoriteCount?: string } }> }>(
      `${API}/videos?part=statistics&id=${encodeURIComponent(externalId)}`,
      { Authorization: `Bearer ${account.token.accessToken}` },
      "YouTube metrics",
    );
    const s = data.items?.[0]?.statistics;
    if (!s) return null;
    return { views: count(s.viewCount), likes: count(s.likeCount), comments: count(s.commentCount), shares: 0, raw: { statistics: s } };
  },
  async inbox(_env, account, published, onSkip): Promise<InboxCandidate[]> {
    // Each video is read on its own: a private video (comments not supported), one with comments off, or a
    // deleted one answers 403/404 and is skipped, so it cannot hide the comments on the other videos.
    return perPostInbox(published, async (videoId) => {
      const out: InboxCandidate[] = [];
      const data = await getJson<{
        items?: Array<{ id: string; snippet?: { topLevelComment?: { id?: string; snippet?: { textDisplay?: string; textOriginal?: string; authorDisplayName?: string; authorChannelId?: { value?: string }; publishedAt?: string } } } }>;
      }>(
        `${API}/commentThreads?part=snippet&videoId=${encodeURIComponent(videoId)}&maxResults=20&order=time`,
        { Authorization: `Bearer ${account.token.accessToken}` },
        "YouTube comments",
      );
      for (const thread of data.items ?? []) {
        const c = thread.snippet?.topLevelComment?.snippet;
        if (!c || c.authorChannelId?.value === account.externalId) continue;
        out.push({
          externalId: thread.id,
          parentExternalId: videoId,
          kind: "comment",
          author: c.authorDisplayName ?? "YouTube user",
          body: c.textOriginal ?? c.textDisplay ?? "",
          permalink: `https://www.youtube.com/watch?v=${videoId}&lc=${thread.id}`,
          receivedAt: c.publishedAt ?? null,
          destinationExternalId: videoId,
        });
      }
      return out;
    }, onSkip);
  },
  reply: (_env, account, target, text) =>
    guard(async () => {
      const res = await postJson<{ id?: string }>(`${API}/comments?part=snippet`, {
        snippet: { parentId: target.externalId, textOriginal: clip(text, 10000) },
      }, { Authorization: `Bearer ${account.token.accessToken}` }, "YouTube reply");
      return { ok: true, externalId: res.id };
    }),
};

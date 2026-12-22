/** PAR-22430: YouTube is public by default, the real visibility is read back, and a private video is a problem. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDERS } from "../src/oauth/registry.js";
import type { ProviderAccount, ProviderEnv, PublishRequest } from "../src/oauth/types.js";
import { getPostDetail } from "../src/service.js";
import { PRIVATE_PROBLEM, UNCHECKED_NOTE } from "../src/visibility-state.js";
import { hasProblem, problemSummary } from "../src/ui/series.js";
import { recheckYoutubeVisibility, setYoutubeVisibility } from "../src/youtube-visibility.js";
import { account, approvalWorld, PERSON, SOCIAL_AGENT } from "./world.js";
import { bytes, fakeCtx, fastNetwork, json, jsonOf, mockFetch } from "./helpers.js";

vi.mock("../src/tokens.js", async (original) => ({
  ...(await original<object>()),
  freshAccount: vi.fn(async () => ({ externalId: "chan", meta: {}, token: { accessToken: "tok" } })),
}));
vi.mock("../src/accounts.js", async (original) => ({ ...(await original<object>()), envFor: vi.fn(async () => ({})) }));
vi.mock("../src/config.js", async (original) => ({ ...(await original<object>()), loadSocialConfig: vi.fn(async () => ({ companyId: "co", saved: true })) }));
vi.mock("../src/modules.js", async (original) => ({ ...(await original<object>()), socialOn: vi.fn(async (_ctx: unknown, companyId: string) => companyId !== "off") }));

const youtube = PROVIDERS.youtube!;
const env = {} as ProviderEnv;
const acct = { externalId: "chan", meta: {}, token: { accessToken: "tok" } } as unknown as ProviderAccount;
const request = (privacy?: string): PublishRequest => ({ text: "Title\nBody", media: [{ kind: "video", url: "https://m.example.com/v.mp4" }], privacy } as unknown as PublishRequest);

const API = "https://www.googleapis.com/youtube/v3/videos";
const statusOf = (status: Record<string, unknown>) => () => json({ items: [{ id: "vid", status }] });

function upload(readBack: () => Response) {
  return mockFetch([
    ["GET https://m.example.com/", () => bytes(8, "video/mp4")],
    ["POST https://www.googleapis.com/upload/youtube", () => new Response("", { status: 200, headers: { location: "https://www.googleapis.com/upload/session" } })],
    ["PUT https://www.googleapis.com/upload/session", () => json({ id: "vid" })],
    [`GET ${API}`, readBack],
  ]);
}

beforeEach(() => fastNetwork());
afterEach(() => vi.unstubAllGlobals());

describe("upload", () => {
  const sent = async (privacy?: string) => {
    const { calls } = upload(statusOf({ privacyStatus: "public" }));
    const out = await youtube.publish(env, acct, request(privacy));
    expect(out).toMatchObject({ ok: true });
    return (jsonOf(calls.find((c) => c.method === "POST")!).status as { privacyStatus: string }).privacyStatus;
  };

  it("sends public when privacy is blank, and keeps an explicit choice", async () => {
    expect(await sent()).toBe("public");
    expect(await sent("")).toBe("public");
    expect(await sent("private")).toBe("private");
    expect(await sent("unlisted")).toBe("unlisted");
  });

  it("stores the visibility read back beside the requested one", async () => {
    upload(statusOf({ privacyStatus: "private" }));
    const out = await youtube.publish(env, acct, request());
    expect(out).toMatchObject({ ok: true, externalId: "vid", detail: { privacy: "public", actualPrivacy: "private" } });
  });

  it("a failed read-back is still a success, so nothing uploads twice", async () => {
    const { calls } = upload(() => json({ error: { message: "backend error" } }, 500));
    const out = await youtube.publish(env, acct, request());
    expect(out).toMatchObject({ ok: true, externalId: "vid", detail: { privacy: "public" } });
    expect(out.ok && out.detail).not.toHaveProperty("actualPrivacy");
    expect(out.ok && String(out.detail!.privacyError)).toContain("500");
    expect(calls.filter((c) => c.url.includes("/upload/youtube"))).toHaveLength(1);
  });
});

const publishedRow = (result: Record<string, unknown>, id = "d1") => ({
  id, company_id: "co", post_id: "p1", account_id: "a1", status: "published", attempts: 1, external_id: "vid",
  external_url: "https://youtu.be/vid", published_at: new Date(), result,
});

describe("how a post shows it", () => {
  const detail = async (result: Record<string, unknown>) => {
    const w = approvalWorld({ accounts: [{ id: "a1", platform: "youtube" }], destinations: [publishedRow(result)] });
    return getPostDetail(w.ctx, PERSON, "p1");
  };
  const checkedAt = "2026-12-22T10:00:00.000Z";

  it("private read-back is a problem on the post and the destination", async () => {
    const post = await detail({ privacy: "public", actualPrivacy: "private", privacyCheckedAt: checkedAt });
    expect(post.problem).toBe(PRIVATE_PROBLEM);
    expect(post.destinations[0]).toMatchObject({ problem: PRIVATE_PROBLEM, visibility: { requested: "public", actual: "private" } });
  });

  it("an unread video says so without claiming a problem; public is neither", async () => {
    const unread = await detail({ privacy: "public", privacyError: "500", privacyCheckedAt: checkedAt });
    expect(unread.problem).toBeNull();
    expect(unread.destinations[0]!.note).toBe(UNCHECKED_NOTE);
    const fine = await detail({ privacy: "public", actualPrivacy: "public", privacyCheckedAt: checkedAt });
    expect(fine.destinations[0]).toMatchObject({ problem: null, note: null });
  });
});

describe("recheck of published videos", () => {
  it("records what YouTube holds, and keeps the upload untouched", async () => {
    const saved: unknown[] = [];
    const ctx = fakeCtx({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }, {
      queryResult: (sql) => (sql.includes("privacyCheckedAt") ? [publishedRow({ privacy: "private" })] : sql.includes(".accounts WHERE") ? [account("a1", { platform: "youtube" })] : []),
      executeResult: (_sql, params) => { saved.push(JSON.parse(String(params[1]))); return 1; },
    });
    const { calls } = mockFetch([[`GET ${API}`, statusOf({ privacyStatus: "private" })]]);
    expect(await recheckYoutubeVisibility(ctx, async () => undefined)).toEqual({ checked: 1, private: 1, unread: 0 });
    expect(saved[0]).toMatchObject({ actualPrivacy: "private", privacyError: null });
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });
});

describe("recheck batch", () => {
  it("videos of a switched-off company do not hold the batch for good", async () => {
    const rows = [...Array.from({ length: 200 }, (_, i) => ({ ...publishedRow({}, `off${i}`), company_id: "off" })), publishedRow({}, "due")];
    const stamped = new Set<string>();
    const ctx = fakeCtx({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }, {
      // As the query does: never-checked first, at most 200.
      queryResult: (sql) => (sql.includes("privacyCheckedAt") ? rows.filter((r) => !stamped.has(r.id)).slice(0, 200) : sql.includes(".accounts WHERE") ? [account("a1", { platform: "youtube" })] : []),
      executeResult: (_sql, params) => { stamped.add(String(params[0])); return 1; },
    });
    mockFetch([[`GET ${API}`, statusOf({ privacyStatus: "public" })]]);
    expect((await recheckYoutubeVisibility(ctx, async () => undefined)).checked).toBe(0);
    expect((await recheckYoutubeVisibility(ctx, async () => undefined)).checked).toBe(1);
  });
});

describe("Overview problem count", () => {
  const posts: Array<{ status: "published" | "failed"; problem: string | null }> = [{ status: "published", problem: PRIVATE_PROBLEM }, { status: "published", problem: null }, { status: "failed", problem: null }];

  it("counts what the Problems tab counts, and never says to retry a private video", () => {
    expect(problemSummary(posts).count).toBe(posts.filter(hasProblem).length);
    expect(problemSummary(posts)).toEqual({ count: 2, hint: "Retry failed only; 1 private on YouTube" });
    expect(problemSummary(posts.slice(0, 1))).toEqual({ count: 1, hint: "Private on YouTube; do not re-post" });
  });
});

describe("set-youtube-visibility", () => {
  const world = (extra: Parameters<typeof approvalWorld>[0] = {}) =>
    approvalWorld({ accounts: [{ id: "a1", platform: "youtube", client_kind: "company", client_ref: "c1" }], destinations: [publishedRow({ privacy: "public", actualPrivacy: "private" })], ...extra });
  const current = { privacyStatus: "private", license: "creativeCommon", embeddable: false, publicStatsViewable: false, madeForKids: true, uploadStatus: "processed", publishAt: "2027-01-01T00:00:00Z" };

  it("keeps the other status fields and returns the visibility read back", async () => {
    let reads = 0;
    const { calls } = mockFetch([
      [`GET ${API}`, () => statusOf(reads++ ? { ...current, privacyStatus: "public" } : current)()],
      [`PUT ${API}`, () => json({ id: "vid" })],
    ]);
    const out = await setYoutubeVisibility(world().ctx, PERSON, { postId: "p1", visibility: "public" });
    expect(jsonOf(calls.find((c) => c.method === "PUT")!)).toEqual({
      id: "vid",
      status: { privacyStatus: "public", license: "creativeCommon", embeddable: false, publicStatsViewable: false, selfDeclaredMadeForKids: true },
    });
    expect(out).toMatchObject({ changed: true, actual: "public", error: null, videoId: "vid" });
    expect(calls.some((c) => c.url.includes("/upload/"))).toBe(false);
  });

  it("returns Google's error and the visibility the video still has", async () => {
    mockFetch([
      [`GET ${API}`, statusOf(current)],
      [`PUT ${API}`, () => json({ error: { message: "The request is not properly authorized (forbiddenPrivacySetting)" } }, 403)],
    ]);
    const out = await setYoutubeVisibility(world().ctx, PERSON, { postId: "p1", visibility: "public" });
    expect(out).toMatchObject({ changed: false, actual: "private" });
    expect(out.error).toContain("forbiddenPrivacySetting");
  });

  it("a change that cannot be read back shows as not checked, not as the old visibility", async () => {
    let reads = 0;
    mockFetch([
      [`GET ${API}`, () => (reads++ ? json({ error: { message: "backend error" } }, 500) : statusOf(current)())],
      [`PUT ${API}`, () => json({ id: "vid" })],
    ]);
    const w = world();
    const saved: unknown[] = [];
    const execute = w.ctx.db.execute.bind(w.ctx.db);
    w.ctx.db.execute = async (sql: string, params?: unknown[]) => {
      if (sql.includes("result = result ||")) saved.push(JSON.parse(String(params![1])));
      return execute(sql, params);
    };
    await setYoutubeVisibility(w.ctx, PERSON, { postId: "p1", visibility: "public" });
    expect(saved[0]).toMatchObject({ privacy: "public", actualPrivacy: null, privacyError: expect.stringContaining("500") });
  });

  it("takes one post id, and needs the Reviewer's pass before an agent widens who can see it", async () => {
    const { calls } = mockFetch([]);
    await expect(setYoutubeVisibility(world().ctx, PERSON, { postId: ["p1", "p2"], visibility: "public" })).rejects.toThrow("postId is required");
    const gated = world({ reviewer: "rev-1", policy: { require_reviewer: true } });
    await expect(setYoutubeVisibility(gated.ctx, SOCIAL_AGENT, { postId: "p1", visibility: "public" })).rejects.toThrow("Not changed");
    expect(calls).toHaveLength(0);
  });
});

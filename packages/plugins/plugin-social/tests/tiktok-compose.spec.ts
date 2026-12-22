import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPublishRequest, validateDestination } from "../src/publish.js";
import { buildTikTokPostInfo, tiktokOptionsOf, tiktokRequestProblems } from "../src/oauth/providers/tiktok-post.js";
import { tiktokProvider } from "../src/oauth/providers/tiktok.js";
import { applyTikTokChange, consentParts, tiktokBlockers, type TikTokCreatorView } from "../src/ui/tiktok-model.js";
import { fastNetwork, json, jsonOf, mockFetch } from "./helpers.js";

const creator: TikTokCreatorView = {
  accountId: "a", nickname: "PiB", username: "pib", avatarUrl: null,
  privacyOptions: ["SELF_ONLY", "PUBLIC_TO_EVERYONE"], commentDisabled: false, duetDisabled: true, stitchDisabled: false, maxVideoDurationSec: 60,
};

describe("TikTok compose mapping", () => {
  it("reads ticked boxes from override text; everything else is off", () => {
    expect(tiktokOptionsOf({})).toEqual({ allowComment: false, allowDuet: false, allowStitch: false, brandOrganic: false, brandContent: false });
    expect(tiktokOptionsOf({ allowComment: "true", brandContent: "true" })).toMatchObject({ allowComment: true, allowDuet: false, brandContent: true });
  });

  it("post_info disables every interaction by default and when the creator has switched it off", () => {
    const base = { title: "t", privacy: "PUBLIC_TO_EVERYONE", creator: { duet_disabled: true } };
    expect(buildTikTokPostInfo({ ...base, options: undefined })).toEqual({ title: "t", privacy_level: "PUBLIC_TO_EVERYONE", disable_comment: true, disable_duet: true, disable_stitch: true });
    const on = buildTikTokPostInfo({ ...base, options: tiktokOptionsOf({ allowComment: "true", allowDuet: "true", allowStitch: "true" }) });
    expect(on).toMatchObject({ disable_comment: false, disable_duet: true, disable_stitch: false });
    expect(on).not.toHaveProperty("brand_content_toggle");
  });

  it("sends the brand toggles only when commercial content is disclosed", () => {
    const info = buildTikTokPostInfo({ title: "t", privacy: "PUBLIC_TO_EVERYONE", creator: {}, options: tiktokOptionsOf({ brandOrganic: "true" }) });
    expect(info).toMatchObject({ brand_organic_toggle: true, brand_content_toggle: false });
    const both = buildTikTokPostInfo({ title: "t", privacy: "PUBLIC_TO_EVERYONE", creator: {}, options: tiktokOptionsOf({ brandOrganic: "true", brandContent: "true" }) });
    expect(both).toMatchObject({ brand_organic_toggle: true, brand_content_toggle: true });
  });

  it("buildPublishRequest carries the options only for TikTok", () => {
    const post = { body: "hi", media: [], overrides: { tiktok: { privacy: "SELF_ONLY", allowStitch: "true" } } } as never;
    expect(buildPublishRequest(post, "tiktok").tiktok).toMatchObject({ allowStitch: true, allowComment: false });
    expect(buildPublishRequest(post, "tiktok").privacy).toBe("SELF_ONLY");
  });

  it("requires a privacy choice and blocks private branded content", () => {
    expect(tiktokRequestProblems({})).toHaveLength(1);
    expect(tiktokRequestProblems({ privacy: "SELF_ONLY", tiktok: tiktokOptionsOf({ brandContent: "true" }) })[0]).toMatch(/Branded content cannot be private/);
    expect(tiktokRequestProblems({ privacy: "PUBLIC_TO_EVERYONE", tiktok: tiktokOptionsOf({ brandContent: "true" }) })).toEqual([]);
    expect(tiktokRequestProblems({}, true)).toEqual([]);
  });

  it("validate-post flags a TikTok destination with no privacy", () => {
    const post = { body: "hi", media: [{ assetId: null, url: "https://m/c.mp4", kind: "video", mime: "video/mp4", width: 1, height: 1, durationS: 5, altText: null, bytes: null }], overrides: {} } as never;
    expect(validateDestination("tiktok", buildPublishRequest(post, "tiktok"))).toContain("TikTok needs a privacy choice: pick who can view this video");
  });
});

describe("TikTok compose step rules", () => {
  it("blocks until privacy is chosen", () => {
    expect(tiktokBlockers({ entry: undefined, commercialSwitch: false, videoDurationS: 10, creator })).toEqual(["Choose who can view this video."]);
    expect(tiktokBlockers({ entry: { privacy: "SELF_ONLY" }, commercialSwitch: false, videoDurationS: 10, creator })).toEqual([]);
  });
  it("blocks commercial switch with nothing picked, and branded content with Only me", () => {
    expect(tiktokBlockers({ entry: { privacy: "PUBLIC_TO_EVERYONE" }, commercialSwitch: true, videoDurationS: 10, creator })[0]).toBe("You need to indicate if your content promotes yourself, a third party, or both.");
    expect(tiktokBlockers({ entry: { privacy: "SELF_ONLY", brandContent: "true" }, commercialSwitch: true, videoDurationS: 10, creator })[0]).toBe("Branded content visibility cannot be set to private.");
  });
  it("blocks a video over max_video_post_duration_sec", () => {
    const out = tiktokBlockers({ entry: { privacy: "SELF_ONLY" }, commercialSwitch: false, videoDurationS: 90, creator });
    expect(out[0]).toMatch(/90s.*up to 60s/);
  });
  it("ticking Branded content clears an Only me choice; consent adds the Branded Content Policy", () => {
    expect(applyTikTokChange({ privacy: "SELF_ONLY" }, { brandContent: "true" }).privacy).toBe("");
    expect(consentParts({ privacy: "PUBLIC_TO_EVERYONE" }).branded).toBeNull();
    expect(consentParts({ brandContent: "true" }).branded).toMatch(/bc-policy/);
  });
});

describe("TikTok publish with compose options", () => {
  beforeEach(() => fastNetwork());
  afterEach(() => vi.unstubAllGlobals());
  const acct = { id: "acc", platform: "tiktok", externalId: "e", handle: "pib", displayName: "PiB", meta: {}, token: { accessToken: "tok" } } as never;
  const env = { app: { platform: "tiktok", clientId: "i", clientSecret: "s" }, redirectUri: "https://x" } as never;
  const video = { assetId: null, url: "https://media.example.com/c.mp4", kind: "video", mime: "video/mp4", width: 1, height: 1, durationS: 20, altText: null, bytes: null };
  const routes = () => mockFetch([
    ["GET https://media.example.com/c.mp4", () => new Response(new Uint8Array(1000), { headers: { "content-type": "video/mp4", "content-length": "1000" } })],
    ["POST https://open.tiktokapis.com/v2/post/publish/creator_info/query/", () => json({ data: { privacy_level_options: ["SELF_ONLY", "PUBLIC_TO_EVERYONE"], comment_disabled: false }, error: { code: "ok" } })],
    ["POST https://open.tiktokapis.com/v2/post/publish/video/init/", () => json({ data: { publish_id: "p1", upload_url: "https://upload.tiktokapis.com/u/1" }, error: { code: "ok" } })],
    ["PUT https://upload.tiktokapis.com/u/1", () => new Response(null, { status: 201 })],
    ["POST https://open.tiktokapis.com/v2/post/publish/status/fetch/", () => json({ data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: [1] }, error: { code: "ok" } })],
  ]);

  it("passes the chosen values into post_info", async () => {
    const { calls } = routes();
    const req = { text: "Clip", media: [video], privacy: "PUBLIC_TO_EVERYONE", tiktok: tiktokOptionsOf({ allowComment: "true", brandContent: "true", brandOrganic: "true" }) } as never;
    expect(await tiktokProvider.publish(env, acct, req)).toMatchObject({ ok: true });
    const init = jsonOf(calls.find((c) => c.url.endsWith("/video/init/"))!) as { post_info: Record<string, unknown> };
    expect(init.post_info).toMatchObject({ privacy_level: "PUBLIC_TO_EVERYONE", disable_comment: false, disable_duet: true, disable_stitch: true, brand_content_toggle: true, brand_organic_toggle: true });
  });

  it("refuses to post without a privacy choice or with private branded content", async () => {
    routes();
    expect(await tiktokProvider.publish(env, acct, { text: "Clip", media: [video] } as never)).toMatchObject({ ok: false });
    const out = await tiktokProvider.publish(env, acct, { text: "Clip", media: [video], privacy: "SELF_ONLY", tiktok: tiktokOptionsOf({ brandContent: "true" }) } as never);
    expect(out).toMatchObject({ ok: false });
  });
});

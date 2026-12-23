/** Signed picture links (Meta, TikTok) are renewed before they run out (PAR-23255, PAR-23311). */
import { buildKeyring } from "@partnersinbiz/pib-plugin-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publicAccount, sealToken } from "../src/accounts.js";
import { liveAvatarUrl } from "../src/avatar-url.js";
import { refreshCompanyAvatars } from "../src/avatars.js";
import type { SocialConfig } from "../src/config.js";
import { refreshTokensJob } from "../src/tokens.js";
import { fakeCtx, json, mockFetch } from "./helpers.js";
import { account } from "./world.js";

const NOW = new Date("2026-12-23T05:00:00Z");
const link = (when: string, host = "scontent.xx.fbcdn.net") => `https://${host}/p.jpg?oh=sig&oe=${(Date.parse(when) / 1000).toString(16)}`;
const DEAD = link("2026-11-07T00:00:00Z");
const FRESH = link("2027-02-01T00:00:00Z");
const tiktok = (when: string, host = "p16-common-sign.tiktokcdn.com") => `https://${host}/avt.jpeg?x-expires=${Date.parse(when) / 1000}&x-signature=sig`;
const SECRET = "a".repeat(32);
const keyring = buildKeyring({ purpose: "social", companyId: "co", secret: SECRET });
const config = { companyId: "co", keyring: async () => keyring, app: async () => ({ clientId: "id", clientSecret: "secret" }), redirectUri: () => "https://x.test/cb" } as unknown as SocialConfig;
const token_enc = sealToken({ accessToken: "tok", expiresAt: null, scopes: [] }, keyring);

afterEach(() => { vi.unstubAllGlobals(); });

describe("liveAvatarUrl", () => {
  it("drops a signed link that has run out and keeps every other one", () => {
    expect(liveAvatarUrl(DEAD, NOW.getTime())).toBeNull();
    expect(liveAvatarUrl(link("2026-10-30T00:00:00Z", "scontent.cdninstagram.com"), NOW.getTime())).toBeNull();
    expect(liveAvatarUrl(FRESH, NOW.getTime())).toBe(FRESH);
    expect(liveAvatarUrl("https://cdn.example/a.jpg?oe=1", NOW.getTime())).toBe("https://cdn.example/a.jpg?oe=1");
  });

  it("reads TikTok's x-expires (Unix seconds), on regional hosts too", () => {
    for (const host of ["p16-common-sign.tiktokcdn.com", "p16-common-sign.tiktokcdn-eu.com", "p19-common-sign.tiktokcdn-us.com"]) {
      expect(liveAvatarUrl(tiktok("2026-12-22T00:00:00Z", host), NOW.getTime())).toBeNull();
      expect(liveAvatarUrl(tiktok("2026-12-25T00:00:00Z", host), NOW.getTime())).toBe(tiktok("2026-12-25T00:00:00Z", host));
    }
  });

  it("is what the page gets", () => {
    expect(publicAccount(account("a", { platform: "facebook", avatar_url: link("2000-01-01T00:00:00Z") })).avatarUrl).toBeNull();
  });
});

describe("refreshCompanyAvatars", () => {
  const run = async (rows: ReturnType<typeof account>[]) => {
    const ctx = fakeCtx({}, { queryResult: () => rows });
    const renewed = await refreshCompanyAvatars(ctx, config, NOW);
    return { renewed, writes: ctx.fakeDb.executes.map((e) => e.params) };
  };

  it("asks each platform for a new link and saves it", async () => {
    const { calls } = mockFetch([
      [/\/page-1\?/, () => json({ picture: { data: { url: FRESH } } })],
      [/graph\.facebook\.com\/[^/]+\/ig-1\?/, () => json({ profile_picture_url: FRESH })],
      [/graph\.instagram\.com\/[^/]+\/me\?/, () => json({ profile_picture_url: FRESH })],
      [/graph\.threads\.net\/[^/]+\/me\?fields=threads_profile_picture_url/, () => json({ threads_profile_picture_url: FRESH })],
    ]);
    const { renewed, writes } = await run([
      account("fb", { platform: "facebook", external_id: "page-1", avatar_url: DEAD, token_enc, meta: { pageId: "page-1" } }),
      account("ig", { platform: "instagram", external_id: "ig-1", avatar_url: DEAD, token_enc, meta: { via: "facebook_login", apiHost: "graph.facebook.com", igUserId: "ig-1" } }),
      account("ig2", { platform: "instagram", external_id: "9", avatar_url: DEAD, token_enc, meta: { via: "instagram_login", apiHost: "graph.instagram.com" } }),
      account("th", { platform: "threads", external_id: "7", avatar_url: DEAD, token_enc }),
    ]);
    expect(renewed).toBe(4);
    expect(writes).toEqual([["fb", FRESH], ["ig", FRESH], ["ig2", FRESH], ["th", FRESH]]);
    expect(calls).toHaveLength(4);
  });

  it("asks TikTok for a new link with the account's token", async () => {
    const next = tiktok("2026-12-25T05:00:00Z");
    const { calls } = mockFetch([[/open\.tiktokapis\.com\/v2\/user\/info\/\?fields=open_id,display_name,avatar_url$/, () => json({ data: { user: { avatar_url: next } }, error: { code: "ok" } })]]);
    const { writes } = await run([account("tt", { platform: "tiktok", avatar_url: tiktok("2026-12-22T00:00:00Z"), token_enc })]);
    expect(writes).toEqual([["tt", next]]);
    expect(calls).toHaveLength(1);
  });

  it("leaves links that still have days left, and links that do not expire", async () => {
    const { calls } = mockFetch([]);
    const { renewed } = await run([
      account("fb", { platform: "facebook", avatar_url: FRESH, token_enc }),
      account("li", { avatar_url: "https://media.licdn.com/a.jpg", token_enc }),
    ]);
    expect(renewed).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("keeps the saved link and carries on when the platform refuses", async () => {
    mockFetch([
      [/\/bad\?/, () => json({ error: { message: "Invalid OAuth access token" } }, 400)],
      [/\/good\?/, () => json({ picture: { data: { url: FRESH } } })],
    ]);
    const { writes } = await run(["bad", "good"].map((id) => account(id, { platform: "facebook", external_id: id, avatar_url: DEAD, token_enc })));
    expect(writes).toEqual([["good", FRESH]]);
  });
});

describe("refresh-tokens job", () => {
  it.each([
    ["facebook", link("2000-01-01T00:00:00Z"), FRESH, /\/page-1\?fields=picture/, { picture: { data: { url: FRESH } } }],
    ["tiktok", tiktok("2000-01-01T00:00:00Z"), tiktok("2100-01-01T00:00:00Z"), /\/user\/info\//, { data: { user: { avatar_url: tiktok("2100-01-01T00:00:00Z") } } }],
  ])("renews a dead %s picture link for a company with saved settings", async (platform, dead, next, route, body) => {
    mockFetch([[route, () => json(body)]]);
    const row = account("a1", { platform, external_id: "page-1", avatar_url: dead, token_enc });
    const ctx = fakeCtx(
      {
        companies: { list: async () => [{ id: "co" }] },
        config: {
          get: async () => ({
            publicBaseUrl: "https://paperclip.partnersinbiz.online",
            encryptionKey: { type: "secret_ref", secretId: "enc" },
            platforms: { [platform]: { clientId: "id", clientSecret: { type: "secret_ref", secretId: "app" } } },
          }),
        },
        secrets: { resolve: async () => SECRET },
      },
      { queryResult: (sql) => (sql.includes("SELECT DISTINCT company_id") ? [{ company_id: "co" }] : sql.includes("avatar_url IS NOT NULL") ? [row] : []) },
    );
    await refreshTokensJob(ctx, async () => undefined);
    expect(ctx.fakeDb.executes.filter((e) => e.sql.includes("SET avatar_url")).map((e) => e.params)).toEqual([["a1", next]]);
  });
});

/**
 * The platform adapters against a scripted `fetch`: what they send (URLs, headers, bodies), how they read what comes back, what they refuse,
 * and that no token ever travels in a URL or lands in an error message. Nothing here talks to Meta or Google.
 */
import { describe, expect, it } from "vitest";
import { AdsError } from "../src/domain.js";
import { googleProvider, GOOGLE_SCOPE } from "../src/providers/google.js";
import { ProviderError, platformMessage, redactSecrets } from "../src/providers/http.js";
import { conversionOf, DEFAULT_CONVERSION_ACTIONS, metaProvider, resultOf } from "../src/providers/meta.js";
import type { ProviderApp, ProviderEnv } from "../src/providers/types.js";

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

type Reply = { status?: number; body: unknown } | ((seen: Seen) => { status?: number; body: unknown });

/** A fetch that answers from a list of [matcher, reply] pairs, in order of first match, and records every request. */
function scripted(routes: Array<[RegExp, Reply]>): { fetchImpl: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const s: Seen = { url: String(input), method: String(init?.method ?? "GET"), headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), body: init?.body as string | undefined };
    seen.push(s);
    const hit = routes.find(([re]) => re.test(`${s.method} ${s.url}`));
    if (!hit) return new Response(JSON.stringify({ error: { message: `no route for ${s.method} ${s.url}` } }), { status: 599 });
    const reply = typeof hit[1] === "function" ? hit[1](s) : hit[1];
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, seen };
}

const metaApp = (extra: Partial<ProviderApp> = {}): ProviderApp => ({ platform: "meta", clientId: "app-1", clientSecret: "meta-secret-value", ...extra });
const googleApp = (extra: Partial<ProviderApp> = {}): ProviderApp => ({ platform: "google", clientId: "g-client", clientSecret: "google-secret-value", ...extra });
const env = (app: ProviderApp, fetchImpl?: typeof fetch): ProviderEnv => ({ app, redirectUri: "https://paperclip.example.test/_plugins/uuid/ui/oauth-callback.html", ...(fetchImpl ? { fetchImpl } : {}) });
// Token-shaped values are built when the test runs, never written as literals: GitHub push protection refuses a push whose files hold something
// shaped like a Meta or Google token, even a made-up one.
const fakeToken = (prefix: string, rest: string) => [prefix, rest].join("");
const META_TOKEN = fakeToken("EAAB", "-token-never-in-a-url-0123456789abcdef");
const GOOGLE_ACCESS = fakeToken("ya29", ".access-token-0123456789");
const GOOGLE_FRESH = fakeToken("ya29", ".fresh-token-0123456789");
const token = { accessToken: META_TOKEN };
const accountRef = { externalId: "123456", currency: "ZAR", loginCustomerId: null, conversionActions: [] as string[] };

describe("Meta: reading a whole campaign back", () => {
  it("reads budgets, pixel, event, end time, status and copy, over more than one page, and an unset budget as null", async () => {
    const ad = (id: string) => ({ id, status: "PAUSED", creative: { id: `cr-${id}`, object_story_spec: { link_data: { message: `Body ${id}`, name: `Headline ${id}` } } } });
    const { fetchImpl, seen } = scripted([
      [/GET .*\/c1\/adsets\?/, { body: { data: [{ id: "s1", status: "PAUSED", daily_budget: "0", end_time: "2026-10-29T23:59:59+0200", promoted_object: { pixel_id: "77", custom_event_type: "LEAD" } }] } }],
      [/GET .*\/c1\/ads\?.*after=/, { body: { data: [ad("a2")] } }],
      [/GET .*\/c1\/ads\?/, { body: { data: [ad("a1")], paging: { cursors: { after: "next" }, next: "https://graph.facebook.com/next" } } }],
      [/GET .*\/c1\?/, { body: { id: "c1", status: "PAUSED", daily_budget: "10000" } }],
    ]);
    expect(await metaProvider.readCampaignSet!(env(metaApp(), fetchImpl), token, accountRef, "c1")).toEqual({
      campaign: { status: "PAUSED", dailyBudgetMinor: 10_000, lifetimeBudgetMinor: null },
      adSets: [{ externalId: "s1", status: "PAUSED", dailyBudgetMinor: null, lifetimeBudgetMinor: null, pixelId: "77", customEventType: "LEAD", endTime: "2026-10-29T23:59:59+0200" }],
      ads: ["a1", "a2"].map((id) => ({ externalId: id, status: "PAUSED", body: `Body ${id}`, headline: `Headline ${id}` })),
    });
    expect(seen.every((s) => s.method === "GET")).toBe(true);
  });
});

describe("Meta: the account's minimum daily budget", () => {
  const rows = { data: [{ currency: "USD", min_daily_budget_imp: 100 }, { currency: "ZAR", min_daily_budget_imp: 1600, min_daily_budget_low_freq: 64000 }] };

  it("reads the account currency's figure for ads billed by impressions, with a GET", async () => {
    const { fetchImpl, seen } = scripted([[/act_123456\/minimum_budgets/, { body: rows }]]);
    expect(await metaProvider.minimumDailyBudget!(env(metaApp(), fetchImpl), token, accountRef)).toBe(1600);
    expect(seen.map((s) => s.method)).toEqual(["GET"]);
  });

  it("throws when there is no figure for the currency, so it is never read as no minimum", async () => {
    const { fetchImpl } = scripted([[/minimum_budgets/, { body: { data: [rows.data[0]] } }]]);
    await expect(metaProvider.minimumDailyBudget!(env(metaApp(), fetchImpl), token, accountRef)).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("Meta: signing in", () => {
  it("asks for read access only unless the settings ask for the change permission", () => {
    const read = metaProvider.authorize(env(metaApp()), "state-1");
    const url = new URL(read.url);
    expect(url.origin + url.pathname).toBe("https://www.facebook.com/v25.0/dialog/oauth");
    expect(url.searchParams.get("scope")).toBe("ads_read");
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("client_id")).toBe("app-1");
    expect(url.searchParams.get("redirect_uri")).toContain("oauth-callback.html");
    expect(read.scopes).toEqual(["ads_read"]);
    const write = metaProvider.authorize(env(metaApp({ requestWrite: true })), "s");
    expect(new URL(write.url).searchParams.get("scope")).toBe("ads_read,ads_management");
    expect(new URL(metaProvider.authorize(env(metaApp({ apiVersion: "26.0" })), "s").url).pathname).toBe("/v26.0/dialog/oauth");
  });

  it("exchanges the code for a long-lived token and learns whether the change permission was granted, without the token in any URL", async () => {
    const { fetchImpl, seen } = scripted([
      [/oauth\/access_token\?.*code=abc/, { body: { access_token: "short-lived-token-0123456789" } }],
      [/oauth\/access_token\?.*fb_exchange_token=/, { body: { access_token: token.accessToken, expires_in: 5_184_000 } }],
      [/GET .*\/me\?fields=id%2Cname/, { body: { id: "u-42", name: "Pat Person" } }],
      [/GET .*\/me\/permissions/, { body: { data: [{ permission: "ads_read", status: "granted" }, { permission: "ads_management", status: "granted" }, { permission: "business_management", status: "declined" }] } }],
    ]);
    const result = await metaProvider.exchange(env(metaApp(), fetchImpl), { code: "abc" });
    expect(result).toMatchObject({ label: "Pat Person (Meta)", externalUserId: "u-42", canWrite: true, scopes: ["ads_read", "ads_management"] });
    expect(result.token.accessToken).toBe(token.accessToken);
    expect(Date.parse(result.token.expiresAt!)).toBeGreaterThan(Date.now() + 50 * 86_400_000);
    // Calls made with the token carry it in the header, never the URL.
    for (const s of seen.filter((x) => /\/me/.test(x.url))) {
      expect(s.url).not.toContain(token.accessToken);
      expect(s.headers.Authorization).toBe(`Bearer ${token.accessToken}`);
    }
    const read = scripted([
      [/access_token/, { body: { access_token: "t-0123456789abcdefgh" } }],
      [/\/me\?/, { body: { id: "u", name: "A" } }],
      [/permissions/, { body: { data: [{ permission: "ads_read", status: "granted" }] } }],
    ]);
    expect((await metaProvider.exchange(env(metaApp(), read.fetchImpl), { code: "c" })).canWrite).toBe(false);
  });

  it("refuses to continue without a code", async () => {
    await expect(metaProvider.exchange(env(metaApp()), {})).rejects.toThrow(/authorization code/);
  });
});

describe("Meta: reading", () => {
  it("lists ad accounts across pages without ever using Meta's next link (it carries the token)", async () => {
    const { fetchImpl, seen } = scripted([
      [/\/me\/adaccounts\?(?!.*after=)/, { body: { data: [{ id: "act_1", account_id: "1", name: "Acme", currency: "zar", timezone_name: "Africa/Johannesburg", account_status: 1, business: { name: "Acme Ltd" } }], paging: { cursors: { after: "CUR1" }, next: "https://graph.facebook.com/v25.0/me/adaccounts?access_token=LEAKED-TOKEN-0123456789&after=CUR1" } } }],
      [/\/me\/adaccounts\?.*after=CUR1/, { body: { data: [{ id: "act_2", account_id: "2", name: "Old", currency: "USD", account_status: 2 }] } }],
    ]);
    const accounts = await metaProvider.listAccounts(env(metaApp(), fetchImpl), token);
    expect(accounts.map((a) => [a.externalId, a.currency, a.status, a.business])).toEqual([["1", "ZAR", "active", "Acme Ltd"], ["2", "USD", "disabled", null]]);
    expect(seen).toHaveLength(2);
    expect(seen.some((s) => s.url.includes("LEAKED-TOKEN"))).toBe(false);
  });

  it("reads campaign insights one row per day and turns spend into minor units", async () => {
    const { fetchImpl, seen } = scripted([
      [/\/act_123456\/insights\?/, { body: { data: [
        { campaign_id: "c1", campaign_name: "Leads", date_start: "2026-10-14", spend: "123.45", impressions: "10000", clicks: "250", account_currency: "ZAR", actions: [{ action_type: "link_click", value: "250" }, { action_type: "lead", value: "7" }], action_values: [{ action_type: "lead", value: "700.50" }] },
        { campaign_id: "c1", campaign_name: "Leads", date_start: "not-a-date", spend: "1" },
        { campaign_id: "", date_start: "2026-10-14", spend: "1" },
      ] } }],
    ]);
    const rows = await metaProvider.insights(env(metaApp(), fetchImpl), token, accountRef, { since: "2026-10-12", until: "2026-10-14" });
    expect(rows).toEqual([{ campaignExternalId: "c1", campaignName: "Leads", day: "2026-10-14", spendMinor: 12_345, impressions: 10_000, clicks: 250, conversions: 7, valueMinor: 70_050 }]);
    const url = new URL(seen[0]!.url);
    expect(url.searchParams.get("level")).toBe("campaign");
    expect(url.searchParams.get("fields")!.split(",")).toContain("conversions");
    expect(url.searchParams.get("time_increment")).toBe("1");
    expect(JSON.parse(url.searchParams.get("time_range")!)).toEqual({ since: "2026-10-12", until: "2026-10-14" });
    expect(seen[0]!.headers.Authorization).toBe(`Bearer ${token.accessToken}`);
    expect(seen[0]!.url).not.toContain(token.accessToken);
  });

  it("an answer with more pages than we follow fails the read: a part must never pass for the whole (the sync would zero what it did not see)", async () => {
    let calls = 0;
    const endless = scripted([[/\/act_123456\/insights\?/, () => ({ body: { data: [{ campaign_id: "c1", campaign_name: "Leads", date_start: "2026-10-14", spend: "1", impressions: "1", clicks: "1", account_currency: "ZAR" }], paging: { cursors: { after: `CUR${(calls += 1)}` }, next: "https://graph.facebook.com/next" } } })]]);
    const error = await metaProvider.insights(env(metaApp(), endless.fetchImpl), token, accountRef, { since: "2026-10-12", until: "2026-10-14" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).message).toMatch(/more than 40 pages.*incomplete/);
    expect(endless.seen).toHaveLength(40);
    // The last page of a long but finite answer is still read in full.
    let n = 0;
    const finite = scripted([[/\/act_123456\/insights\?/, () => ({ body: { data: [{ campaign_id: "c1", campaign_name: "Leads", date_start: "2026-10-14", spend: "1", impressions: "1", clicks: "1", account_currency: "ZAR" }], ...((n += 1) < 40 ? { paging: { cursors: { after: `CUR${n}` }, next: "https://graph.facebook.com/next" } } : {}) } })]]);
    expect(await metaProvider.insights(env(metaApp(), finite.fetchImpl), token, accountRef, { since: "2026-10-12", until: "2026-10-14" })).toHaveLength(40);
  });

  it("counts one result type per row, never several that overlap", () => {
    const row = { actions: [{ action_type: "omni_purchase", value: "3" }, { action_type: "purchase", value: "3" }, { action_type: "offsite_conversion.fb_pixel_purchase", value: "3" }, { action_type: "lead", value: "9" }], action_values: [{ action_type: "omni_purchase", value: "300" }, { action_type: "purchase", value: "300" }] };
    expect(conversionOf(row, "ZAR", [])).toEqual({ conversions: 3, valueMinor: 30_000 });
    expect(conversionOf(row, "ZAR", ["lead"])).toEqual({ conversions: 9, valueMinor: 0 });
    expect(conversionOf({ actions: [{ action_type: "link_click", value: "5" }] }, "ZAR", [])).toEqual({ conversions: 0, valueMinor: 0 });
    expect(DEFAULT_CONVERSION_ACTIONS[0]).toBe("omni_purchase");
  });

  it("counts Schedule last, from either field, without changing rows that already count another event", () => {
    expect(DEFAULT_CONVERSION_ACTIONS.slice(-2)).toEqual(["schedule_website", "schedule_total"]);
    const scheduled = [{ action_type: "schedule_total", value: "4" }];
    expect(conversionOf({ conversions: scheduled }, "ZAR", [])).toEqual({ conversions: 4, valueMinor: 0 });
    expect(conversionOf({ actions: scheduled }, "ZAR", [])).toEqual({ conversions: 4, valueMinor: 0 });
    expect(conversionOf({ actions: [{ action_type: "lead", value: "7" }], conversions: scheduled }, "ZAR", [])).toEqual({ conversions: 7, valueMinor: 0 });
    // A key only in `conversions` never displaces one the row already had in `actions`, whatever the order says.
    expect(conversionOf({ actions: [{ action_type: "complete_registration", value: "2" }], conversions: [{ action_type: "omni_purchase", value: "9" }] }, "ZAR", []).conversions).toBe(2);
  });

  it("resultOf counts only the event asked for: first matching key, never a sum, and no mapping is not zero", () => {
    const row = {
      actions: [{ action_type: "lead", value: "9" }, { action_type: "offsite_conversion.fb_pixel_lead", value: "6" }],
      conversions: [{ action_type: "schedule_total", value: "5" }, { action_type: "schedule_website", value: "3" }],
    };
    expect(resultOf(row, "LEAD")).toBe(6);
    expect(resultOf(row, "Schedule")).toBe(3);
    expect(resultOf({ actions: [{ action_type: "schedule_total", value: "5" }] }, "SCHEDULE")).toBe(5);
    expect(resultOf({ actions: [{ action_type: "lead", value: "9" }] }, "SCHEDULE")).toBe(0);
    expect(resultOf(row, "PURCHASE")).toBe(0);
    expect(resultOf(row, "CONTACT")).toBe("no mapping");
    expect(resultOf(row, "toString")).toBe("no mapping");
  });

  it("reads ad insights one row per ad and day, asking for actions and conversions", async () => {
    const { fetchImpl, seen } = scripted([
      [/\/act_123456\/insights\?/, { body: { data: [
        { campaign_id: "c1", ad_id: "a1", date_start: "2026-10-14", spend: "12.50", impressions: "1000", clicks: "20", frequency: "1.25", account_currency: "ZAR", conversions: [{ action_type: "schedule_website", value: "2" }] },
        { campaign_id: "c1", date_start: "2026-10-14", spend: "1" },
      ] } }],
    ]);
    const rows = await metaProvider.adInsights!(env(metaApp(), fetchImpl), token, accountRef, { since: "2026-10-12", until: "2026-10-14" });
    expect(rows).toEqual([{ campaignExternalId: "c1", adExternalId: "a1", day: "2026-10-14", spendMinor: 1250, impressions: 1000, clicks: 20, frequency: 1.25, conversions: 2, raw: { conversions: [{ action_type: "schedule_website", value: "2" }] } }]);
    const url = new URL(seen[0]!.url);
    expect(url.searchParams.get("level")).toBe("ad");
    expect(url.searchParams.get("time_increment")).toBe("1");
    expect(url.searchParams.get("fields")!.split(",")).toEqual(expect.arrayContaining(["ad_id", "actions", "conversions"]));
  });

  it("reads one campaign's total over a range as one row per ad, with the range's own frequency", async () => {
    const { fetchImpl, seen } = scripted([[/\/cmp1\/insights\?/, { body: { data: [{ campaign_id: "cmp1", ad_id: "a1", date_start: "2026-10-08", date_stop: "2026-10-14", spend: "70", impressions: "9000", clicks: "90", frequency: "3.4", account_currency: "ZAR" }] } }]]);
    const rows = await metaProvider.adInsights!(env(metaApp(), fetchImpl), token, accountRef, { since: "2026-10-08", until: "2026-10-14", campaignExternalId: "cmp1", total: true });
    expect(rows).toMatchObject([{ adExternalId: "a1", day: "2026-10-08", frequency: 3.4 }]);
    const url = new URL(seen[0]!.url);
    expect(url.searchParams.has("time_increment")).toBe(false);
    expect(url.searchParams.get("time_range")).toBe(JSON.stringify({ since: "2026-10-08", until: "2026-10-14" }));
  });

  it("maps campaign status and budgets (budgets are already minor units)", async () => {
    const { fetchImpl } = scripted([[/\/act_123456\/campaigns\?/, { body: { data: [
      { id: "c1", name: "A", objective: "OUTCOME_LEADS", effective_status: "ACTIVE", daily_budget: "15000" },
      { id: "c2", name: "B", effective_status: "CAMPAIGN_PAUSED", lifetime_budget: "90000" },
      { id: "c3", name: "C", effective_status: "WITH_ISSUES" },
    ] } }]]);
    const campaigns = await metaProvider.listCampaigns(env(metaApp(), fetchImpl), token, accountRef);
    expect(campaigns.map((c) => [c.externalId, c.status, c.dailyBudgetMinor, c.lifetimeBudgetMinor])).toEqual([["c1", "active", 15_000, null], ["c2", "paused", null, 90_000], ["c3", "other", null, null]]);
  });
});

describe("Meta: changing (only ever called from an approved proposal)", () => {
  it("creates a campaign PAUSED with its budget and the special-ad-category field Meta requires", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*\/act_123456\/campaigns$/, { body: { id: "cmp-99" } }]]);
    const made = await metaProvider.createCampaign(env(metaApp(), fetchImpl), token, accountRef, { name: "Spring leads", objective: "OUTCOME_LEADS", dailyBudgetMinor: 15_000, specialAdCategories: [] });
    expect(made).toEqual({ externalId: "cmp-99", name: "Spring leads" });
    const body = new URLSearchParams(seen[0]!.body);
    expect(body.get("status")).toBe("PAUSED");
    expect(body.get("special_ad_categories")).toBe("[]");
    expect(body.get("daily_budget")).toBe("15000");
    expect(body.get("objective")).toBe("OUTCOME_LEADS");
    expect(seen[0]!.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(seen[0]!.body).not.toContain(token.accessToken);
  });

  it("sets status and refuses a budget change it cannot make, before asking Meta to change anything", async () => {
    const status = scripted([[/POST .*\/cmp-1$/, { body: { success: true } }]]);
    await metaProvider.setCampaignStatus(env(metaApp(), status.fetchImpl), token, accountRef, "cmp-1", "paused");
    expect(new URLSearchParams(status.seen[0]!.body).get("status")).toBe("PAUSED");

    const lifetime = scripted([[/GET .*\/cmp-1\?/, { body: { lifetime_budget: "100000" } }]]);
    await expect(metaProvider.setCampaignBudget(env(metaApp(), lifetime.fetchImpl), token, accountRef, "cmp-1", 20_000)).rejects.toThrow(/lifetime budget/);
    expect(lifetime.seen.every((s) => s.method === "GET")).toBe(true);

    const adset = scripted([[/GET .*\/cmp-1\?/, { body: {} }]]);
    await expect(metaProvider.setCampaignBudget(env(metaApp(), adset.fetchImpl), token, accountRef, "cmp-1", 20_000)).rejects.toBeInstanceOf(AdsError);

    const ok = scripted([[/GET .*\/cmp-1\?/, { body: { daily_budget: "10000" } }], [/POST .*\/cmp-1$/, { body: { success: true } }]]);
    await metaProvider.setCampaignBudget(env(metaApp(), ok.fetchImpl), token, accountRef, "cmp-1", 20_000);
    expect(new URLSearchParams(ok.seen[1]!.body).get("daily_budget")).toBe("20000");
  });
});

describe("Google Ads: signing in", () => {
  it("asks for the Ads scope with a refresh token (offline access, consent each time)", () => {
    const { url, scopes } = googleProvider.authorize(env(googleApp()), "st");
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(u.searchParams.get("scope")).toBe(GOOGLE_SCOPE);
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("prompt")).toBe("consent");
    expect(u.searchParams.get("state")).toBe("st");
    expect(scopes).toEqual([GOOGLE_SCOPE]);
  });

  it("keeps the refresh token, and says what to do when Google sends none", async () => {
    const ok = scripted([[/POST https:\/\/oauth2\.googleapis\.com\/token/, { body: { access_token: GOOGLE_ACCESS, refresh_token: "1//refresh-0123456789", expires_in: 3599, scope: GOOGLE_SCOPE } }]]);
    const result = await googleProvider.exchange(env(googleApp(), ok.fetchImpl), { code: "abc" });
    expect(result.token).toMatchObject({ accessToken: GOOGLE_ACCESS, refreshToken: "1//refresh-0123456789" });
    expect(new URLSearchParams(ok.seen[0]!.body)).toMatchObject({});
    expect(new URLSearchParams(ok.seen[0]!.body).get("grant_type")).toBe("authorization_code");
    const none = scripted([[/token/, { body: { access_token: GOOGLE_ACCESS, expires_in: 3599 } }]]);
    await expect(googleProvider.exchange(env(googleApp(), none.fetchImpl), { code: "abc" })).rejects.toThrow(/refresh token/);
  });

  it("refreshes an access token, and a revoked one means signing in again", async () => {
    const ok = scripted([[/token/, { body: { access_token: GOOGLE_FRESH, expires_in: 3599 } }]]);
    const fresh = await googleProvider.refresh(env(googleApp(), ok.fetchImpl), { accessToken: "old", refreshToken: "1//r" });
    expect(fresh).toMatchObject({ accessToken: GOOGLE_FRESH, refreshToken: "1//r" });
    const revoked = scripted([[/token/, { status: 400, body: { error: "invalid_grant", error_description: "Token has been expired or revoked." } }]]);
    const error = await googleProvider.refresh(env(googleApp(), revoked.fetchImpl), { accessToken: "old", refreshToken: "1//r" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).tokenInvalid).toBe(true);
  });
});

describe("Google Ads: reading", () => {
  const gToken = { accessToken: GOOGLE_ACCESS };

  it("lists the accounts a sign-in can see, with a manager's client accounts addressed through the manager", async () => {
    const { fetchImpl, seen } = scripted([
      [/GET .*customers:listAccessibleCustomers/, { body: { resourceNames: ["customers/111", "customers/222"] } }],
      [/POST .*customers\/111\/googleAds:search/, (s) => ({ body: /customer_client/.test(s.body ?? "") ? { results: [{ customerClient: { id: "333", descriptiveName: "Client A", currencyCode: "ZAR", timeZone: "Africa/Johannesburg", status: "ENABLED" } }] } : { results: [{ customer: { id: "111", descriptiveName: "Agency MCC", currencyCode: "USD", timeZone: "UTC", manager: true, status: "ENABLED" } }] } })],
      [/POST .*customers\/222\/googleAds:search/, { body: { results: [{ customer: { id: "222", descriptiveName: "Own account", currencyCode: "EUR", timeZone: "Europe/Berlin", manager: false, status: "ENABLED" } }] } }],
    ]);
    const accounts = await googleProvider.listAccounts(env(googleApp(), fetchImpl), gToken);
    expect(accounts.map((a) => [a.externalId, a.name, a.currency, a.loginCustomerId])).toEqual([["333", "Client A", "ZAR", "111"], ["222", "Own account", "EUR", null]]);
    const child = seen.find((s) => /customer_client/.test(s.body ?? ""))!;
    expect(child.headers["login-customer-id"]).toBe("111");
    expect(child.headers.Authorization).toBe(`Bearer ${gToken.accessToken}`);
    expect(seen.every((s) => !s.url.includes(gToken.accessToken))).toBe(true);
    expect(seen.every((s) => !("developer-token" in s.headers))).toBe(true);
  });

  it("sends the legacy developer token only when one is saved", async () => {
    const { fetchImpl, seen } = scripted([[/listAccessibleCustomers/, { body: { resourceNames: [] } }]]);
    await googleProvider.listAccounts(env(googleApp({ developerToken: "DEVTOKEN123456789012" }), fetchImpl), gToken);
    expect(seen[0]!.headers["developer-token"]).toBe("DEVTOKEN123456789012");
  });

  it("reads campaign metrics by day with a GAQL query for the dates and converts micros to minor units", async () => {
    const page1 = { results: [{ campaign: { id: "8", name: "Search" }, segments: { date: "2026-10-14" }, metrics: { costMicros: "123450000", impressions: "5000", clicks: "250", conversions: 7.5, conversionsValue: 700.5 } }, { campaign: { id: "x" }, segments: {}, metrics: {} }], nextPageToken: "PAGE2" };
    const page2 = { results: [{ campaign: { id: "9", name: "Brand" }, segments: { date: "2026-10-14" }, metrics: { costMicros: "5000000", impressions: "100", clicks: "10", conversions: 0, conversionsValue: 0 } }] };
    const { fetchImpl, seen } = scripted([[/POST .*customers\/123456\/googleAds:search/, (s) => ({ body: JSON.parse(s.body!).pageToken ? page2 : page1 })]]);
    const rows = await googleProvider.insights(env(googleApp(), fetchImpl), gToken, accountRef, { since: "2026-10-12", until: "2026-10-14" });
    expect(rows).toEqual([
      { campaignExternalId: "8", campaignName: "Search", day: "2026-10-14", spendMinor: 12_345, impressions: 5000, clicks: 250, conversions: 7.5, valueMinor: 70_050 },
      { campaignExternalId: "9", campaignName: "Brand", day: "2026-10-14", spendMinor: 500, impressions: 100, clicks: 10, conversions: 0, valueMinor: 0 },
    ]);
    const query = JSON.parse(seen[0]!.body!).query as string;
    expect(query).toContain("FROM campaign");
    expect(query).toContain("segments.date BETWEEN '2026-10-12' AND '2026-10-14'");
    expect(query).toContain("metrics.cost_micros");
    expect(seen).toHaveLength(2);
  });

  it("an answer with more pages than we follow fails the read here too", async () => {
    let calls = 0;
    const endless = scripted([[/POST .*customers\/123456\/googleAds:search/, () => ({ body: { results: [{ campaign: { id: "8", name: "Search" }, segments: { date: "2026-10-14" }, metrics: { costMicros: "1000000", impressions: "1", clicks: "1", conversions: 0, conversionsValue: 0 } }], nextPageToken: `P${(calls += 1)}` } })]]);
    await expect(googleProvider.insights(env(googleApp(), endless.fetchImpl), gToken, accountRef, { since: "2026-10-12", until: "2026-10-14" })).rejects.toThrow(/more than 20 pages.*incomplete/);
    expect(endless.seen).toHaveLength(20);
  });

  it("maps campaign status and the budget in micros", async () => {
    const { fetchImpl } = scripted([[/googleAds:search/, { body: { results: [
      { campaign: { id: "1", name: "On", status: "ENABLED", advertisingChannelType: "SEARCH" }, campaignBudget: { amountMicros: "150000000" } },
      { campaign: { id: "2", name: "Off", status: "PAUSED" } },
    ] } }]]);
    const campaigns = await googleProvider.listCampaigns(env(googleApp(), fetchImpl), gToken, accountRef);
    expect(campaigns.map((c) => [c.externalId, c.status, c.channel, c.dailyBudgetMinor])).toEqual([["1", "active", "SEARCH", 15_000], ["2", "paused", null, null]]);
  });
});

describe("Google Ads: changing (only ever called from an approved proposal)", () => {
  const gToken = { accessToken: GOOGLE_ACCESS };
  const ref = { ...accountRef, externalId: "555-666-7777", loginCustomerId: "111-222-3333" };

  it("creates the budget and a PAUSED search campaign in one atomic request", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*googleAds:mutate/, { body: { mutateOperationResponses: [{ campaignBudgetResult: { resourceName: "customers/5556667777/campaignBudgets/1" } }, { campaignResult: { resourceName: "customers/5556667777/campaigns/4242" } }] } }]]);
    const made = await googleProvider.createCampaign(env(googleApp(), fetchImpl), gToken, ref, { name: "Brand search", objective: "SEARCH", dailyBudgetMinor: 15_000 });
    expect(made).toEqual({ externalId: "4242", name: "Brand search" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toContain("/customers/5556667777/googleAds:mutate");
    expect(seen[0]!.headers["login-customer-id"]).toBe("1112223333");
    const ops = JSON.parse(seen[0]!.body!).mutateOperations;
    expect(ops[0].campaignBudgetOperation.create).toMatchObject({ amountMicros: "150000000", deliveryMethod: "STANDARD", explicitlyShared: false });
    expect(ops[1].campaignOperation.create).toMatchObject({ status: "PAUSED", advertisingChannelType: "SEARCH", containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING" });
    expect(ops[1].campaignOperation.create.campaignBudget).toBe(ops[0].campaignBudgetOperation.create.resourceName);
  });

  it("creates an App campaign: budget, PAUSED MULTI_CHANNEL campaign with app settings, and its locations in one request", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*googleAds:mutate/, { body: { mutateOperationResponses: [{ campaignBudgetResult: { resourceName: "customers/5556667777/campaignBudgets/1" } }, { campaignResult: { resourceName: "customers/5556667777/campaigns/4343" } }, { campaignCriterionResult: {} }] } }]]);
    const app = { appStore: "GOOGLE_APP_STORE" as const, appId: "com.velox.app", targetInstallCostMinor: 1_500, locationIds: ["2710"] };
    const made = await googleProvider.createCampaign(env(googleApp(), fetchImpl), gToken, ref, { name: "Velox installs", objective: "MULTI_CHANNEL", dailyBudgetMinor: 20_000, app, status: "PAUSED" });
    expect(made).toEqual({ externalId: "4343", name: "Velox installs" });
    expect(seen).toHaveLength(1);
    const ops = JSON.parse(seen[0]!.body!).mutateOperations;
    expect(ops[0].campaignBudgetOperation.create).toMatchObject({ amountMicros: "200000000", explicitlyShared: false });
    const campaign = ops[1].campaignOperation.create;
    expect(campaign).toMatchObject({
      status: "PAUSED",
      advertisingChannelType: "MULTI_CHANNEL",
      advertisingChannelSubType: "APP_CAMPAIGN",
      campaignBudget: ops[0].campaignBudgetOperation.create.resourceName,
      appCampaignSetting: { appStore: "GOOGLE_APP_STORE", appId: "com.velox.app", biddingStrategyGoalType: "OPTIMIZE_INSTALLS_TARGET_INSTALL_COST" },
      targetCpa: { targetCpaMicros: "15000000" },
    });
    expect(campaign.manualCpc).toBeUndefined();
    expect(ops[2].campaignCriterionOperation.create).toEqual({ campaign: campaign.resourceName, location: { geoTargetConstant: "geoTargetConstants/2710" } });
  });

  it("an App campaign with no target cost per install maximizes installs; an unknown channel or a missing app is refused before any call", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*googleAds:mutate/, { body: { mutateOperationResponses: [{ campaignResult: { resourceName: "customers/5556667777/campaigns/9" } }] } }]]);
    const app = { appStore: "APPLE_APP_STORE" as const, appId: "1234567890", targetInstallCostMinor: null, locationIds: ["2710", "2826"] };
    await googleProvider.createCampaign(env(googleApp(), fetchImpl), gToken, ref, { name: "Lumen installs", objective: "MULTI_CHANNEL", dailyBudgetMinor: 10_000, app });
    const ops = JSON.parse(seen[0]!.body!).mutateOperations;
    expect(ops[1].campaignOperation.create).toMatchObject({ maximizeConversions: {}, appCampaignSetting: { appStore: "APPLE_APP_STORE", appId: "1234567890", biddingStrategyGoalType: "OPTIMIZE_INSTALLS_WITHOUT_TARGET_INSTALL_COST" } });
    expect(ops[1].campaignOperation.create.targetCpa).toBeUndefined();
    expect(ops.slice(2)).toHaveLength(2);
    await expect(googleProvider.createCampaign(env(googleApp(), fetchImpl), gToken, ref, { name: "x", objective: "MULTI_CHANNEL", dailyBudgetMinor: 10_000 })).rejects.toBeInstanceOf(AdsError);
    await expect(googleProvider.createCampaign(env(googleApp(), fetchImpl), gToken, ref, { name: "x", objective: "VIDEO", dailyBudgetMinor: 10_000 })).rejects.toBeInstanceOf(AdsError);
    expect(seen).toHaveLength(1);
  });

  it("creates a YouTube video campaign: budget, PAUSED Demand Gen campaign, a paused YouTube-only ad group and its locations in one request", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*googleAds:mutate/, { body: { mutateOperationResponses: [{ campaignBudgetResult: {} }, { campaignResult: { resourceName: "customers/5556667777/campaigns/5151" } }, { adGroupResult: {} }, { adGroupCriterionResult: {} }] } }]]);
    const video = { targetCpaMinor: 2_500, bidFor: "CONVERSIONS" as const, locationIds: ["2710"] };
    const made = await googleProvider.createCampaign(env(googleApp(), fetchImpl), gToken, ref, { name: "Velox YouTube", objective: "DEMAND_GEN", dailyBudgetMinor: 30_000, video, status: "PAUSED" });
    expect(made).toEqual({ externalId: "5151", name: "Velox YouTube" });
    expect(seen).toHaveLength(1);
    const ops = JSON.parse(seen[0]!.body!).mutateOperations;
    expect(ops[0].campaignBudgetOperation.create).toMatchObject({ amountMicros: "300000000", explicitlyShared: false });
    const campaign = ops[1].campaignOperation.create;
    expect(campaign).toMatchObject({ status: "PAUSED", advertisingChannelType: "DEMAND_GEN", campaignBudget: ops[0].campaignBudgetOperation.create.resourceName, targetCpa: { targetCpaMicros: "25000000" } });
    expect(campaign.advertisingChannelSubType).toBeUndefined();
    const group = ops[2].adGroupOperation.create;
    expect(group).toMatchObject({ campaign: campaign.resourceName, status: "PAUSED" });
    expect(group.demandGenAdGroupSettings.channelControls.selectedChannels).toEqual({ youtubeInStream: true, youtubeInFeed: true, youtubeShorts: true, discover: false, gmail: false, display: false, maps: false });
    expect(ops[3].adGroupCriterionOperation.create).toEqual({ adGroup: group.resourceName, location: { geoTargetConstant: "geoTargetConstants/2710" } });
  });

  it("a YouTube video campaign without a target bids for conversions or clicks; missing settings are refused before any call", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*googleAds:mutate/, { body: { mutateOperationResponses: [{ campaignResult: { resourceName: "customers/5556667777/campaigns/9" } }] } }]]);
    const create = (bidFor: "CONVERSIONS" | "CLICKS") => googleProvider.createCampaign(env(googleApp(), fetchImpl), gToken, ref, { name: "Lumen YouTube", objective: "DEMAND_GEN", dailyBudgetMinor: 10_000, video: { targetCpaMinor: null, bidFor, locationIds: ["2710", "2826"] } });
    await create("CONVERSIONS");
    await create("CLICKS");
    const [conv, clicks] = seen.map((s) => JSON.parse(s.body!).mutateOperations);
    expect(conv[1].campaignOperation.create).toMatchObject({ maximizeConversions: {} });
    expect(clicks[1].campaignOperation.create).toMatchObject({ targetSpend: {} });
    expect(clicks[1].campaignOperation.create.targetCpa).toBeUndefined();
    expect(clicks.slice(3)).toHaveLength(2);
    await expect(googleProvider.createCampaign(env(googleApp(), fetchImpl), gToken, ref, { name: "x", objective: "DEMAND_GEN", dailyBudgetMinor: 10_000 })).rejects.toBeInstanceOf(AdsError);
    expect(seen).toHaveLength(2);
  });

  it("changes status with an update mask", async () => {
    const { fetchImpl, seen } = scripted([[/campaigns:mutate/, { body: { results: [{}] } }]]);
    await googleProvider.setCampaignStatus(env(googleApp(), fetchImpl), gToken, ref, "4242", "paused");
    expect(JSON.parse(seen[0]!.body!).operations[0]).toEqual({ updateMask: "status", update: { resourceName: "customers/5556667777/campaigns/4242", status: "PAUSED" } });
    await googleProvider.setCampaignStatus(env(googleApp(), fetchImpl), gToken, ref, "4242", "active");
    expect(JSON.parse(seen[1]!.body!).operations[0].update.status).toBe("ENABLED");
  });

  it("refuses a budget shared with other campaigns, and otherwise updates the amount in micros", async () => {
    const shared = scripted([[/googleAds:search/, { body: { results: [{ campaign: { campaignBudget: "customers/1/campaignBudgets/9" }, campaignBudget: { explicitlyShared: true, referenceCount: 3 } }] } }]]);
    await expect(googleProvider.setCampaignBudget(env(googleApp(), shared.fetchImpl), gToken, ref, "4242", 20_000)).rejects.toThrow(/shares its budget/);
    expect(shared.seen.every((s) => !/campaignBudgets:mutate/.test(s.url))).toBe(true);
    const own = scripted([
      [/googleAds:search/, { body: { results: [{ campaign: { campaignBudget: "customers/5556667777/campaignBudgets/9" }, campaignBudget: { explicitlyShared: false, referenceCount: 1 } }] } }],
      [/campaignBudgets:mutate/, { body: {} }],
    ]);
    await googleProvider.setCampaignBudget(env(googleApp(), own.fetchImpl), gToken, ref, "4242", 20_000);
    expect(JSON.parse(own.seen[1]!.body!).operations[0]).toEqual({ updateMask: "amount_micros", update: { resourceName: "customers/5556667777/campaignBudgets/9", amountMicros: "200000000" } });
  });

  it("uploads an image and returns the hash; never sends the image data in a URL", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*\/act_123456\/adimages/, { body: { images: { "test.jpg": { hash: "hash-img-abc123" } } } }]]);
    const result = await metaProvider.uploadAdImage(env(metaApp(), fetchImpl), token, accountRef, { filename: "test.jpg", imageBase64: "base64data" });
    expect(result).toEqual({ imageHash: "hash-img-abc123" });
    const body = new URLSearchParams(seen[0]!.body);
    expect(body.get("bytes")).toBe("base64data");
    expect(seen[0]!.url).not.toContain("base64data");
    expect(seen[0]!.headers.Authorization).toBe(`Bearer ${token.accessToken}`);
  });

  it("reads the hash from a bytes upload, which Meta keys \"bytes\" rather than by the filename", async () => {
    const { fetchImpl } = scripted([[/POST .*\/act_123456\/adimages/, { body: { images: { bytes: { hash: "hash-bytes-1" } } } }]]);
    const result = await metaProvider.uploadAdImage(env(metaApp(), fetchImpl), token, accountRef, { filename: "ad.png", imageBase64: "base64data" });
    expect(result).toEqual({ imageHash: "hash-bytes-1" });
  });

  it("looks up images by hash in this ad account; a deleted one does not count", async () => {
    const { fetchImpl, seen } = scripted([[/GET .*\/act_123456\/adimages/, { body: { data: [{ hash: "h1", permalink_url: "https://www.facebook.com/ads/image/?d=1", status: "ACTIVE" }, { hash: "h2", status: "DELETED" }] } }]]);
    expect(await metaProvider.adImages!(env(metaApp(), fetchImpl), token, accountRef, ["h1", "h2", "h3"])).toEqual([{ hash: "h1", url: "https://www.facebook.com/ads/image/?d=1" }]);
    expect(new URL(seen[0]!.url).searchParams.get("hashes")).toBe('["h1","h2","h3"]');
    expect(seen[0]!.url).not.toContain(token.accessToken);
  });

  it("uploads a video and returns the id", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*\/act_123456\/advideos/, { body: { id: "vid-123" } }]]);
    const result = await metaProvider.uploadAdVideo(env(metaApp(), fetchImpl), token, accountRef, { videoUrl: "https://example.test/video.mp4", title: "My video" });
    expect(result).toEqual({ videoId: "vid-123" });
    const body = new URLSearchParams(seen[0]!.body);
    expect(body.get("file_url")).toBe("https://example.test/video.mp4");
    expect(body.get("title")).toBe("My video");
  });

  it("creates an ad set PAUSED with targeting JSON and lifetime budget (no campaign budget)", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*\/act_123456\/adsets/, { body: { id: "adset-999" } }]]);
    const created = await metaProvider.createAdSet(env(metaApp(), fetchImpl), token, accountRef, {
      campaignExternalId: "cmp-1",
      name: "US targeting",
      lifetimeBudgetMinor: 100_000,
      startDate: "2026-10-20",
      endDate: "2026-10-27",
      optimizationGoal: "LINK_CLICKS",
      billingEvent: "IMPRESSIONS",
      targeting: { countries: ["US", "CA"], ageMin: 18, ageMax: 65, interests: [{ id: "i1", name: "coffee" }] },
      publisherPlatforms: ["facebook", "instagram"],
    });
    expect(created).toEqual({ externalId: "adset-999", name: "US targeting" });
    const body = new URLSearchParams(seen[0]!.body);
    expect(body.get("name")).toBe("US targeting");
    expect(body.get("campaign_id")).toBe("cmp-1");
    expect(body.get("lifetime_budget")).toBe("100000");
    expect(body.get("start_time")).toBe("2026-10-20T00:00:00");
    expect(body.get("end_time")).toBe("2026-10-27T23:59:59");
    expect(body.get("status")).toBe("PAUSED");
    expect(body.get("optimization_goal")).toBe("LINK_CLICKS");
    expect(body.get("billing_event")).toBe("IMPRESSIONS");
    expect(body.get("bid_strategy")).toBe("LOWEST_COST_WITHOUT_CAP");
    expect(body.has("promoted_object")).toBe(false);
    const targeting = JSON.parse(body.get("targeting")!);
    expect(targeting).toMatchObject({ geo_locations: { countries: ["US", "CA"] }, age_min: 18, age_max: 65, interests: [{ id: "i1", name: "coffee" }], publisher_platforms: ["facebook", "instagram"] });
    expect(seen[0]!.headers.Authorization).toBe(`Bearer ${token.accessToken}`);
    expect(seen[0]!.body).not.toContain(token.accessToken);
  });

  it("under a campaign budget (CBO) sends no ad-set budget or bid strategy, and the pixel event as promoted_object", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*\/act_123456\/adsets/, { body: { id: "adset-cbo" } }]]);
    await metaProvider.createAdSet(env(metaApp(), fetchImpl), token, accountRef, {
      campaignExternalId: "cmp-cbo",
      name: "Christmas leads",
      lifetimeBudgetMinor: null,
      startDate: "2026-12-10",
      endDate: null,
      optimizationGoal: "OFFSITE_CONVERSIONS",
      billingEvent: "IMPRESSIONS",
      targeting: { countries: ["ZA"], ageMin: 25, ageMax: 60 },
      promotedObject: { pixelId: "2758891631195046", customEventType: "SCHEDULE" },
      status: "PAUSED",
    });
    const body = new URLSearchParams(seen[0]!.body);
    expect(body.has("lifetime_budget")).toBe(false);
    expect(body.has("daily_budget")).toBe(false);
    expect(body.has("bid_strategy")).toBe(false);
    expect(body.has("end_time")).toBe(false);
    expect(body.get("start_time")).toBe("2026-12-10T00:00:00");
    expect(body.get("optimization_goal")).toBe("OFFSITE_CONVERSIONS");
    expect(body.get("status")).toBe("PAUSED");
    expect(JSON.parse(body.get("promoted_object")!)).toEqual({ pixel_id: "2758891631195046", custom_event_type: "SCHEDULE" });
  });

  it("refuses an ad set with its own budget but no dates, before any request", async () => {
    const { fetchImpl, seen } = scripted([]);
    await expect(metaProvider.createAdSet(env(metaApp(), fetchImpl), token, accountRef, { campaignExternalId: "c1", name: "x", lifetimeBudgetMinor: 1000, startDate: null, endDate: null, optimizationGoal: "LINK_CLICKS", billingEvent: "IMPRESSIONS", targeting: { countries: ["ZA"], ageMin: 18, ageMax: 65 } })).rejects.toBeInstanceOf(AdsError);
    expect(seen).toHaveLength(0);
  });

  it("maps a link creative: message = body (primary text), name = headline, caption only from its own field", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*\/act_123456\/adcreatives/, { body: { id: "cr-1" } }]]);
    const request = { name: "Promo creative", pageId: "111", imageHash: "hash-1", link: "https://example.com/promo", headline: "50% off this Christmas", body: "Book your website build before 24 December.", cta: "BOOK_TRAVEL" };
    expect(await metaProvider.createAdCreative(env(metaApp(), fetchImpl), token, accountRef, request)).toEqual({ externalId: "cr-1", name: "Promo creative" });
    const sent = new URLSearchParams(seen[0]!.body);
    expect(sent.has("creative")).toBe(false);
    expect(sent.get("name")).toBe("Promo creative");
    expect(JSON.parse(sent.get("object_story_spec")!)).toEqual({
      page_id: "111",
      link_data: { link: "https://example.com/promo", message: "Book your website build before 24 December.", name: "50% off this Christmas", call_to_action: { type: "BOOK_TRAVEL", value: { link: "https://example.com/promo" } }, image_hash: "hash-1" },
    });
    await metaProvider.createAdCreative(env(metaApp(), fetchImpl), token, accountRef, { ...request, caption: "partnersinbiz.online" });
    expect(JSON.parse(new URLSearchParams(seen[1]!.body).get("object_story_spec")!).link_data.caption).toBe("partnersinbiz.online");
  });

  it("sends two images as asset_feed_spec: the vertical one on Stories and Reels, the square one everywhere else (PAR-22924)", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*\/act_123456\/adcreatives/, { body: { id: "cr-3" } }]]);
    await metaProvider.createAdCreative(env(metaApp(), fetchImpl), token, accountRef, { name: "Two sizes", pageId: "111", instagramUserId: "222", imageHash: "square-1", verticalImageHash: "tall-1", link: "https://example.com/promo", headline: "Headline", body: "Body", caption: "example.com", cta: "LEARN_MORE" });
    const sent = new URLSearchParams(seen[0]!.body);
    expect(JSON.parse(sent.get("object_story_spec")!)).toEqual({ page_id: "111", instagram_user_id: "222" });
    expect(JSON.parse(sent.get("asset_feed_spec")!)).toEqual({
      ad_formats: ["SINGLE_IMAGE"],
      optimization_type: "PLACEMENT",
      images: [{ hash: "square-1", adlabels: [{ name: "square" }] }, { hash: "tall-1", adlabels: [{ name: "vertical" }] }],
      bodies: [{ text: "Body" }],
      titles: [{ text: "Headline" }],
      link_urls: [{ website_url: "https://example.com/promo", display_url: "example.com" }],
      call_to_action_types: ["LEARN_MORE"],
      asset_customization_rules: [
        { customization_spec: { publisher_platforms: ["facebook", "instagram"], facebook_positions: ["story", "facebook_reels"], instagram_positions: ["story", "reels"] }, image_label: { name: "vertical" } },
        { customization_spec: {}, image_label: { name: "square" } },
      ],
    });
  });

  it("limits an ad set to named placements with Meta's position names (PAR-22924)", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*\/act_123456\/adsets/, { body: { id: "adset-1" } }]]);
    await metaProvider.createAdSet(env(metaApp(), fetchImpl), token, accountRef, { campaignExternalId: "c1", name: "Named", lifetimeBudgetMinor: null, startDate: null, endDate: null, optimizationGoal: "LINK_CLICKS", billingEvent: "IMPRESSIONS", targeting: { countries: ["ZA"], ageMin: 18, ageMax: 65 }, placements: ["facebook_feed", "facebook_reels", "instagram_feed", "instagram_reels"], status: "PAUSED" });
    expect(JSON.parse(new URLSearchParams(seen[0]!.body).get("targeting")!)).toMatchObject({ publisher_platforms: ["facebook", "instagram"], facebook_positions: ["feed", "facebook_reels"], instagram_positions: ["stream", "reels"] });
  });

  it("maps a video creative into video_data: message = body, title = headline", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*\/act_123456\/adcreatives/, { body: { id: "cr-2" } }]]);
    await metaProvider.createAdCreative(env(metaApp(), fetchImpl), token, accountRef, { name: "Video", pageId: "111", videoId: "vid-1", imageHash: "thumb-1", link: "https://example.com", headline: "Head", body: "Primary", cta: "LEARN_MORE" });
    const sent = new URLSearchParams(seen[0]!.body);
    expect(sent.has("creative")).toBe(false);
    expect(sent.get("name")).toBe("Video");
    const story = JSON.parse(sent.get("object_story_spec")!);
    expect(story.page_id).toBe("111");
    expect(story.link_data).toBeUndefined();
    expect(story.video_data).toEqual({ video_id: "vid-1", message: "Primary", title: "Head", call_to_action: { type: "LEARN_MORE", value: { link: "https://example.com" } }, image_hash: "thumb-1" });
  });

  it("refuses a video creative without a thumbnail, before any request (PAR-22505)", async () => {
    const { fetchImpl, seen } = scripted([]);
    await expect(metaProvider.createAdCreative(env(metaApp(), fetchImpl), token, accountRef, { name: "Video", pageId: "111", videoId: "vid-1", link: "https://example.com", headline: "Head", body: "Primary", cta: "LEARN_MORE" })).rejects.toThrow(/thumbnail/);
    expect(seen).toHaveLength(0);
  });

  it("switches the campaign's paused ads, then its paused ad sets, ACTIVE, leaving active and archived ones alone", async () => {
    const { fetchImpl, seen } = scripted([
      [/GET .*\/cmp-1\/ads\?/, { body: { data: [{ id: "ad-1", status: "PAUSED" }, { id: "ad-2", status: "ARCHIVED" }, { id: "ad-3", status: "ACTIVE" }] } }],
      [/GET .*\/cmp-1\/adsets\?/, { body: { data: [{ id: "as-1", status: "PAUSED" }, { id: "as-2", status: "DELETED" }] } }],
      [/POST .*\/(ad-1|as-1)$/, { body: { success: true } }],
    ]);
    const done = await metaProvider.activateCampaignChildren!(env(metaApp(), fetchImpl), token, accountRef, "cmp-1");
    expect(done).toEqual({ ads: ["ad-1"], adSets: ["as-1"] });
    const posts = seen.filter((x) => x.method === "POST");
    expect(posts.map((x) => [x.url.split("/").pop(), new URLSearchParams(x.body).get("status")])).toEqual([["ad-1", "ACTIVE"], ["as-1", "ACTIVE"]]);
    for (const x of seen) expect(x.url).not.toContain(token.accessToken);
  });

  it("a child Meta refuses to switch on fails the activation (the caller then leaves the campaign paused)", async () => {
    const { fetchImpl } = scripted([
      [/GET .*\/cmp-1\/ads\?/, { body: { data: [{ id: "ad-1", status: "PAUSED" }] } }],
      [/POST .*\/ad-1$/, { status: 400, body: { error: { message: "Ad is in review", code: 100 } } }],
    ]);
    await expect(metaProvider.activateCampaignChildren!(env(metaApp(), fetchImpl), token, accountRef, "cmp-1")).rejects.toBeInstanceOf(ProviderError);
  });

  it("image upload without a hash in the response throws, not leaking the token", async () => {
    const { fetchImpl } = scripted([[/POST .*\/act_123456\/adimages/, { body: { images: { "test.jpg": {} } } }]]);
    const error = await metaProvider.uploadAdImage(env(metaApp(), fetchImpl), token, accountRef, { filename: "test.jpg", imageBase64: "data" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).message).not.toContain(token.accessToken);
  });

  it("createAdSet errors from Graph API are ProviderError without leaking the token", async () => {
    const { fetchImpl } = scripted([[/POST .*\/act_123456\/adsets/, { status: 400, body: { error: { message: "Bad targeting", type: "OAuthException", code: 100, error_subcode: 123, fbtrace_id: "abc" } } }]]);
    const error = await metaProvider.createAdSet(env(metaApp(), fetchImpl), token, accountRef, { campaignExternalId: "c1", name: "x", lifetimeBudgetMinor: 1000, startDate: "2026-11-01", endDate: "2026-11-30", optimizationGoal: "LINK_CLICKS", billingEvent: "IMPRESSIONS", targeting: { countries: ["US"], ageMin: 18, ageMax: 65 } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).message).not.toContain(token.accessToken);
    expect((error as ProviderError).message).toContain("Bad targeting");
  });

  it("listAds returns ads with policy status mapping", async () => {
    const { fetchImpl } = scripted([
      [/GET .*\/act_123456\/ads/, { body: { data: [{ id: "ad1", name: "Ad 1", adset_id: "adset1", creative: { id: "cr1" }, status: "PAUSED", ad_review_feedback: { ad_review_status: "DISAPPROVED", feedback: [{ message: "Feedback 1" }] } }, { id: "ad2", name: "Ad 2", adset_id: null, creative: null, status: "ACTIVE" }] } }],
    ]);
    const ads = await metaProvider.listAds(env(metaApp(), fetchImpl), token, accountRef);
    expect(ads).toHaveLength(2);
    expect(ads[0]).toMatchObject({ externalId: "ad1", name: "Ad 1", policyStatus: "DISAPPROVED", feedback: "Feedback 1" });
    expect(ads[1]).toMatchObject({ externalId: "ad2", policyStatus: "ACTIVE", feedback: null });
  });

  it("listAds maps PENDING_REVIEW status", async () => {
    const { fetchImpl } = scripted([[/GET .*\/act_123456\/ads/, { body: { data: [{ id: "ad1", name: "Ad 1", adset_id: null, creative: null, status: "ACTIVE", ad_review_feedback: { ad_review_status: "PENDING_REVIEW" } }] } }]]);
    const ads = await metaProvider.listAds(env(metaApp(), fetchImpl), token, accountRef);
    expect(ads[0]).toMatchObject({ policyStatus: "PENDING_REVIEW" });
  });
});

describe("Meta: account caps and campaign health", () => {
  it("reads spend cap and ad sets (excluding archived/deleted)", async () => {
    const { fetchImpl } = scripted([
      [/\/act_123456\?fields=spend_cap/, { body: { spend_cap: "500000", currency: "ZAR" } }],
      [/\/act_123456\/adsets\?/, { body: { data: [
        { id: "as1", campaign_id: "c1", lifetime_budget: "100000", effective_status: "ACTIVE" },
        { id: "as2", campaign_id: "c1", lifetime_budget: "0", effective_status: "PAUSED" },
        { id: "as3", campaign_id: "c2", lifetime_budget: "50000", effective_status: "ARCHIVED" },
        { id: "as4", campaign_id: "c4", effective_status: "PAUSED", campaign: { id: "c4", daily_budget: "20000" } },
      ] } }],
    ]);
    const caps = await metaProvider.accountCaps(env(metaApp(), fetchImpl), token, accountRef);
    expect(caps).toEqual({ spendCapMinor: 500_000, adSets: [
      { externalId: "as1", campaignExternalId: "c1", lifetimeBudgetMinor: 100_000, campaignBudget: false },
      { externalId: "as2", campaignExternalId: "c1", lifetimeBudgetMinor: null, campaignBudget: false },
      { externalId: "as4", campaignExternalId: "c4", lifetimeBudgetMinor: null, campaignBudget: true },
    ] });
  });

  it("returns null spend cap when none is set", async () => {
    const { fetchImpl } = scripted([
      [/\/act_123456\?/, { body: { currency: "USD" } }],
      [/\/adsets\?/, { body: { data: [] } }],
    ]);
    const caps = await metaProvider.accountCaps(env(metaApp(), fetchImpl), token, accountRef);
    expect(caps.spendCapMinor).toBeNull();
  });

  it("reads campaign health from campaigns and disapproved ads", async () => {
    const { fetchImpl } = scripted([
      [/\/act_123456\/campaigns\?/, { body: { data: [
        { id: "c1", effective_status: "ACTIVE" },
        { id: "c2", effective_status: "PAUSED" },
      ] } }],
      [/\/act_123456\/ads\?/, { body: { data: [
        { campaign_id: "c1", effective_status: "DISAPPROVED" },
        { campaign_id: "c1", effective_status: "DISAPPROVED" },
        { campaign_id: "c2", effective_status: "DISAPPROVED" },
      ] } }],
    ]);
    const health = await metaProvider.campaignHealth(env(metaApp(), fetchImpl), token, accountRef, ["c1", "c2", "c3"]);
    expect(health).toEqual([
      { campaignExternalId: "c1", status: "active", rawStatus: "ACTIVE", disapprovedAds: 2 },
      { campaignExternalId: "c2", status: "paused", rawStatus: "PAUSED", disapprovedAds: 1 },
      { campaignExternalId: "c3", status: "other", rawStatus: "UNKNOWN", disapprovedAds: 0 },
    ]);
  });
});

describe("errors never leak a token and say what happened", () => {
  it("reads Meta, Google and OAuth error shapes", () => {
    expect(platformMessage(JSON.stringify({ error: { message: "Invalid OAuth access token.", type: "OAuthException", code: 190 } }))).toMatchObject({ message: "Invalid OAuth access token.", tokenInvalid: true });
    expect(platformMessage(JSON.stringify({ error: { message: "Rate limit", type: "OAuthException", code: 17, is_transient: true } }))).toMatchObject({ transient: true, tokenInvalid: false });
    expect(platformMessage(JSON.stringify({ error: { code: 401, message: "x", status: "UNAUTHENTICATED" } }))).toMatchObject({ tokenInvalid: true });
    expect(platformMessage(JSON.stringify({ error: { code: 429, message: "x", status: "RESOURCE_EXHAUSTED" } }))).toMatchObject({ transient: true });
    expect(platformMessage(JSON.stringify({ error: { code: 400, message: "outer", status: "INVALID_ARGUMENT", details: [{ errors: [{ message: "Budget is too low.", errorCode: {} }] }] } }))).toMatchObject({ message: "Budget is too low." });
    expect(platformMessage(JSON.stringify({ error: "invalid_grant", error_description: "revoked" }))).toMatchObject({ tokenInvalid: true });
    expect(platformMessage("<html>")).toMatchObject({ message: null });
  });

  it("classifies an HTTP failure and removes anything token-shaped from its message", async () => {
    const down = scripted([[/insights/, { status: 503, body: { error: { message: `Service down for access_token=${token.accessToken} and Bearer ${token.accessToken}` } } }]]);
    const error = (await metaProvider.insights(env(metaApp(), down.fetchImpl), token, accountRef, { since: "2026-10-01", until: "2026-10-02" }).catch((e: unknown) => e)) as ProviderError;
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.retryable).toBe(true);
    expect(error.tokenInvalid).toBe(false);
    expect(error.message).not.toContain(token.accessToken);
    expect(error.message).toContain("[redacted]");
    const expired = scripted([[/insights/, { status: 400, body: { error: { message: "Error validating access token", type: "OAuthException", code: 190 } } }]]);
    const e2 = (await metaProvider.insights(env(metaApp(), expired.fetchImpl), token, accountRef, { since: "2026-10-01", until: "2026-10-02" }).catch((e: unknown) => e)) as ProviderError;
    expect(e2.tokenInvalid).toBe(true);
    expect(e2.retryable).toBe(false);
  });

  it("redacts keys, bearer tokens and Meta and Google token shapes", () => {
    const google = fakeToken("ya29", ".abcdefghijklmnopqrstuvwxyz");
    const meta = fakeToken("EAAG", "abcdefghijklmnopqrstuvwxyz");
    const text = redactSecrets(`client_secret=abc123 refresh_token=1//xyz Bearer ${google} ${meta} fine`);
    expect(text).not.toMatch(/abc123|1\/\/xyz|ya29\.abc|EAAGabc/);
    expect(text).toContain("fine");
  });
});

describe("Google Ads: ad groups and keywords (Google only)", () => {
  const gToken = { accessToken: GOOGLE_ACCESS };
  const ref = { ...accountRef, externalId: "555-666-7777", loginCustomerId: "111-222-3333" };

  it("creates an ad group PAUSED with a CPC bid in micros", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*adGroups:mutate/, { body: { results: [{ resourceName: "customers/5556667777/adGroups/222" }] } }]]);
    const made = await googleProvider.createAdGroup(env(googleApp(), fetchImpl), gToken, ref, "4242", { name: "Brand keywords", cpcBidMinor: 1500 });
    expect(made).toEqual({ externalId: "222", name: "Brand keywords" });
    expect(seen[0]!.headers["login-customer-id"]).toBe("1112223333");
    const ops = JSON.parse(seen[0]!.body!).operations;
    expect(ops[0].create).toMatchObject({ status: "PAUSED", type: "SEARCH_STANDARD", cpcBidMicros: "15000000" });
    expect(ops[0].create.campaign).toBe("customers/5556667777/campaigns/4242");
  });

  // PAR-6697: the Google stubs replaced. Fixtures only; nothing here reaches Google.
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).toString("base64");
  const VIDEO_AD = { videoAssets: ["customers/5556667777/assets/11"], logoImageAsset: "customers/5556667777/assets/12", businessName: "Velox", headlines: ["Read faster"], longHeadlines: ["Read faster with Velox"], descriptions: ["Train your reading speed."], finalUrl: "https://velox.example/?utm_source=google&utm_medium=video&utm_campaign=q4" };

  it("uploads an image as an asset through the manager account and returns its resource name; the bytes stay out of the URL", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*\/customers\/5556667777\/assets:mutate/, { body: { results: [{ resourceName: "customers/5556667777/assets/12" }] } }]]);
    expect(await googleProvider.uploadAdImage(env(googleApp(), fetchImpl), gToken, ref, { filename: "logo.png", imageBase64: PNG })).toEqual({ imageHash: "customers/5556667777/assets/12" });
    expect(seen[0]!.headers["login-customer-id"]).toBe("1112223333");
    expect(seen[0]!.url).not.toContain(PNG);
    const create = JSON.parse(seen[0]!.body!).operations[0].create;
    expect(create).toMatchObject({ type: "IMAGE", imageAsset: { data: PNG } });
    expect(create.name).toMatch(/^logo\.png \d+$/);
  });

  it("refuses an image that is not JPEG, PNG or GIF before sending", async () => {
    const none = scripted([]);
    await expect(googleProvider.uploadAdImage(env(googleApp(), none.fetchImpl), gToken, ref, { filename: "x.webp", imageBase64: Buffer.from("RIFF0000WEBP").toString("base64") })).rejects.toThrow(/JPEG, PNG or GIF/);
    await expect(googleProvider.uploadAdImage(env(googleApp(), none.fetchImpl), gToken, ref, { filename: "big.png", imageBase64: Buffer.alloc(5_242_881).toString("base64") })).rejects.toThrow(/5,120 KB/);
    expect(none.seen).toHaveLength(0);
  });

  it("adds a YouTube video as an asset and refuses a video file link", async () => {
    const { fetchImpl, seen } = scripted([[/assets:mutate/, { body: { results: [{ resourceName: "customers/5556667777/assets/11" }] } }]]);
    for (const url of ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3", "https://youtu.be/dQw4w9WgXcQ", "https://youtube.com/shorts/dQw4w9WgXcQ"]) {
      expect(await googleProvider.uploadAdVideo(env(googleApp(), fetchImpl), gToken, ref, { videoUrl: url, title: "Promo" })).toEqual({ videoId: "customers/5556667777/assets/11" });
    }
    expect(JSON.parse(seen[0]!.body!).operations[0].create).toMatchObject({ type: "YOUTUBE_VIDEO", youtubeVideoAsset: { youtubeVideoId: "dQw4w9WgXcQ" } });
    expect(new Set(seen.map((s) => JSON.parse(s.body!).operations[0].create.youtubeVideoAsset.youtubeVideoId))).toEqual(new Set(["dQw4w9WgXcQ"]));
    const none = scripted([]);
    await expect(googleProvider.uploadAdVideo(env(googleApp(), none.fetchImpl), gToken, ref, { videoUrl: "https://example.test/video.mp4" })).rejects.toMatchObject({ code: "unsupported_on_platform" });
    expect(none.seen).toHaveLength(0);
  });

  it("creates a Demand Gen video ad PAUSED in the ad group and returns the ad id", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*adGroupAds:mutate/, { body: { results: [{ resourceName: "customers/5556667777/adGroupAds/77~9001" }] } }]]);
    const made = await googleProvider.createAd(env(googleApp(), fetchImpl), gToken, ref, { name: "Q4 video", adSetExternalId: "77", creativeExternalId: "", videoAd: VIDEO_AD, status: "PAUSED" });
    expect(made).toEqual({ externalId: "9001", name: "Q4 video" });
    expect(seen[0]!.headers["login-customer-id"]).toBe("1112223333");
    expect(JSON.parse(seen[0]!.body!).operations[0].create).toEqual({
      adGroup: "customers/5556667777/adGroups/77",
      status: "PAUSED",
      ad: {
        name: "Q4 video",
        finalUrls: [VIDEO_AD.finalUrl],
        demandGenVideoResponsiveAd: {
          videos: [{ asset: "customers/5556667777/assets/11" }],
          logoImages: [{ asset: "customers/5556667777/assets/12" }],
          businessName: { text: "Velox" },
          headlines: [{ text: "Read faster" }],
          longHeadlines: [{ text: "Read faster with Velox" }],
          descriptions: [{ text: "Train your reading speed." }],
        },
      },
    });
  });

  it("refuses an ACTIVE ad, missing copy, and another account's assets before sending; ad sets and creatives name the Google way", async () => {
    const none = scripted([]);
    const e = env(googleApp(), none.fetchImpl);
    const ad = (extra: Record<string, unknown>) => googleProvider.createAd(e, gToken, ref, { name: "Q4", adSetExternalId: "77", creativeExternalId: "", videoAd: { ...VIDEO_AD, ...extra } as never, status: "PAUSED" });
    await expect(googleProvider.createAd(e, gToken, ref, { name: "Q4", adSetExternalId: "77", creativeExternalId: "", videoAd: VIDEO_AD, status: "ACTIVE" })).rejects.toThrow(/PAUSED/);
    await expect(googleProvider.createAd(e, gToken, ref, { name: "Q4", adSetExternalId: "77", creativeExternalId: "cr1" })).rejects.toThrow(/videoAssets/);
    await expect(ad({ logoImageAsset: "customers/999/assets/12" })).rejects.toThrow(/another Google Ads account/);
    await expect(ad({ headlines: ["x".repeat(41)] })).rejects.toThrow(/too long/);
    await expect(ad({ finalUrl: "https://velox.example/" })).rejects.toThrow(/UTM/);
    await expect(googleProvider.createAdSet(e, gToken, ref, {} as never)).rejects.toMatchObject({ code: "unsupported_on_platform", message: expect.stringContaining("create_ad_group") });
    await expect(googleProvider.createAdCreative(e, gToken, ref, {} as never)).rejects.toMatchObject({ code: "unsupported_on_platform", message: expect.stringContaining("create_ad") });
    expect(none.seen).toHaveLength(0);
  });

  it("validates ad group name and CPC bid before sending", async () => {
    const invalid = scripted([]);
    await expect(googleProvider.createAdGroup(env(googleApp(), invalid.fetchImpl), gToken, ref, "4242", { name: "", cpcBidMinor: 1500 })).rejects.toThrow(/name.*required/i);
    await expect(googleProvider.createAdGroup(env(googleApp(), invalid.fetchImpl), gToken, ref, "4242", { name: "OK", cpcBidMinor: 0 })).rejects.toThrow(/positive integer/);
    expect(invalid.seen).toHaveLength(0);
  });

  it("adds keywords to an ad group with match type and negative flag", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*adGroupCriteria:mutate/, { body: { results: [{ resourceName: "customers/5556667777/adGroupCriteria/333-444" }, { resourceName: "customers/5556667777/adGroupCriteria/333-445" }] } }]]);
    const added = await googleProvider.addKeywords(env(googleApp(), fetchImpl), gToken, ref, "222", {
      keywords: [
        { text: "luxury shoes", matchType: "phrase" },
        { text: "broken shoes", matchType: "broad", negative: true },
      ],
    });
    expect(added).toEqual({ added: 2 });
    const ops = JSON.parse(seen[0]!.body!).operations;
    expect(ops[0].create).toMatchObject({ status: "PAUSED", negative: false, keyword: { text: "luxury shoes", matchType: "PHRASE" } });
    expect(ops[1].create).toMatchObject({ negative: true, keyword: { text: "broken shoes", matchType: "BROAD" } });
  });

  it("validates keyword list and text length", async () => {
    const invalid = scripted([]);
    await expect(googleProvider.addKeywords(env(googleApp(), invalid.fetchImpl), gToken, ref, "222", { keywords: [] })).rejects.toThrow(/at least one/i);
    await expect(googleProvider.addKeywords(env(googleApp(), invalid.fetchImpl), gToken, ref, "222", { keywords: Array(51).fill({ text: "a", matchType: "exact" }) })).rejects.toThrow(/50 keywords/);
    await expect(googleProvider.addKeywords(env(googleApp(), invalid.fetchImpl), gToken, ref, "222", { keywords: [{ text: "", matchType: "exact" }] })).rejects.toThrow(/1-80 characters/);
    await expect(googleProvider.addKeywords(env(googleApp(), invalid.fetchImpl), gToken, ref, "222", { keywords: [{ text: "a".repeat(81), matchType: "exact" }] })).rejects.toThrow(/1-80 characters/);
    expect(invalid.seen).toHaveLength(0);
  });

  it("surfaces Google API errors with detail messages", async () => {
    const error = scripted([[/adGroupCriteria:mutate/, { status: 400, body: { error: { code: 400, message: "outer", status: "INVALID_ARGUMENT", details: [{ errors: [{ message: "Keyword text has invalid characters or symbols." }] }] } } }]]);
    const result = await googleProvider.addKeywords(env(googleApp(), error.fetchImpl), gToken, ref, "222", { keywords: [{ text: "bad@keyword", matchType: "exact" }] }).catch((e) => e);
    expect(result).toBeInstanceOf(ProviderError);
    expect((result as ProviderError).message).toContain("Keyword text has invalid characters");
  });
});

describe("Meta: ad groups and keywords unsupported", () => {
  const token = { accessToken: META_TOKEN };
  const ref = accountRef;

  it("rejects ad group creation", async () => {
    await expect(metaProvider.createAdGroup(env(metaApp()), token, ref, "c1", { name: "Test", cpcBidMinor: 1000 })).rejects.toThrow(/Google Ads only/);
  });

  it("rejects keyword addition", async () => {
    await expect(metaProvider.addKeywords(env(metaApp()), token, ref, "adg1", { keywords: [{ text: "test", matchType: "exact" }] })).rejects.toThrow(/Google Ads only/);
  });
});

describe("Google Ads: policy approval read-back", () => {
  const gToken = { accessToken: GOOGLE_ACCESS };
  const ref = { ...accountRef, externalId: "555-666-7777", loginCustomerId: "111-222-3333" };

  it("reads the policy approval status back for every ad", async () => {
    const row = (id: string, approval: string, review: string, extra: Record<string, unknown> = {}) => ({
      adGroupAd: {
        ad: { id, responsiveSearchAd: { headlines: [{ text: `Headline ${id}` }] } },
        adGroup: "customers/5556667777/adGroups/222",
        status: "PAUSED",
        policySummary: { approvalStatus: approval, reviewStatus: review, ...extra },
      },
    });
    const { fetchImpl, seen } = scripted([
      [
        /googleAds:search/,
        {
          body: {
            results: [
              row("1", "APPROVED", "REVIEWED"),
              row("2", "DISAPPROVED", "REVIEWED", { policyTopicEntries: [{ topic: "TRADEMARKS", type: "PROHIBITED" }, { topic: "DESTINATION_NOT_WORKING", type: "LIMITED" }] }),
              row("3", "UNKNOWN", "REVIEW_IN_PROGRESS"),
              row("4", "UNKNOWN", "UNKNOWN"),
              { adGroupAd: { ad: {} } },
            ],
          },
        },
      ],
    ]);
    const ads = await googleProvider.listAds(env(googleApp(), fetchImpl), gToken, ref);
    expect(JSON.parse(seen[0]!.body!).query).toMatch(/FROM ad_group_ad/);
    expect(ads.map((a) => [a.externalId, a.policyStatus])).toEqual([["1", "ACTIVE"], ["2", "DISAPPROVED"], ["3", "PENDING_REVIEW"], ["4", "OTHER"]]);
    expect(ads[1]).toMatchObject({ name: "Headline 2", adSetExternalId: "222", rawStatus: "PAUSED", feedback: "TRADEMARKS (PROHIBITED); DESTINATION_NOT_WORKING (LIMITED)" });
    expect(ads[0]!.feedback).toBeNull();
  });
});

describe("Google Ads: responsive search ads (Google only)", () => {
  const gToken = { accessToken: GOOGLE_ACCESS };
  const ref = { ...accountRef, externalId: "555-666-7777", loginCustomerId: "111-222-3333" };
  const copy = {
    headlines: ["Luxury shoes", "Free delivery", "Shop the sale"],
    descriptions: ["Hand made shoes for every day.", "Order today, delivered in 3 days."],
    finalUrl: "https://example.com/shoes?utm_source=google&utm_medium=cpc&utm_campaign=shoes",
  };

  it("creates the ad PAUSED with headlines, descriptions, final URL and paths", async () => {
    const { fetchImpl, seen } = scripted([[/POST .*adGroupAds:mutate/, { body: { results: [{ resourceName: "customers/5556667777/adGroupAds/222~9001" }] } }]]);
    const made = await googleProvider.createResponsiveSearchAd(env(googleApp(), fetchImpl), gToken, ref, "222", { ...copy, path1: "shoes", path2: "sale" });
    expect(made).toEqual({ externalId: "9001", name: "Luxury shoes" });
    expect(seen[0]!.headers["login-customer-id"]).toBe("1112223333");
    const create = JSON.parse(seen[0]!.body!).operations[0].create;
    expect(create).toMatchObject({ adGroup: "customers/5556667777/adGroups/222", status: "PAUSED" });
    expect(create.ad.finalUrls).toEqual([copy.finalUrl]);
    expect(create.ad.responsiveSearchAd).toEqual({
      headlines: copy.headlines.map((text) => ({ text })),
      descriptions: copy.descriptions.map((text) => ({ text })),
      path1: "shoes",
      path2: "sale",
    });
  });

  it("checks the Google limits again before sending anything", async () => {
    const invalid = scripted([]);
    const run = (patch: Record<string, unknown>) => googleProvider.createResponsiveSearchAd(env(googleApp(), invalid.fetchImpl), gToken, ref, "222", { ...copy, ...patch });
    await expect(run({ headlines: ["a".repeat(31), "b", "c"] })).rejects.toThrow(/too long/);
    await expect(run({ finalUrl: "https://example.com/shoes" })).rejects.toThrow(/UTM/);
    expect(invalid.seen).toHaveLength(0);
  });

  it("fails when Google does not return the new ad", async () => {
    const { fetchImpl } = scripted([[/adGroupAds:mutate/, { body: { results: [] } }]]);
    await expect(googleProvider.createResponsiveSearchAd(env(googleApp(), fetchImpl), gToken, ref, "222", copy)).rejects.toThrow(/did not return/);
  });
});

describe("Meta: responsive search ads unsupported", () => {
  it("rejects creation", async () => {
    const copy = { headlines: ["a", "b", "c"], descriptions: ["d", "e"], finalUrl: "https://example.com/?utm_source=x&utm_medium=y&utm_campaign=z" };
    await expect(metaProvider.createResponsiveSearchAd(env(metaApp()), { accessToken: META_TOKEN }, accountRef, "adg1", copy)).rejects.toThrow(/Google Ads only/);
  });
});

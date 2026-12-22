// @vitest-environment jsdom
/** The Briefs tab of the Ads page (PAR-22255): the real `AdsPage`, with the worker's answers given by hand. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginPageProps } from "@paperclipai/plugin-sdk/ui";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const host = vi.hoisted(() => ({
  calls: [] as Array<[string, Record<string, unknown>]>,
  answers: {} as Record<string, (params: Record<string, unknown>) => unknown>,
}));

vi.mock("../src/ui/actions.js", () => {
  const loadAccess = async () => ({ mode: "enforce", open: true, permissions: ["ads.work:view"] });
  const fns = new Map<string, (params?: Record<string, unknown>) => Promise<unknown>>();
  const actionFor = (key: string) => async (params: Record<string, unknown> = {}) => {
    host.calls.push([key, params]);
    return host.answers[key] ? host.answers[key]!(params) : new Promise(() => {});
  };
  return { useAccessMe: () => loadAccess, useAdsAction: (key: string) => fns.get(key) ?? fns.set(key, actionFor(key)).get(key)! };
});
vi.mock("../src/ui/module-switch.js", () => ({ useModuleEnabled: () => true, ModuleOffBanner: () => null }));
vi.mock("@partnersinbiz/pib-plugin-kit/oauth-client", () => ({ resolvePluginUiBase: async () => "/", rememberOAuthStart: () => {} }));
vi.mock("@partnersinbiz/pib-plugin-ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@partnersinbiz/pib-plugin-ui")>()),
  usePluginSetupStatus: () => null,
  useGroupedNav: () => false,
}));
vi.mock("@paperclipai/plugin-sdk/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/plugin-sdk/ui")>()),
  useHostLocation: () => ({ pathname: "/ads", search: "?tab=briefs", hash: "" }),
  useHostNavigation: () => ({ navigate: () => {}, resolveHref: (to: string) => to, linkProps: (to: string) => ({ href: to }) }),
  usePluginToast: () => () => {},
}));

const { AdsPage } = await import("../src/ui/index.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const summary = { period: { since: "2026-10-01", until: "2026-10-15", label: "this month" }, groupBy: "platform", scope: "company:acme", groups: [], totals: [], hasData: false };
const OVERVIEW = {
  today: "2026-10-15",
  platforms: [],
  writesEnabled: true,
  settingsSaved: true,
  connections: [],
  accounts: [],
  budgets: [],
  alerts: [],
  proposals: [],
  month: summary,
  daily: { ...summary, groupBy: "day" },
  audit: [],
  agent: { agentId: null, name: null, status: null, active: false },
  clients: { "company:acme": "Acme Ltd", "company:beta": "Beta Bakery", "contact:jo": "Jo Acme" },
  redirectUri: null,
  publicBaseUrlError: null,
  encryptionKey: true,
};
const SOURCE = { id: "s1", type: "own_material", state: "not_checked", claim: null, note: null, link: null, seenOn: null, reason: "The page needs a login.", addedBy: "agent:a1" };
const BRIEF = {
  briefId: "b1", title: "Spring kitchens", status: "draft", goal: "Booked visits", currency: "ZAR", inputs: { countries: ["ZA"] },
  dailyBudgetMinor: null, campaignCapMinor: null, angles: [], draftAds: [{ angle: "Speed", headline: "New kitchen in a week", body: "Book a visit." }],
  sources: [SOURCE], missing: ["pageId"], verdicts: [], failedSets: [], canClear: false,
};
const FAILED = { proposalId: "p1", title: "Spring kitchens", startedAt: "2026-10-01T00:00:00Z", created: { campaignId: "900", adSetId: null, ads: [] }, step: null, mismatches: ["budget is 20000, approved 10000"], errors: [], cleared: null };
const PAGE = { scopeKey: "own", briefs: [{ briefId: "b1", title: "Spring kitchens", status: "draft", goal: "Booked visits", createdAt: null }], learnings: [{ learningId: "l1", kind: "preference", text: "No emojis.", createdAt: null }] };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host.calls.length = 0;
  host.answers = { "ads.load": () => OVERVIEW, "ads.briefs": () => PAGE, "ads.brief": () => BRIEF };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function settle() {
  await act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

async function open() {
  act(() => root.render(<AdsPage context={{ companyId: COMPANY } as PluginPageProps["context"]} />));
  await settle();
}

const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name);
const called = (key: string) => host.calls.filter(([k]) => k === key).map(([, p]) => p);
function type(selector: string, value: string) {
  const el = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Paid ads: the Briefs tab", () => {
  it("shows why a source was not checked, and adds a person's competitor link and note", async () => {
    host.answers["ads.add-brief-source"] = () => BRIEF;
    await open();
    expect(container.textContent).toContain("Why not checked: The page needs a login.");
    expect(container.querySelector("a[href^='https://www.facebook.com/ads/library/']")?.getAttribute("href")).toContain("country=ZA");
    type("input[type=url]", "https://www.facebook.com/ads/library/?id=1");
    type("textarea", "They lead with a price.");
    act(() => button("Add source")!.click());
    await settle();
    expect(called("ads.add-brief-source")).toEqual([{ briefId: "b1", source: { type: "competitor_ad", state: "checked", link: "https://www.facebook.com/ads/library/?id=1", note: "They lead with a price.", seenOn: "2026-10-15" } }]);
    expect(called("ads.brief").length).toBe(2);
  });

  it("tells unknown leads from none, and writes money and field names for a person", async () => {
    const verdict = { adExternalId: "1", adName: "Ad 1", windowStart: "2026-10-01", windowEnd: "2026-10-07", verdict: "too_little_data", winner: false, reason: "Too few.", spendMinor: 5000, impressions: 4200, clicks: 130, leads: null, costPerLeadMinor: null, currency: "JPY" };
    host.answers["ads.brief"] = () => ({ ...BRIEF, verdicts: [verdict, { ...verdict, adExternalId: "2", leads: 0 }], missing: ["accountId", "pageId", "draftAds"], inputs: { event: "SCHEDULE" } });
    await open();
    expect(container.textContent).toContain("Spend JPY 5,000, 4,200 impressions, 130 clicks, leads not known.");
    expect(container.textContent).toContain("130 clicks, 0 leads.");
    expect(container.textContent).toContain("Still needed before it can be proposed: ad account, Facebook Page, draft ads.");
    expect(container.textContent).toContain("Schedule");
  });

  it("removes a learning after a yes, and not after a no", async () => {
    host.answers["ads.remove-learning"] = () => ({ learningId: "l1", status: "removed" });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await open();
    act(() => button("Remove")!.click());
    expect(called("ads.remove-learning")).toEqual([]);
    confirm.mockReturnValue(true);
    act(() => button("Remove")!.click());
    await settle();
    expect(called("ads.remove-learning")).toEqual([{ learningId: "l1" }]);
  });

  it("gives the clear button of a failed set to who may clear it, and to nobody else", async () => {
    host.answers["ads.brief"] = () => ({ ...BRIEF, failedSets: [FAILED] });
    await open();
    expect(container.textContent).toContain("Campaign 900");
    expect(container.textContent).toContain("budget is 20000, approved 10000");
    expect(button("I checked it, clear it")).toBeUndefined();
    expect(container.textContent).toContain("Only the company owner or an admin can clear it.");

    act(() => root.unmount());
    root = createRoot(container);
    host.answers["ads.brief"] = () => ({ ...BRIEF, failedSets: [FAILED], canClear: true });
    host.answers["ads.clear-campaign-set"] = () => ({ proposalId: "p1", status: "failed" });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await open();
    act(() => button("I checked it, clear it")!.click());
    await settle();
    expect(called("ads.clear-campaign-set")).toEqual([{ proposalId: "p1" }]);
  });

  it("never says a failed set is paused now, when the read-back found it switched on", async () => {
    const active = { ...FAILED, mismatches: ["the campaign is ACTIVE, not PAUSED"] };
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    host.answers["ads.brief"] = () => ({ ...BRIEF, failedSets: [active], canClear: true });
    await open();
    expect(container.textContent).toContain("the campaign is ACTIVE, not PAUSED");
    expect(container.textContent).not.toMatch(/all paused|still paused|stays paused/i);
    act(() => button("I checked it, clear it")!.click());
    expect(confirm.mock.calls[0]![0]).toContain("Clearing changes nothing in Meta.");
    expect(confirm.mock.calls[0]![0]).not.toMatch(/still paused|stays paused/i);

    act(() => root.unmount());
    root = createRoot(container);
    host.answers["ads.brief"] = () => ({ ...BRIEF, failedSets: [{ ...active, cleared: { by: "user:u1", at: "2026-10-02T00:00:00Z", note: null } }] });
    await open();
    expect(container.textContent).toContain("Cleared");
    expect(container.textContent).not.toMatch(/all paused|still paused|stays paused/i);
  });

  it("says it is loading, then empty, and offers a retry after an error", async () => {
    delete host.answers["ads.briefs"];
    await open();
    expect(container.textContent).toContain("Loading briefs");

    act(() => root.unmount());
    root = createRoot(container);
    host.answers["ads.briefs"] = () => ({ scopeKey: "own", briefs: [], learnings: [] });
    await open();
    expect(container.textContent).toContain("No briefs yet");

    act(() => root.unmount());
    root = createRoot(container);
    host.answers["ads.briefs"] = () => Promise.reject(new Error("The database is away."));
    await open();
    expect(container.textContent).toContain("The database is away.");
    host.answers["ads.briefs"] = () => PAGE;
    act(() => button("Try again")!.click());
    await settle();
    expect(container.textContent).toContain("Spring kitchens");
  });
});

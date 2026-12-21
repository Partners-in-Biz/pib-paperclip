// @vitest-environment jsdom
/**
 * PAR-21663: the Cockpit asks the host's `ui-contributions` for the company being viewed. Calls the shipped
 * `loadRawData` (light and full) and renders the shipped Marketing group with a stubbed `fetch`, then checks the
 * request URL. Dropping the company at any of these call sites fails this spec.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginSidebarProps } from "@paperclipai/plugin-sdk/ui";
import type { LoadResult } from "../src/view.js";

vi.mock("@paperclipai/plugin-sdk/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/plugin-sdk/ui")>()),
  useHostLocation: () => ({ pathname: "/PAR/cockpit", search: "", hash: "" }),
  useHostNavigation: () => ({ navigate: () => {}, resolveHref: (to: string) => to, linkProps: (to: string) => ({ href: to }) }),
}));
vi.mock("../src/ui/data.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/ui/data.js")>()),
  useSidebarView: () => null,
}));

const { loadRawData, clearSidebarCache } = await import("../src/ui/data.js");
const { MarketingNav } = await import("../src/ui/nav.js");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const load: LoadResult = { roles: null, rolesSavedAt: null, settingsSaved: true, snapshots: {}, setupStatuses: {}, own: null, team: null, healthIssueId: null };
let urls: string[] = [];
const realFetch = globalThis.fetch;

beforeEach(() => {
  urls = [];
  delete (globalThis as Record<string, unknown>).__pibUiContributions;
  clearSidebarCache();
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    // A member cannot list the installed plugins, so the Cockpit falls back to ui-contributions.
    if (url === "/api/plugins") return new Response("{}", { status: 403 });
    if (url.startsWith("/api/plugins/ui-contributions")) return new Response(JSON.stringify([{ pluginKey: "partnersinbiz.billing", slots: [{ type: "page" }] }]), { status: 200 });
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as Record<string, unknown>).__pibUiContributions;
});

const contributionUrls = () => urls.filter((u) => u.startsWith("/api/plugins/ui-contributions"));

describe("Cockpit reads ui-contributions for the viewed company (PAR-21663)", () => {
  it("the light load (sidebar, widget) asks for this company", async () => {
    await loadRawData("co-light", async () => load, true);
    expect(contributionUrls()).toEqual(["/api/plugins/ui-contributions?companyId=co-light"]);
    expect(urls).toContain("/api/plugins/partnersinbiz.billing/api/cockpit?companyId=co-light");
  });

  it("the full load (page) asks for this company", async () => {
    await loadRawData("co-full", async () => load, false);
    expect(contributionUrls()).toEqual(["/api/plugins/ui-contributions?companyId=co-full"]);
  });

  it("the Marketing group in the sidebar asks for this company", async () => {
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(MarketingNav, { context: { companyId: "co-nav", companyPrefix: "PAR" } } as PluginSidebarProps)));
    expect(contributionUrls()).toContain("/api/plugins/ui-contributions?companyId=co-nav");
    expect(contributionUrls().every((u) => u.endsWith("?companyId=co-nav"))).toBe(true);
    act(() => root.unmount());
  });
});

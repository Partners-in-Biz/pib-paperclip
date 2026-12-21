// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchUiContributions, useUiContributions, type UiContribution } from "../src/nav.js";
import { ClientWorkspaceBar } from "../src/index.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const listFor: Record<string, UiContribution[]> = {
  "co-a": [{ pluginKey: "partnersinbiz.crm", slots: [{ type: "page" }] }, { pluginKey: "partnersinbiz.social", slots: [{ type: "page" }] }],
  "co-b": [{ pluginKey: "partnersinbiz.billing", slots: [{ type: "page" }] }],
  none: [{ pluginKey: "partnersinbiz.crm", slots: [{ type: "page" }] }],
};

/** Answers per `?companyId=` and records each URL asked for. */
function fakeFetch() {
  const urls: string[] = [];
  const impl = vi.fn(async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    const company = new URL(url, "http://host").searchParams.get("companyId") ?? "none";
    return new Response(JSON.stringify(listFor[company] ?? []), { status: 200 });
  });
  return { urls, impl: impl as unknown as typeof fetch };
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__pibUiContributions;
  vi.unstubAllGlobals();
});

describe("fetchUiContributions per company (PAR-21663)", () => {
  it("sends the companyId and keeps a separate cached list per company", async () => {
    const { urls, impl } = fakeFetch();
    const [a1, b1, a2, b2] = await Promise.all([
      fetchUiContributions("co-a", impl),
      fetchUiContributions("co-b", impl),
      fetchUiContributions("co-a", impl),
      fetchUiContributions("co-b", impl),
    ]);
    expect(urls).toEqual(["/api/plugins/ui-contributions?companyId=co-a", "/api/plugins/ui-contributions?companyId=co-b"]);
    expect(a1?.map((c) => c.pluginKey)).toEqual(["partnersinbiz.crm", "partnersinbiz.social"]);
    expect(b1?.map((c) => c.pluginKey)).toEqual(["partnersinbiz.billing"]);
    expect(a2).toEqual(a1);
    expect(b2).toEqual(b1);
  });

  it("falls back to the company-less call, cached apart from the company lists", async () => {
    const { urls, impl } = fakeFetch();
    await fetchUiContributions("co-a", impl);
    const none = await fetchUiContributions(undefined, impl);
    await fetchUiContributions(null, impl);
    await fetchUiContributions("", impl);
    expect(urls).toEqual(["/api/plugins/ui-contributions?companyId=co-a", "/api/plugins/ui-contributions"]);
    expect(none?.map((c) => c.pluginKey)).toEqual(["partnersinbiz.crm"]);
    // An older bundle on the page still reads the company-less entry from `entry`.
    expect((globalThis as unknown as { __pibUiContributions: { entry?: unknown } }).__pibUiContributions.entry).toBeDefined();
  });

  it("encodes the companyId and asks again after 60 s", async () => {
    vi.useFakeTimers();
    try {
      const { urls, impl } = fakeFetch();
      await fetchUiContributions("a b&c", impl);
      vi.advanceTimersByTime(61_000);
      await fetchUiContributions("a b&c", impl);
      expect(urls).toEqual(["/api/plugins/ui-contributions?companyId=a%20b%26c", "/api/plugins/ui-contributions?companyId=a%20b%26c"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("useUiContributions loads the list for the host company and reloads when it changes", async () => {
    const { urls, impl } = fakeFetch();
    vi.stubGlobal("fetch", impl);
    const seen: Array<UiContribution[] | null | undefined> = [];
    function Probe({ companyId }: { companyId: string }) {
      seen.push(useUiContributions(companyId));
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Probe companyId="co-a" />));
    expect(seen.at(-1)?.map((c) => c.pluginKey)).toEqual(["partnersinbiz.crm", "partnersinbiz.social"]);
    await act(async () => root.render(<Probe companyId="co-b" />));
    expect(seen.at(-1)?.map((c) => c.pluginKey)).toEqual(["partnersinbiz.billing"]);
    expect(urls).toEqual(["/api/plugins/ui-contributions?companyId=co-a", "/api/plugins/ui-contributions?companyId=co-b"]);
    act(() => root.unmount());
  });

  it("ClientWorkspaceBar asks for the tabs of the company it is given", async () => {
    const { urls, impl } = fakeFetch();
    vi.stubGlobal("fetch", impl);
    const client = { kind: "company" as const, id: "acme", name: "Acme Ltd" };
    const linkProps = (to: string) => ({ href: to, onClick: () => {} });
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<ClientWorkspaceBar client={client} active="overview" linkProps={linkProps} ownPath="/crm" companyId="co-b" />));
    expect(urls).toEqual(["/api/plugins/ui-contributions?companyId=co-b"]);
    act(() => root.unmount());
  });
});

// @vitest-environment jsdom
/**
 * SPIKE W1-02 (PAR-20817, never merged), question (a), UI half: the Campaigns component sends Prospecting's page action
 * to the host route and renders the answer. `W1_02_ROUTE_RESPONSE` names the JSON body the real route returned in the
 * server spike (`server/src/__tests__/prospecting-spike-w1-02.test.ts`); without it a same-shape fixture is used.
 */
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ProspectLeadsSpike } from "../src/ui/prospect-leads.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FIXTURE = { data: { leads: [{ id: "cand-1", name: "Ann", email: "ann@acme.test", inCrm: true, suppressed: false }] } };

describe("W1-02 (a) Campaigns page runs partnersinbiz.prospecting's page action", () => {
  it("posts to /api/plugins/partnersinbiz.prospecting/actions/prospecting.leads and renders the rows", async () => {
    const file = process.env.W1_02_ROUTE_RESPONSE;
    const body = file ? JSON.parse(readFileSync(file, "utf8")) : FIXTURE;
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }));
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(createElement(ProspectLeadsSpike, { companyId: "co-1" })));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(calls).toEqual([{ url: "/api/plugins/partnersinbiz.prospecting/actions/prospecting.leads", body: { companyId: "co-1", params: {} } }]);
    const rows = [...container.querySelectorAll("tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent).join(" | "));
    console.log(`[W1-02 a/ui] source=${file ? "real-route-body" : "fixture"} request=${calls[0]!.url} rendered=${JSON.stringify(rows)}`);
    expect(rows.length).toBe(body.data.leads.length);
    expect(rows.length).toBeGreaterThan(0);
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
});

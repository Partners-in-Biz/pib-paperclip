import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const PLUGIN_KEY = "paperclip-kitchen-sink-example";
const TAB_ID = `plugin-tab:${PLUGIN_KEY}:kitchen-sink-side-tab`;
const KITCHEN_SINK = path.resolve(import.meta.dirname, "../../packages/plugins/examples/plugin-kitchen-sink-example");

async function json(response: Awaited<ReturnType<APIRequestContext["get"]>>) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

async function installKitchenSink(request: APIRequestContext) {
  const list = await json(await request.get("/api/plugins"));
  const existing = (Array.isArray(list) ? list : list.plugins ?? []).find((p: { pluginKey?: string }) => p.pluginKey === PLUGIN_KEY);
  if (existing) return existing.id as string;
  const installed = await json(await request.post("/api/plugins/install", { data: { packageName: KITCHEN_SINK, isLocalPath: true } }));
  return installed.id as string;
}

// Real plugin worker + slot discovery + visibility query + task UI.
for (const mobile of [false, true]) {
  test(`?sidePanel= and the page event focus a plugin tab (mobile=${mobile})`, async ({ page, request }, testInfo) => {
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
    const pluginId = await installKitchenSink(request);
    const company = await json(await request.post("/api/companies", { data: { name: `Side panel link ${randomUUID()}` } }));
    const issue = await json(await request.post(`/api/companies/${company.id}/issues`, { data: { title: "Open a plugin tab by link", status: "backlog" } }));
    await json(await request.post(`/api/plugins/${pluginId}/actions/toggle-side-tab`, { data: { companyId: company.id, params: { issueId: issue.id } } }));
    await page.addInitScript(() => localStorage.setItem("paperclip:panel-visible", "false"));
    const events = () => page.evaluate(() => (window as unknown as { __results: unknown[] }).__results);
    await page.addInitScript(() => {
      (window as unknown as { __results: unknown[] }).__results = [];
      window.addEventListener("paperclip:task-side-panel:result", (e) => (window as unknown as { __results: unknown[] }).__results.push((e as CustomEvent).detail));
    });

    // Link: opens the panel on the tab and removes the param without a history entry.
    await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}`);
    await expect(page.getByRole("heading", { name: issue.title, exact: true })).toBeVisible();
    const historyBefore = await page.evaluate(() => history.length);
    await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}?sidePanel=${encodeURIComponent(TAB_ID)}`);
    const tab = mobile
      ? page.getByTestId("mobile-task-side-panel").getByRole("tabpanel", { name: "Kitchen Sink" })
      : page.getByRole("tab", { name: "Kitchen Sink", exact: true });
    await expect(tab).toBeVisible();
    if (!mobile) await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => new URL(page.url()).searchParams.has("sidePanel")).toBe(false);
    expect(await page.evaluate(() => history.length)).toBeLessThanOrEqual(historyBefore + 1);
    await expect.poll(events).toContainEqual({ tabId: TAB_ID, outcome: "opened" });
    await page.screenshot({ path: testInfo.outputPath(`side-panel-link-${mobile ? 390 : 1440}.png`), fullPage: true });

    // Malformed value: ignored, removed.
    await page.goto(`/${company.issuePrefix}/issues/${issue.identifier}?sidePanel=nonsense`);
    await expect(page.getByRole("heading", { name: issue.title, exact: true })).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.has("sidePanel")).toBe(false);

    // Event: accepted synchronously; a tab that is hidden is reported unavailable after 15 s.
    await json(await request.post(`/api/plugins/${pluginId}/actions/toggle-side-tab`, { data: { companyId: company.id, params: { issueId: issue.id } } }));
    // A fresh load, so no stale "visible" answer is cached.
    await page.reload();
    await expect(page.getByRole("heading", { name: issue.title, exact: true })).toBeVisible();
    const accepted = await page.evaluate((tabId) => {
      const detail = { tabId, accepted: false };
      window.dispatchEvent(new CustomEvent("paperclip:task-side-panel:open", { detail }));
      return detail.accepted;
    }, TAB_ID);
    expect(accepted).toBe(true);
    await expect.poll(events, { timeout: 20_000 }).toContainEqual({ tabId: TAB_ID, outcome: "unavailable" });
  });
}

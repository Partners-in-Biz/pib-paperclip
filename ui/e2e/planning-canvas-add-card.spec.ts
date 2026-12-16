import path from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { buildPlanningCanvasSeed } from "./planning-canvas-seed";

/**
 * Add card picker against the real CRM plugin (PAR-14417, release check PAR-14427). Run after
 * `pnpm --filter @partnersinbiz/plugin-crm build`:
 *   npx playwright test --config tests/e2e/playwright-planning-canvas-add-card.config.ts --workers=1
 * Real server, real CRM worker, real `canvas.cards.search`; the board is reloaded so the card comes
 * back through op-store hydration, not from client state.
 */
const VIEWPORT = '[data-testid="planning-canvas-viewport"]';
const CRM_KEY = "partnersinbiz.crm";
const CRM_PATH = path.resolve(import.meta.dirname, "../../packages/plugins/plugin-crm");

async function ok(response: Awaited<ReturnType<APIRequestContext["get"]>>) {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

async function installCrm(request: APIRequestContext) {
  const list = await ok(await request.get("/api/plugins"));
  const existing = (Array.isArray(list) ? list : list.plugins ?? []).find((p: { pluginKey?: string }) => p.pluginKey === CRM_KEY);
  if (existing) return existing.id as string;
  const installed = await ok(await request.post("/api/plugins/install", { data: { packageName: CRM_PATH, isLocalPath: true } }));
  return installed.id as string;
}

type BoardItem = { kind: string | null; deletedAt: string | null; data: { title?: string; data?: Record<string, unknown> } };

test("CRM company and contact search in Add card finds records and places a live card", async ({ page, request }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const pluginId = await installCrm(request);
  const company = await ok(await request.post("/api/companies", { data: { name: `Canvas Add card ${Date.now()}` } }));
  const name = `Acme Holdings ${Date.now()}`;
  await ok(await request.post(`/api/plugins/${pluginId}/actions/crm.create-company`, { data: { companyId: company.id, params: { name } } }));
  const contactName = `Jane Doe ${Date.now()}`;
  await ok(await request.post(`/api/plugins/${pluginId}/actions/crm.create-contact`, { data: { companyId: company.id, params: { name: contactName } } }));
  const board = await ok(await request.post(`/api/companies/${company.id}/planning-canvases`, {
    data: { title: "Add card board", description: "", data: buildPlanningCanvasSeed({ nodes: 1 }) },
  }));

  await page.addInitScript((id) => localStorage.setItem("paperclip.selectedCompanyId", id), company.id);
  await page.goto(`/${company.issuePrefix}/planning-canvas`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(VIEWPORT);

  const searches: Array<Record<string, unknown>> = [];
  const found = new Map<string, string>();
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().includes("/canvas.cards.search")) searches.push(req.postDataJSON());
  });
  page.on("response", async (res) => {
    if (!res.url().includes("/canvas.cards.search") || !res.ok()) return;
    const body = await res.json().catch(() => null);
    for (const c of body?.data?.cards ?? []) found.set(c.title, c.id);
  });

  // Contact tab: the real plugin answers for the slot id.
  await page.getByRole("button", { name: "Add live card" }).click();
  await page.getByRole("tab", { name: "contact", exact: true }).click();
  await page.getByLabel("Search", { exact: true }).fill("Jane");
  await expect(page.getByRole("button", { name: new RegExp(contactName) })).toBeVisible({ timeout: 20_000 });

  // Company tab: find the record and place it.
  await page.getByRole("tab", { name: "company", exact: true }).click();
  await page.getByLabel("Search", { exact: true }).fill("Acme");
  const row = page.getByRole("button", { name: new RegExp(name) });
  await expect(row).toBeVisible({ timeout: 20_000 });
  expect(searches.map((s) => (s.params as { type?: string } | undefined)?.type ?? s.type)).toEqual(expect.arrayContaining(["card-contact", "card-company"]));
  await row.click();

  // The server stores exactly plugin, type and assetId (and empty props), no title.
  await expect.poll(async () => {
    const body = await ok(await request.get(`/api/companies/${company.id}/planning-canvases/${board.id}`));
    const items: BoardItem[] = body.items ?? [];
    return items.filter((i) => i.kind === "embed" && !i.deletedAt).map((i) => ({ title: i.data.title ?? "", data: i.data.data }));
  }, { timeout: 15_000 }).toEqual([{ title: "", data: { plugin: CRM_KEY, type: "card-company", assetId: found.get(name), props: {} } }]);
  expect(found.get(name)).toBeTruthy();

  // Reload: the card comes back from the op store and the CRM slot renders it.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(VIEWPORT);
  const card = page.locator(`[data-canvas-embed="${CRM_KEY}"]`);
  await expect(card).toHaveCount(1, { timeout: 20_000 });
  await expect(card).toContainText(name, { timeout: 20_000 });
  await expect(page.getByText("Plugin not installed")).toHaveCount(0);
  await page.screenshot({ path: path.join(process.env.PLANNING_CANVAS_SHOTS_DIR ?? "test-results", "add-card-crm-1440.png") });
});

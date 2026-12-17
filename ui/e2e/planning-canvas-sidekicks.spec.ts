import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { buildPlanningCanvasSeed } from "./planning-canvas-seed";

/**
 * Sidekick picker and presets (PAR-19776). Run:
 *   npx playwright test --config tests/e2e/playwright-planning-canvas-sidekicks.config.ts --workers=1
 * Seed: fresh company, one board, three company presets with stress data (a 60-character name with no spaces, a
 * name with markup, a 2000-character instruction). Opens the chat panel and the Manage dialog, scans five widths
 * for overflow, writes 1440 and 390 screenshots.
 */
const VIEWPORT = '[data-testid="planning-canvas-viewport"]';
const WIDTHS = [1440, 1280, 1024, 768, 390];

test("sidekick picker lists presets as text and Manage fits every width", async ({ page }) => {
  test.setTimeout(180_000);
  const dir = process.env.PLANNING_CANVAS_SHOTS_DIR ?? path.join("test-results", "planning-canvas-sidekicks");
  fs.mkdirSync(dir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  const company = await (await page.request.post("/api/companies", { data: { name: `Canvas Sidekicks ${Date.now()}` } })).json();
  const seeded = await page.request.post(`/api/companies/${company.id}/planning-canvases`, {
    data: { title: "Sidekick board", description: "", data: buildPlanningCanvasSeed({ nodes: 1 }) },
  });
  expect(seeded.ok(), await seeded.text()).toBe(true);
  const presets = [
    { name: "W".repeat(60), instruction: "Long name, no spaces." },
    { name: "<img src=x onerror=alert(1)> **bold**", instruction: "Markup in a name." },
    { name: "Long instruction", instruction: "word ".repeat(400).trim() },
  ];
  for (const p of presets) {
    const res = await page.request.post(`/api/companies/${company.id}/planning-canvases/sidekicks`, { data: { ...p, icon: "sparkles" } });
    expect(res.ok(), await res.text()).toBe(true);
  }
  await page.addInitScript((id) => localStorage.setItem("paperclip.selectedCompanyId", id), company.id);
  await page.goto(`/${company.issuePrefix}/planning-canvas`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(VIEWPORT);
  await page.getByTestId("canvas-chat-open").click();

  const picker = page.getByRole("combobox", { name: "Sidekick" });
  await expect(picker.locator("option")).toHaveCount(1 + 4 + 3);
  await expect(picker.locator("img")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Manage" })).toBeVisible();

  let hits = 0;
  const scan = async (label: string, root: string) => {
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: width >= 1024 ? 900 : 844 });
      await page.waitForTimeout(400);
      const found = await page.evaluate((sel) => {
        const out: string[] = [];
        const de = document.documentElement;
        if (de.scrollWidth > de.clientWidth) out.push(`page-scroll ${de.scrollWidth}>${de.clientWidth}`);
        for (const el of document.querySelectorAll(`${sel} *`)) {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          if (cs.display === "none" || cs.visibility === "hidden" || r.width === 0 || r.height === 0 || el.closest("svg, .sr-only")) continue;
          if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim())) continue;
          if (el.scrollWidth <= el.clientWidth + 1 || cs.overflowX === "auto" || cs.overflowX === "scroll" || cs.textOverflow === "ellipsis") continue;
          out.push(`${el.tagName.toLowerCase()} ${el.scrollWidth}>${el.clientWidth} "${el.textContent?.trim().slice(0, 40)}"`);
        }
        return out;
      }, root);
      hits += found.length;
      console.log(`OVERFLOW ${label} @${width}: ${found.length} hit(s) ${found.join(" | ")}`);
      if (width === 1440 || width === 390) await page.screenshot({ path: path.join(dir, `sidekicks-${label}-${width}.png`) });
    }
  };
  await scan("chat", '[data-testid="canvas-chat-panel"]');
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.getByRole("button", { name: "Manage" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByTestId("canvas-sidekick-row")).toHaveCount(3);
  await expect(dialog.locator("img")).toHaveCount(0);
  await expect(dialog.getByText("<img src=x onerror=alert(1)> **bold**")).toBeVisible();
  await scan("manage", '[role="dialog"]');
  await dialog.getByRole("button", { name: "New preset" }).click();
  await scan("form", '[role="dialog"]');
  console.log(`OVERFLOW-CHECK: ${hits === 0 ? "PASS (0 hits)" : `FAIL (${hits} hits)`} widths ${WIDTHS.join("/")} pages 3`);
  expect(hits).toBe(0);
});

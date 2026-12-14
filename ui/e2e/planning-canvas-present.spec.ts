import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { buildPlanningCanvasSeed } from "./planning-canvas-seed";

/**
 * Frame order and present mode (PAR-19771). Run:
 *   npx playwright test --config tests/e2e/playwright-planning-canvas-present.config.ts --workers=1
 * Seed: a 5-frame board "Deck" (long names, a big table in frame 2), created through the ops route.
 * Writes 1440 and 390 present-mode screenshots to PLANNING_CANVAS_SHOTS_DIR and prints an OVERFLOW-CHECK line.
 */
const VIEWPORT = '[data-testid="planning-canvas-viewport"]';
const WIDTHS = [1440, 1280, 1024, 768, 390];
const NAMES = [
  "Intro",
  "Quarterly results with a very long frame name that has to truncate inside the header without spilling",
  "Roadmap",
  "Risks and mitigations",
  "Thanks",
];

const frame = (i: number) => ({
  op: "add",
  item: { itemType: "node", key: `frame-${i}`, kind: "frame", x: i * 700, y: 0, width: 640, height: 400, zIndex: 1, color: "slate", title: NAMES[i], content: "" },
});

test("reorder frames, present with the keyboard, and stay inside 390 px", async ({ page }) => {
  test.setTimeout(240_000);
  const dir = process.env.PLANNING_CANVAS_SHOTS_DIR ?? path.join("test-results", "planning-canvas-present");
  fs.mkdirSync(dir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  const company = await (await page.request.post("/api/companies", { data: { name: `Canvas Present ${Date.now()}` } })).json();
  const created = await (await page.request.post(`/api/companies/${company.id}/planning-canvases`, {
    data: { title: "Deck", description: "", data: buildPlanningCanvasSeed({ nodes: 0 }) },
  })).json();
  const columns = Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, name: `Column ${i + 1} with a long header`, type: "text" }));
  const rows = Array.from({ length: 12 }, (_, r) => ({ id: `r${r}`, cells: Object.fromEntries(columns.map((c) => [c.id, `Row ${r + 1} value for ${c.id}`])) }));
  const ops = [
    ...NAMES.map((_, i) => frame(i)),
    { op: "add", item: { itemType: "node", key: "tbl", kind: "table", x: 720, y: 40, width: 560, height: 320, zIndex: 10, color: "slate", title: "", content: "", data: { columns, rows } } },
  ];
  const res = await page.request.post(`/api/companies/${company.id}/planning-canvases/${created.id}/ops`, { data: { ops, clientBatchId: `seed-present-${Date.now()}` } });
  expect(res.ok(), await res.text()).toBe(true);
  await page.addInitScript((id) => localStorage.setItem("paperclip.selectedCompanyId", id), company.id);
  await page.goto(`/${company.issuePrefix}/planning-canvas`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(VIEWPORT);
  await page.waitForTimeout(800);

  // Order: position by default; moving "Thanks" up writes slideOrder.
  await page.getByRole("button", { name: "Slides", exact: true }).click();
  const list = page.getByTestId("frame-order-list");
  await expect(list.locator("li")).toHaveCount(5);
  await expect(list.locator("li").last()).toContainText("Thanks");
  await page.getByRole("button", { name: "Move Thanks up" }).click();
  await expect(list.locator("li").nth(3)).toContainText("Thanks");
  await page.waitForTimeout(1500);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(VIEWPORT);
  await page.getByRole("button", { name: "Slides", exact: true }).click();
  await expect(page.getByTestId("frame-order-list").locator("li").nth(3)).toContainText("Thanks");
  console.log("FLOW order: reorder persists across reload");

  // Present with the keyboard.
  await page.getByTitle("Present frames as slides").click();
  const title = page.getByTestId("present-title");
  const pos = page.getByTestId("present-position");
  await expect(pos).toHaveText("1 / 5");
  await expect(title).toHaveText("Intro");
  await page.keyboard.press("ArrowRight");
  await expect(title).toContainText("Quarterly results");
  await expect(page.getByRole("dialog", { name: "Present" }).getByRole("table")).toBeVisible();
  await page.screenshot({ path: path.join(dir, "present-1440.png") });
  await page.keyboard.press("Space");
  await page.keyboard.press("PageDown");
  await expect(title).toHaveText("Thanks");
  await page.keyboard.press("PageUp");
  await page.keyboard.press("ArrowLeft");
  await expect(pos).toHaveText("2 / 5");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("planning-canvas-present")).toBeHidden();
  console.log("FLOW keys: right, space, pagedown, pageup, left, esc");

  // 390 px and the overflow check, in present mode.
  await page.getByTitle("Present frames as slides").click();
  await page.keyboard.press("ArrowRight");
  let hits = 0;
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: width >= 1024 ? 900 : 844 });
    await page.waitForTimeout(400);
    const found = await page.evaluate(() => {
      const out: string[] = [];
      const de = document.documentElement;
      if (de.scrollWidth > de.clientWidth) out.push(`page-scroll ${de.scrollWidth}>${de.clientWidth}`);
      for (const el of document.querySelectorAll('[data-testid="planning-canvas-present"], [data-testid="planning-canvas-present"] *')) {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if (cs.display === "none" || cs.visibility === "hidden" || r.width === 0 || el.closest("svg, .sr-only, [data-testid=present-stage]")) continue;
        if (r.right > window.innerWidth + 1 || r.left < -1) out.push(`offscreen ${el.tagName.toLowerCase()} ${Math.round(r.left)}..${Math.round(r.right)}`);
      }
      return out;
    });
    hits += found.length;
    console.log(`OVERFLOW present @${width}: ${found.length} hit(s) ${found.join(" | ")}`);
    if (width === 390) await page.screenshot({ path: path.join(dir, "present-390.png") });
  }
  console.log(`OVERFLOW-CHECK: ${hits === 0 ? "PASS (0 hits)" : `FAIL (${hits} hits)`} widths ${WIDTHS.join("/")} pages 1`);
  expect(hits).toBe(0);
});

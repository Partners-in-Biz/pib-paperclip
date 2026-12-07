import { describe, expect, it } from "vitest";
import { moneyPageHtml, moneyPageLines, scoreMoneyPage } from "../src/engine/rubric.js";

const answer = (q: string) => `<h2>${q}</h2><p>${"A clear direct answer in plain words that a customer can read quickly and trust. ".repeat(2)}</p>`;

const GOOD = `<title>Plumber in Pretoria: how to choose one</title><h1>Who should I hire as a plumber in Pretoria?</h1>
<p>Short answer first.</p>
<h2>How to choose a plumber: what to ask before you hire</h2><p>Ask about registration, insurance and a written quote before the work starts.</p>
${answer("How much does a plumber cost in Pretoria?")}${answer("When should I call a plumber?")}${answer("Do I need a registered plumber?")}
<blockquote>Fixed our geyser the same day. 5 stars from a customer in Waterkloof.</blockquote>
<a href="tel:+27120000000">Call us now</a>`;

describe("scoreMoneyPage (advice only)", () => {
  it("passes a page with service and city in title and H1, 3 Q&A blocks, hiring criteria, a tel: CTA and proof", () => {
    const r = scoreMoneyPage(GOOD, { service: "plumber", city: "Pretoria" });
    expect(r).toMatchObject({ pass: true, passed: 5, total: 5 });
    expect(moneyPageLines(r)[0]).toContain("5/5 passes");
  });

  it("fails each check on its own and says what to add", () => {
    const base = { service: "plumber", city: "Pretoria" };
    expect(scoreMoneyPage(GOOD.replace(/Pretoria/g, "town"), base).checks.find((c) => c.id === "service-city-heading")!.ok).toBe(false);
    expect(scoreMoneyPage(GOOD.replace(/<h2>(How much|When should|Do I need)([^<]*)\?<\/h2>/g, "<h2>Note: $1$2.</h2>").replace("How to choose a plumber: what to ask before you hire", "Our hiring checklist"), base).checks.find((c) => c.id === "qa-blocks")!.ok).toBe(false);
    expect(scoreMoneyPage(GOOD.replace('<a href="tel:+27120000000">Call us now</a>', ""), base).checks.find((c) => c.id === "cta")!.ok).toBe(false);
    expect(scoreMoneyPage(GOOD.replace(/<blockquote>.*<\/blockquote>/, ""), base).checks.find((c) => c.id === "proof")!.ok).toBe(false);
    const bare = scoreMoneyPage("<title>Plumber Pretoria</title><h1>Plumber Pretoria</h1><p>We fix pipes.</p>", base);
    expect(bare.pass).toBe(false);
    expect(bare.passed).toBeLessThan(bare.total);
    const lines = moneyPageLines(bare).join("\n");
    expect(lines).toContain("has gaps");
    expect(lines).toContain("Money-page note:");
  });

  it("does not count the title and H1 check without a service and a city", () => {
    const r = scoreMoneyPage(GOOD, {});
    expect(r.total).toBe(4);
    expect(r.pass).toBe(true);
    expect(moneyPageLines(r).join("\n")).toContain("were not checked");
  });

  it("reads a preview's title and H1 together with its body, and skips a preview without a body", () => {
    expect(moneyPageHtml({ title: "T" })).toBeNull();
    expect(moneyPageHtml({ title: "Plumber Pretoria", h1: "Hire a plumber", bodyHtml: "<p>x</p>" })).toBe("<title>Plumber Pretoria</title><h1>Hire a plumber</h1><p>x</p>");
  });
});

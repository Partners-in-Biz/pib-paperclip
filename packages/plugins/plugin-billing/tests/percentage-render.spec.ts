/** Percentage lines on printed documents (PAR-19491): PDF spec, HTML, source sections and the email source plan. */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { documentPdfSpec, renderDocument, type DocView } from "../src/documents.js";
import { buildInvoiceHtml } from "../src/domain.js";
import { planSourceFiles, distinctSourceFiles, MAIL_ATTACHMENT_BUDGET_BYTES } from "../src/line-sources.js";
import { computeDocument } from "../src/money.js";

const MB = 1024 * 1024;
const R2_KEY = "billing/co-1/line_source/2026-12/abc-nov-pnl.csv";

function build(opts: { percentage: boolean; includeVat?: boolean; baseMinor?: number; rateBp?: number }): DocView {
  const rateBp = opts.rateBp ?? 1_500;
  const baseMinor = opts.baseMinor ?? 10_000_000;
  const pctAmount = Math.round((baseMinor * rateBp) / 10_000);
  const raw = [
    { quantity: 2, unitAmountMinor: 50_000, taxCode: "za_std_15" as const },
    ...(opts.percentage ? [{ quantity: 1, unitAmountMinor: pctAmount, taxCode: "za_std_15" as const }] : []),
  ];
  const totals = computeDocument(raw, { pricesIncludeVat: opts.includeVat ?? false });
  return {
    kind: "invoice", number: "LUM-002", status: "sent", currency: "ZAR", issuedAt: "2026-12-01T00:00:00Z", dueAt: "2026-12-15T00:00:00Z",
    sender: { name: "PiB" }, customer: { name: "Covalonic" },
    lines: totals.lines.map((l, i) => ({
      description: i === 0 ? "Retainer" : "Profit share November", quantity: raw[i]!.quantity, unitAmountMinor: raw[i]!.unitAmountMinor, ...l,
      ...(i === 1 ? { lineKind: "percentage" as const, percentRateBp: rateBp, baseKind: "gross_profit", baseAmountMinor: baseMinor, sourceLabel: "Nov 2026 P&L", sourceFileName: "nov-pnl.csv", sourceRef: "PAR-19345", sourceUrl: "https://reports.example.com/nov" } : {}),
    })),
    groups: totals.groups, subtotalMinor: totals.subtotalMinor, vatMinor: totals.vatMinor, totalMinor: totals.totalMinor,
    pricesIncludeVat: opts.includeVat ?? false, legacy: false,
  };
}

describe("PDF percentage lines", () => {
  it("fixed-only documents keep today's headers, widths and rows", () => {
    const spec = documentPdfSpec(build({ percentage: false }));
    const cols = spec.columns as Array<{ label: string; width: number }>;
    expect(cols.slice(0, 3).map((c) => [c.label, c.width])).toEqual([["Description", 46], ["Qty", 7], ["Unit", 15]]);
    expect(spec.sections!.map((s) => s.heading)).not.toContain("Supporting sources");
  });

  it("percentage lines show rate, base and source; the VAT column still holds the VAT rate", () => {
    const view = build({ percentage: true });
    const spec = documentPdfSpec(view);
    const cols = spec.columns as Array<{ key: string; label: string; width: number }>;
    expect(cols.slice(0, 3).map((c) => [c.label, c.width])).toEqual([["Description", 43], ["Qty / Rate", 9], ["Unit / Base", 16]]);
    const row = spec.rows![1] as Record<string, string>;
    expect(row.description).toBe("Profit share November\n15% of Gross profit (R 100,000.00) · Source: Nov 2026 P&L");
    expect(row.quantity).toBe("15%");
    expect(row.unit).toBe("R 100,000.00");
    expect((spec.rows![0] as Record<string, string>).quantity).toBe("2");
    expect(JSON.stringify(spec.rows!.map((r) => (r as Record<string, string>).vat ?? ""))).toContain("15");
    const sources = spec.sections!.find((s) => s.heading === "Supporting sources")!;
    expect(sources.lines).toEqual(["Profit share November: Nov 2026 P&L · File: nov-pnl.csv · Ref: PAR-19345 · https://reports.example.com/nov"]);
    expect(JSON.stringify(spec)).not.toContain(R2_KEY);
  });

  it("VAT-inclusive documents say so in the Unit header", () => {
    const cols = documentPdfSpec(build({ percentage: true, includeVat: true })).columns as Array<{ label: string }>;
    expect(cols[2]!.label).toBe("Unit (incl. VAT) / Base");
  });

  it("a long link is not printed", () => {
    const view = build({ percentage: true });
    view.lines[1]!.sourceUrl = `https://reports.example.com/${"x".repeat(200)}`;
    expect(JSON.stringify(documentPdfSpec(view).sections)).not.toContain("xxxxxxxx");
  });

  it("12.25% and R 9,876,543.21 do not wrap in Qty or Unit, with and without the VAT column (measured in points)", async () => {
    const require = createRequire(createRequire(import.meta.url).resolve("@partnersinbiz/pib-plugin-kit"));
    // pdf-lib is the kit's own dependency; the typed shape below is all this test uses.
    const { PDFDocument, StandardFonts } = require("pdf-lib") as {
      PDFDocument: { create(): Promise<{ embedFont(name: unknown): Promise<{ widthOfTextAtSize(text: string, size: number): number }> }> };
      StandardFonts: { Helvetica: unknown };
    };
    const font = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
    const printable = 595.28 - 2 * 48;
    for (const includeVat of [false, true]) {
      for (const vatColumn of [true, false]) {
        const view = build({ percentage: true, includeVat, baseMinor: 987_654_321, rateBp: 1_225 });
        if (!vatColumn) Object.assign(view, { legacy: true, vatMinor: 0 });
        const spec = documentPdfSpec(view);
        const cols = spec.columns as Array<{ key: string; width: number }>;
        expect(cols.some((c) => c.key === "vat")).toBe(vatColumn);
        const weight = cols.reduce((n, c) => n + c.width, 0);
        const row = spec.rows![1] as Record<string, string>;
        expect(row.quantity).toBe("12.25%");
        expect(row.unit).toBe("R 9,876,543.21");
        for (const key of ["quantity", "unit"]) {
          const room = (cols.find((c) => c.key === key)!.width / weight) * printable - 12;
          expect(font.widthOfTextAtSize(row[key]!, 9.5), `${key} (vat column ${vatColumn})`).toBeLessThanOrEqual(room);
        }
        expect(Buffer.from((await renderDocument(view)).subarray(0, 5)).toString()).toBe("%PDF-");
      }
    }
  });
});

describe("HTML percentage lines", () => {
  const base = { number: "LUM-002", status: "sent", currency: "ZAR", sender: { name: "PiB" }, customer: { name: "Covalonic" }, dueAt: null };
  it("fixed-only HTML keeps Qty / Unit and has no sources block", () => {
    const html = buildInvoiceHtml({ ...base, lines: [{ description: "Retainer", quantity: 2, unitAmountMinor: 50_000 }] });
    expect(html).toContain('<th class="num">Qty</th><th class="num">Unit</th>');
    expect(html).not.toContain("Supporting sources");
  });
  it("percentage HTML shows rate, base, sources and escapes, with no storage key", () => {
    const html = buildInvoiceHtml({
      ...base,
      lines: [{ description: "Share <b>", quantity: 1, unitAmountMinor: 1_500_000, lineKind: "percentage", percentRateBp: 1_500, baseKind: "attributed_revenue", baseAmountMinor: 10_000_000, sourceLabel: "P&L", sourceFileName: "nov.csv" }],
    });
    expect(html).toContain("Qty / Rate");
    expect(html).toContain("Unit / Base");
    expect(html).toContain("15% of Attributed revenue (R 100,000.00) · Source: P&amp;L");
    expect(html).toContain("Supporting sources");
    expect(html).toContain("Share &lt;b&gt;");
    expect(html).not.toContain(R2_KEY);
  });
});

describe("email source plan", () => {
  const file = (n: number, mb: number) => ({ key: `k${n}`, name: `f${n}.csv`, mime: "text/csv", bytes: mb * MB });
  it("2 x 8 MB: one attached, one linked, total within 14 MB", () => {
    const plan = planSourceFiles([file(1, 8), file(2, 8)], 100_000);
    expect(plan.attach.map((f) => f.key)).toEqual(["k1"]);
    expect(plan.link.map((f) => f.key)).toEqual(["k2"]);
    expect(100_000 + plan.attach.reduce((n, f) => n + f.bytes, 0)).toBeLessThanOrEqual(MAIL_ATTACHMENT_BUDGET_BYTES);
  });
  it("a later, smaller file still attaches; the same file on two lines counts once", () => {
    expect(planSourceFiles([file(1, 8), file(2, 8), file(3, 1)], 0).attach.map((f) => f.key)).toEqual(["k1", "k3"]);
    expect(distinctSourceFiles([{ source_file_key: "a", source_file_bytes: 5 }, { source_file_key: "a" }, { source_file_key: null }])).toHaveLength(1);
  });
});

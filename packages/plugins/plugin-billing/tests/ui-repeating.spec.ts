import { describe, expect, it } from "vitest";
import { repeatingRows } from "../src/ui/repeating.js";
import type { Invoice, Recurring } from "../src/ui/types.js";

const fmt = { money: (m: number, c: string) => `${c} ${m / 100}`, fmtDate: (d: string | null | undefined) => `d:${d}` };
const inv = (o: Partial<Invoice>): Invoice => ({ id: "i1", number: "INV-1", status: "sent", currency: "ZAR", customerRef: "c1", customerName: "Acme", totalMinor: 100000, ...o });
const rec = (o: Partial<Recurring>): Recurring => ({ id: "r1", templateInvoiceId: "i1", frequency: "monthly", nextRunAt: "2026-12-25", isActive: true, autoSend: false, endsAt: null, ...o });

describe("repeatingRows", () => {
  it("maps an active row with the first non-empty note line", () => {
    const [row] = repeatingRows([rec({})], [inv({ notes: "\n  Hosting plan \nsecond" })], fmt);
    expect(row).toMatchObject({ customer: "Acme", number: "INV-1", what: "Hosting plan", amount: "ZAR 1000 monthly", status: "active", next: "d:2026-12-25" });
  });
  it("falls back for a draft with no number or notes", () => {
    const [row] = repeatingRows([rec({})], [inv({ number: null, status: "draft", notes: null, customerName: null })], fmt);
    expect(row!.number).toBe("Draft");
    expect(row!.customer).toBe("c1");
    expect(row!.what).toBe("Copy of this draft, same lines each time");
  });
  it("shows a dash when paused and adds until / sends itself", () => {
    const [p] = repeatingRows([rec({ isActive: false })], [inv({})], fmt);
    expect(p).toMatchObject({ status: "paused", next: "—" });
    const [a] = repeatingRows([rec({ endsAt: "2027-01-01", autoSend: true })], [inv({})], fmt);
    expect(a!.next).toBe("d:2026-12-25 · until d:2027-01-01 · sends itself");
  });
  it("copes with a template missing from the snapshot", () => {
    const [row] = repeatingRows([rec({})], [], fmt);
    expect(row).toMatchObject({ customer: "—", number: "the invoice", amount: "—", what: "Invoice not in view" });
  });
});

import { invoiceNumberLabel } from "../invoice-number.js";
import type { Invoice, Recurring } from "./types.js";

export interface RepeatingRow {
  id: string;
  customer: string;
  number: string;
  what: string;
  amount: string;
  status: "active" | "paused";
  next: string;
}

/** One table row per repeating invoice, read from the template invoice already in the snapshot. */
export function repeatingRows(
  recurring: Recurring[],
  invoices: Invoice[],
  fmt: { money: (minor: number, currency: string) => string; fmtDate: (value: string | null | undefined) => string },
): RepeatingRow[] {
  return recurring.map((r) => {
    const inv = invoices.find((i) => i.id === r.templateInvoiceId);
    const note = inv?.notes?.split("\n").map((l) => l.trim()).find(Boolean);
    return {
      id: r.id,
      customer: inv ? (inv.customerName ?? inv.customerRef) : "—",
      number: inv ? invoiceNumberLabel(inv.number) : "the invoice",
      what: note ?? (inv ? `Copy of this ${inv.status === "draft" ? "draft" : "invoice"}, same lines each time` : "Invoice not in view"),
      amount: inv ? `${fmt.money(inv.totalMinor, inv.currency)} ${r.frequency}` : "—",
      status: r.isActive ? "active" : "paused",
      next: `${r.isActive ? fmt.fmtDate(r.nextRunAt) : "—"}${r.endsAt ? ` · until ${fmt.fmtDate(r.endsAt)}` : ""}${r.autoSend ? " · sends itself" : ""}`,
    };
  });
}

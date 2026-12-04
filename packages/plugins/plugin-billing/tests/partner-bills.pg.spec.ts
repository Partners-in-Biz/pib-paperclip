/**
 * Sent invoices to a linked partner workspace become draft bills there (PAR-16412), with void and payment sync,
 * against real Postgres and the host's SQL guard.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import plugin from "../src/worker.js";
import { getInvoice } from "../src/db.js";
import { mirrorInvoiceToPartner, PARTNER_BINDING_EVENT } from "../src/partner-bills.js";
import { COMPANY, embeddedAvailable, R2_SETTINGS, seedClient, SETTINGS, startHarness, userContext, type Harness } from "./helpers/harness.js";

const NAMESPACE = "plugin_billing_287195dc99";
const PARTNER = "22222222-2222-2222-2222-222222222222";
const STRANGER = "33333333-3333-3333-3333-333333333333";
const LINK = "link-1";

const available = await embeddedAvailable();
describe.skipIf(!available)("partner invoice to received bill (postgres)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
    await plugin.definition.setup(h.ctx);
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });

  beforeEach(async () => {
    await h.reset();
    h.config.set(COMPANY, { ...SETTINGS, reviewerUserId: "user-9", r2: R2_SETTINGS });
    h.config.set(PARTNER, { ...SETTINGS, reviewerUserId: "user-p", r2: R2_SETTINGS });
    await seedClient(h, { id: "crm-partner", name: "Partner Co", kind: "company" });
    await seedClient(h, { id: "crm-plain", name: "Plain Co", kind: "company" });
  });

  /** What the Partners plugin emits when a person binds a CRM company to the link. */
  async function bind(input: { companyId: string; partnerCompanyId: string; crmCompanyId: string; autoMirrorInvoices?: boolean; bound?: boolean; eventCompanyId?: string }) {
    await h.deliver(PARTNER_BINDING_EVENT, input.eventCompanyId ?? input.companyId, {
      linkId: LINK,
      companyId: input.companyId,
      partnerCompanyId: input.partnerCompanyId,
      crmCompanyId: input.crmCompanyId,
      crmCompanyName: "Partner Co",
      autoMirrorInvoices: input.autoMirrorInvoices ?? true,
      bound: input.bound ?? true,
    });
  }

  async function sentInvoice(customerRef = "crm-partner") {
    const invoice = await h.call<{ id: string }>("billing.create-invoice", { currency: "ZAR", customerKind: "company", customerRef });
    await h.call("billing.add-line", { invoiceId: invoice.id, description: "SEO sprint", quantity: 2, unitAmountMinor: 50_000 });
    await h.call("billing.add-line", { invoiceId: invoice.id, description: "Hosting", quantity: 1, unitAmountMinor: 20_000, taxCode: "za_zero" });
    await h.call("billing.mark-sent", { invoiceId: invoice.id });
    return (await getInvoice(h.ctx, invoice.id))!;
  }

  const bills = async (companyId: string) =>
    (await h.client.query(`SELECT * FROM ${NAMESPACE}.bills WHERE company_id = $1 ORDER BY created_at`, [companyId])).rows as Array<Record<string, any>>;
  const billLines = async (billId: string) =>
    (await h.client.query(`SELECT description, quantity, unit_amount_minor, tax_code FROM ${NAMESPACE}.bill_lines WHERE bill_id = $1 ORDER BY description`, [billId])).rows as Array<Record<string, any>>;

  it("drafts the sent invoice as a bill in the partner workspace, once, and opens the partner's approval", async () => {
    await bind({ companyId: COMPANY, partnerCompanyId: PARTNER, crmCompanyId: "crm-partner" });
    await bind({ companyId: PARTNER, partnerCompanyId: COMPANY, crmCompanyId: "crm-pib-at-partner" });
    const invoice = await sentInvoice();

    const [bill] = await bills(PARTNER);
    expect(bill).toMatchObject({
      company_id: PARTNER,
      status: "draft",
      source: "partner_invoice",
      supplier_kind: "company",
      supplier_ref: "crm-pib-at-partner",
      supplier_name: "Partners in Biz",
      supplier_reference: invoice.number,
      currency: "ZAR",
      partner_source_company_id: COMPANY,
      partner_invoice_id: invoice.id,
      partner_link_id: LINK,
      partner_payment_status: "unpaid",
      pending_action: "approve",
    });
    expect(Number(bill!.total_minor)).toBe(Number(invoice.total_minor));
    expect(Number(bill!.vat_minor)).toBe(Number(invoice.vat_minor));
    expect(await billLines(bill!.id)).toEqual([
      { description: "Hosting", quantity: 1, unit_amount_minor: "20000", tax_code: "za_zero" },
      { description: "SEO sprint", quantity: 2, unit_amount_minor: "50000", tax_code: "za_std_15" },
    ]);
    expect(bill!.file_key).toMatch(new RegExp(`^billing/${PARTNER}/bill/`));
    const issue = h.issues.get(bill!.approval_issue_id)!;
    expect(issue.companyId).toBe(PARTNER);
    expect(issue.title).toContain("Approve partner bill from Partners in Biz");
    expect(await bills(COMPANY)).toEqual([]);

    // A second send ("Email again") and a direct retry change nothing.
    await mirrorInvoiceToPartner(h.ctx, (await getInvoice(h.ctx, invoice.id))!, SETTINGS as never);
    await h.call("billing.retry-send", { kind: "invoice", id: invoice.id }).catch(() => undefined);
    expect(await bills(PARTNER)).toHaveLength(1);
    expect([...h.issues.values()].filter((i) => i.companyId === PARTNER)).toHaveLength(1);

    // The sender sees where it went; the partner's approval or payment state is not on its invoice.
    const detail = await h.call<{ partnerDeliveries: Array<Record<string, unknown>> }>("billing.invoice-detail", { invoiceId: invoice.id });
    expect(detail.partnerDeliveries).toEqual([expect.objectContaining({ partnerName: "Partners in Biz", withdrawn: false })]);

    // Done on the partner's approval issue approves the bill there.
    h.issues.get(bill!.approval_issue_id)!.status = "done";
    await h.deliver("issue.updated", PARTNER, {}, { entityId: bill!.approval_issue_id, actorType: "user", actorId: "user-p" });
    expect((await bills(PARTNER))[0]!.status).toBe("approved");
  });

  it("uses a text supplier when the partner has not bound this company in its CRM", async () => {
    await bind({ companyId: COMPANY, partnerCompanyId: PARTNER, crmCompanyId: "crm-partner" });
    await sentInvoice();
    expect((await bills(PARTNER))[0]).toMatchObject({ supplier_kind: "text", supplier_ref: null });
  });

  it("skips a CRM company with no binding, an unbound one, and one with autoMirrorInvoices off", async () => {
    await sentInvoice("crm-plain");
    await bind({ companyId: COMPANY, partnerCompanyId: PARTNER, crmCompanyId: "crm-partner", autoMirrorInvoices: false });
    await sentInvoice("crm-partner");
    await bind({ companyId: COMPANY, partnerCompanyId: PARTNER, crmCompanyId: "crm-partner", bound: false });
    await sentInvoice("crm-partner");
    expect(await bills(PARTNER)).toEqual([]);
    expect([...h.issues.values()].filter((i) => i.companyId === PARTNER)).toEqual([]);
  });

  it("cancels the partner's unpaid bill when the sender voids the invoice", async () => {
    await bind({ companyId: COMPANY, partnerCompanyId: PARTNER, crmCompanyId: "crm-partner" });
    const invoice = await sentInvoice();
    const [bill] = await bills(PARTNER);
    await h.call("billing.cancel-invoice", { invoiceId: invoice.id, reason: "Wrong scope" });

    const [after] = await bills(PARTNER);
    expect(after).toMatchObject({ status: "cancelled", partner_payment_status: "voided", pending_action: null });
    expect(after!.notes).toContain("voided invoice");
    expect(h.issues.get(bill!.approval_issue_id)!.status).toBe("cancelled");
    expect(h.comments.find((c) => c.issueId === bill!.approval_issue_id)?.body).toContain("Wrong scope");
    const detail = await h.call<{ partnerDeliveries: Array<Record<string, unknown>> }>("billing.invoice-detail", { invoiceId: invoice.id });
    expect(detail.partnerDeliveries[0]).toMatchObject({ withdrawn: true });
  });

  it("shows the sender's payment on the partner's bill, and the partner's payment as a POP check for the sender", async () => {
    await bind({ companyId: COMPANY, partnerCompanyId: PARTNER, crmCompanyId: "crm-partner" });
    const invoice = await sentInvoice();
    const total = Number(invoice.total_minor);

    // The partner approves and pays its bill: the sender gets a POP to check, nothing is recorded for it.
    const [bill] = await bills(PARTNER);
    await h.call("billing.approve-bill", { billId: bill!.id }, userContext(PARTNER));
    await h.call("billing.pay-bill", { billId: bill!.id, reference: "PARTNER-EFT-1" }, userContext(PARTNER));
    const pops = (await h.client.query(`SELECT company_id, invoice_id, source, match_basis, amount_minor, reference, issue_id FROM ${NAMESPACE}.pops`)).rows as Array<Record<string, any>>;
    expect(pops).toEqual([expect.objectContaining({ company_id: COMPANY, invoice_id: invoice.id, source: "partner", match_basis: "partner", amount_minor: String(total), reference: "PARTNER-EFT-1" })]);
    expect(h.issues.get(pops[0]!.issue_id)!.companyId).toBe(COMPANY);
    const recorded = (await h.client.query(`SELECT count(*)::int AS n FROM ${NAMESPACE}.payments WHERE invoice_id = $1`, [invoice.id])).rows as Array<{ n: number }>;
    expect(recorded[0]!.n).toBe(0);

    // The sender records the money: the partner's bill shows "sender: paid".
    await h.call("billing.record-payment", { invoiceId: invoice.id, amountMinor: total, paymentKey: "bank-1" });
    expect((await bills(PARTNER))[0]!.partner_payment_status).toBe("paid");
  });

  it("keeps tenants apart: no cross-company reads, and a binding for another company is ignored", async () => {
    await bind({ companyId: COMPANY, partnerCompanyId: PARTNER, crmCompanyId: "crm-partner" });
    const invoice = await sentInvoice();
    const [bill] = await bills(PARTNER);

    // The sender cannot open the partner's bill, the partner cannot open the sender's invoice, a stranger sees neither.
    await expect(h.call("billing.bill-detail", { billId: bill!.id })).rejects.toThrow();
    await expect(h.call("billing.bill-detail", { billId: bill!.id }, userContext(STRANGER))).rejects.toThrow();
    await expect(h.call("billing.invoice-detail", { invoiceId: invoice.id }, userContext(PARTNER))).rejects.toThrow();
    const partnerList = await h.call<Array<{ id: string; partner: unknown }>>("billing.list-bills", {}, userContext(PARTNER));
    expect(partnerList.map((b) => b.id)).toEqual([bill!.id]);
    expect(partnerList[0]!.partner).toMatchObject({ invoiceId: invoice.id, paymentStatus: "unpaid" });
    expect(await h.call<unknown[]>("billing.list-bills", {}, userContext(STRANGER))).toEqual([]);

    // A binding event whose payload names another company than the event is dropped (no bills pushed into STRANGER).
    await bind({ companyId: COMPANY, partnerCompanyId: STRANGER, crmCompanyId: "crm-plain", eventCompanyId: STRANGER });
    await sentInvoice("crm-plain");
    expect(await bills(STRANGER)).toEqual([]);
    // A binding that points a company at itself is dropped too.
    await bind({ companyId: COMPANY, partnerCompanyId: COMPANY, crmCompanyId: "crm-plain" });
    await sentInvoice("crm-plain");
    expect((await bills(COMPANY)).filter((b) => b.partner_invoice_id)).toEqual([]);
  });
});

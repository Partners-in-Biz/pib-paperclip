/**
 * Percentage lines (profit share, commission) with a supporting source on invoices and quotes (PAR-19490, plan
 * PAR-19344 rev 2). The amount is computed once on write and stored in unit_amount_minor with quantity 1; the
 * source is a private R2 file of this company, an https link or a reference. Kind is fixed at creation; on a
 * change an omitted source field is kept and null clears it. Source files are read through actions bound to the
 * document, the issuing company only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accessCompanyScope, accessGrantScope, isRefusal } from "@partnersinbiz/pib-plugin-kit";
import plugin from "../src/worker.js";
import { insertGrant } from "../src/db.js";
import { OUTSIDE_SCOPE } from "../src/customer-scope.js";
import { COMPANY, embeddedAvailable, R2_SETTINGS, SETTINGS, startHarness, userContext, type Harness } from "./helpers/harness.js";

const available = await embeddedAvailable();
const NS = "plugin_billing_287195dc99";
const OTHER_COMPANY = "22222222-2222-2222-2222-222222222222";
const OWNER = "c5000000-0000-4000-8000-0000000000a1";
const LIMITED = "c5000000-0000-4000-8000-0000000000a2";
const QUOTER = "c5000000-0000-4000-8000-0000000000a3";
const MINE = "crm-co-mine";
const OTHER = "crm-co-other";

const as = (userId: string, companyId = COMPANY) => ({ companyId, actor: { type: "user" as const, userId, agentId: null, runId: null, companyId } });
const refused = (answer: unknown) => isRefusal(answer) && (answer as { message: string }).message;

type Line = Record<string, unknown> & { id: string };
type Detail = { lines: Line[]; invoice?: { totalMinor: number }; quote?: { totalMinor: number } };

describe.skipIf(!available)("percentage lines with a supporting source (postgres)", () => {
  let h: Harness;
  let tick = 0;

  beforeAll(async () => {
    h = await startHarness();
    await plugin.definition.setup(h.ctx);
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });

  async function company(id: string, name: string, ownerUserId: string) {
    tick += 1;
    await h.deliver("plugin.partnersinbiz.crm.company.upserted", COMPANY, { id, name, domain: null, lifecycle: null, updatedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, tick)).toISOString(), managers: { ownerUserId, managerUserIds: [] } });
  }
  const mode = (m: "off" | "enforce") => h.ctx.state.set(accessCompanyScope(COMPANY), { mode: m, rev: 1, userIds: [], receivedAt: new Date().toISOString() });
  const invoice = async (ref = MINE) => (await h.call<{ id: string }>("billing.create-invoice", { currency: "ZAR", customerKind: "company", customerRef: ref, taxCode: "za_std_15" }, as(OWNER))).id;
  const quote = async (ref = MINE) => (await h.call<{ id: string }>("billing.create-quote", { currency: "ZAR", customerKind: "company", customerRef: ref, taxCode: "za_std_15" }, as(OWNER))).id;
  const upload = async (companyId = COMPANY, fileName = "nov-pnl.csv", purpose = "line_source") =>
    (await h.call<{ key: string }>("billing.upload-url", { purpose, fileName, mime: "text/csv", bytes: 2_048 }, as(OWNER, companyId))).key;
  const invoiceLines = async (invoiceId: string, ctx = as(OWNER)) => (await h.call<Detail>("billing.invoice-detail", { invoiceId }, ctx)).lines;
  const quoteLines = async (quoteId: string) => (await h.call<Detail>("billing.quote-detail", { quoteId }, as(OWNER))).lines;
  const pct = { lineKind: "percentage", description: "Profit share November", ratePercent: 15, baseKind: "gross_profit", baseAmountMinor: 10_000_000 };

  beforeEach(async () => {
    await h.reset();
    h.config.set(COMPANY, SETTINGS);
    h.config.set(OTHER_COMPANY, { ...SETTINGS, r2: R2_SETTINGS });
    h.members.length = 0;
    h.members.push(
      { companyId: COMPANY, principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner" },
      { companyId: COMPANY, principalType: "user", principalId: LIMITED, status: "active", membershipRole: "member" },
      { companyId: COMPANY, principalType: "user", principalId: QUOTER, status: "active", membershipRole: "member" },
    );
    await company(MINE, "Mine Ltd", LIMITED);
    await company(OTHER, "Other Ltd", "someone-else");
    await mode("off");
  });

  it("(a, j) invoice: create with a file, edit with a link, edit the rate, delete; amounts computed, base read back as a number", async () => {
    const invoiceId = await invoice();
    const key = await upload();
    expect(key).toMatch(new RegExp(`^billing/${COMPANY}/line_source/.+\\.csv$`));
    const added = await h.call<{ lineId: string; totalMinor: number }>("billing.add-line", { invoiceId, ...pct, sourceLabel: "Nov 2026 P&L", sourceFileKey: key, sourceFileName: "nov-pnl.csv", sourceFileMime: "text/csv", sourceFileBytes: 2_048 });
    expect(added.totalMinor).toBe(1_725_000); // 15% of R 100,000.00 = R 15,000.00 + 15% VAT
    let [line] = await invoiceLines(invoiceId);
    expect(line).toMatchObject({
      id: added.lineId, lineKind: "percentage", quantity: 1, unitAmountMinor: 1_500_000, netMinor: 1_500_000, vatMinor: 225_000,
      percentRateBp: 1_500, ratePercentLabel: "15%", baseKind: "gross_profit", baseAmountMinor: 10_000_000,
      sourceLabel: "Nov 2026 P&L", hasSourceFile: true, sourceFileName: "nov-pnl.csv", sourceFileMime: "text/csv", sourceFileBytes: 2_048,
    });
    expect(typeof line!.baseAmountMinor).toBe("number");
    expect(JSON.stringify(line)).not.toContain(key); // the R2 key never leaves

    const file = await h.call<{ url: string }>("billing.invoice-line-source-file", { id: invoiceId, lineId: added.lineId });
    expect(file.url).toContain(`/line_source/`);
    expect(file.url).toContain("X-Amz-Signature");

    await h.call("billing.update-line", { invoiceId, lineId: added.lineId, ratePercent: 12.25, sourceUrl: "https://reports.example.com/nov" });
    [line] = await invoiceLines(invoiceId);
    expect(line).toMatchObject({ unitAmountMinor: 1_225_000, percentRateBp: 1_225, ratePercentLabel: "12.25%", sourceUrl: "https://reports.example.com/nov", hasSourceFile: true, sourceLabel: "Nov 2026 P&L" });
    await h.call("billing.update-line", { invoiceId, lineId: added.lineId, baseAmountMinor: 333 });
    expect((await invoiceLines(invoiceId))[0]).toMatchObject({ unitAmountMinor: 41, baseAmountMinor: 333 }); // 40.8166 -> 41

    // A fixed line next to it is unchanged in shape.
    await h.call("billing.add-line", { invoiceId, description: "Setup", quantity: 2, unitAmountMinor: 5_000 });
    const lines = await invoiceLines(invoiceId);
    expect(lines[1]).toMatchObject({ lineKind: "fixed", quantity: 2, unitAmountMinor: 5_000, percentRateBp: null, baseAmountMinor: null, hasSourceFile: false });

    await h.call("billing.remove-line", { invoiceId, lineId: added.lineId });
    expect((await invoiceLines(invoiceId)).map((l) => l.lineKind)).toEqual(["fixed"]);
  });

  it("(a, j) quote: create with a reference, edit with a file, delete; quote-detail reads through quoteLinesFor", async () => {
    const quoteId = await quote();
    const added = await h.call<{ lineId: string }>("billing.add-quote-line", { quoteId, ...pct, baseKind: "attributed_revenue", ratePercent: 12.5, baseAmountMinor: 333, sourceRef: "crm:deal:42" });
    let [line] = await quoteLines(quoteId);
    expect(line).toMatchObject({ lineKind: "percentage", unitAmountMinor: 42, percentRateBp: 1_250, baseKind: "attributed_revenue", baseAmountMinor: 333, sourceRef: "crm:deal:42", hasSourceFile: false });
    expect(typeof line!.baseAmountMinor).toBe("number");

    const { key } = await h.call<{ key: string }>("billing.quote-line-source-upload-url", { quoteId, fileName: "revenue.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes: 4_096 });
    expect(key).toMatch(new RegExp(`^billing/${COMPANY}/line_source/.+\\.xlsx$`));
    await h.call("billing.update-quote-line", { quoteId, lineId: added.lineId, sourceFileKey: key, sourceFileName: "revenue.xlsx", sourceFileBytes: 4_096 });
    [line] = await quoteLines(quoteId);
    expect(line).toMatchObject({ hasSourceFile: true, sourceFileName: "revenue.xlsx", sourceRef: "crm:deal:42" });
    expect((await h.call<{ url: string }>("billing.quote-line-source-file", { id: quoteId, lineId: added.lineId })).url).toContain("/line_source/");

    await h.call("billing.remove-quote-line", { quoteId, lineId: added.lineId });
    expect(await quoteLines(quoteId)).toEqual([]);
  });

  it("(b) refuses a percentage line without a source, or with an http or javascript link; nothing is stored", async () => {
    const invoiceId = await invoice();
    const quoteId = await quote();
    await expect(h.call("billing.add-line", { invoiceId, ...pct })).rejects.toThrow(/needs a source/);
    await expect(h.call("billing.add-quote-line", { quoteId, ...pct })).rejects.toThrow(/needs a source/);
    await expect(h.call("billing.add-line", { invoiceId, ...pct, sourceUrl: "http://reports.example.com" })).rejects.toThrow(/https/);
    await expect(h.call("billing.add-line", { invoiceId, ...pct, sourceUrl: "javascript:alert(1)" })).rejects.toThrow(/https/);
    await expect(h.call("billing.add-quote-line", { quoteId, ...pct, sourceUrl: "javascript:alert(1)" })).rejects.toThrow(/https/);
    await expect(h.call("billing.add-line", { invoiceId, ...pct, sourceRef: "x", unitAmountMinor: 100 })).rejects.toThrow(/not unitAmountMinor/);
    await expect(h.call("billing.add-line", { invoiceId, ...pct, sourceRef: "x", quantity: 3 })).rejects.toThrow(/quantity 1/);
    expect(await invoiceLines(invoiceId)).toEqual([]);
    expect(await quoteLines(quoteId)).toEqual([]);
    // The database refuses a percentage line without a source even when the code is bypassed.
    await expect(h.client.query(
      `INSERT INTO ${NS}.invoice_lines (id, company_id, invoice_id, description, quantity, unit_amount_minor, line_kind, rate_bp, base_kind, base_amount_minor) VALUES ('raw', $1, $2, 'x', 1, 100, 'percentage', 1500, 'gross_profit', 1000)`,
      [COMPANY, invoiceId],
    )).rejects.toThrow(/invoice_lines_percentage_fields/);
  });

  it("(c) quote conversion and the recurring copy keep every percentage and source field", async () => {
    const quoteId = await quote();
    const key = await upload();
    await h.call("billing.add-quote-line", { quoteId, ...pct, sourceLabel: "P&L", sourceUrl: "https://r.example.com/1", sourceRef: "PAR-1", sourceFileKey: key, sourceFileName: "nov-pnl.csv", sourceFileMime: "text/csv", sourceFileBytes: 2_048 });
    await h.call("billing.add-quote-line", { quoteId, description: "Fixed fee", quantity: 1, unitAmountMinor: 100_000 });
    await h.client.query(`UPDATE ${NS}.quotes SET status = 'accepted' WHERE id = $1`, [quoteId]);
    const converted = await h.call<{ invoice: { id: string; totalMinor: number } }>("billing.convert-quote", { quoteId });
    const fields = (l: Line) => ({ lineKind: l.lineKind, unitAmountMinor: l.unitAmountMinor, percentRateBp: l.percentRateBp, baseKind: l.baseKind, baseAmountMinor: l.baseAmountMinor, sourceLabel: l.sourceLabel, sourceUrl: l.sourceUrl, sourceRef: l.sourceRef, hasSourceFile: l.hasSourceFile, sourceFileName: l.sourceFileName, sourceFileMime: l.sourceFileMime, sourceFileBytes: l.sourceFileBytes });
    const quoted = (await quoteLines(quoteId)).map(fields);
    const invoiced = (await invoiceLines(converted.invoice.id)).map(fields);
    expect(invoiced).toEqual(quoted);
    expect(invoiced[0]).toMatchObject({ lineKind: "percentage", unitAmountMinor: 1_500_000, hasSourceFile: true });
    const keyOf = async (t: string, col: string, id: string) => (await h.client.query(`SELECT source_file_key FROM ${NS}.${t} WHERE ${col} = $1 AND line_kind = 'percentage'`, [id])).rows[0];
    expect(await keyOf("invoice_lines", "invoice_id", converted.invoice.id)).toEqual({ source_file_key: key });

    await h.call("billing.create-recurring", { templateInvoiceId: converted.invoice.id, frequency: "monthly", nextRunAt: "2026-08-01T00:00:00Z" });
    await h.runJob("run-recurring");
    const copy = (await h.client.query(`SELECT id FROM ${NS}.invoices WHERE recurring_id IS NOT NULL ORDER BY created_at LIMIT 1`)).rows[0] as { id: string };
    expect((await invoiceLines(copy.id)).map(fields)).toEqual(quoted);
  });

  it("(d) a pre-migration fixed-line INSERT still works and reads back as a fixed line", async () => {
    const invoiceId = await invoice();
    await h.client.query(
      `INSERT INTO ${NS}.invoice_lines (id, company_id, invoice_id, description, quantity, unit_amount_minor, tax_code, time_entry_id) VALUES ('old-line', $1, $2, 'Old', 2, 1000, 'za_std_15', NULL)`,
      [COMPANY, invoiceId],
    );
    const quoteId = await quote();
    await h.client.query(`INSERT INTO ${NS}.quote_lines (id, company_id, quote_id, description, quantity, unit_amount_minor, tax_code) VALUES ('old-qline', $1, $2, 'Old', 1, 500, NULL)`, [COMPANY, quoteId]);
    expect((await invoiceLines(invoiceId))[0]).toMatchObject({ id: "old-line", lineKind: "fixed", quantity: 2, unitAmountMinor: 1_000, percentRateBp: null, baseAmountMinor: null, hasSourceFile: false });
    expect((await quoteLines(quoteId))[0]).toMatchObject({ id: "old-qline", lineKind: "fixed", unitAmountMinor: 500 });
  });

  it("(e) another company's file, or a receipt file, cannot be attached or read", async () => {
    const invoiceId = await invoice();
    const quoteId = await quote();
    const theirs = await upload(OTHER_COMPANY);
    expect(theirs).toMatch(new RegExp(`^billing/${OTHER_COMPANY}/line_source/`));
    await expect(h.call("billing.add-line", { invoiceId, ...pct, sourceFileKey: theirs })).rejects.toThrow(/does not belong to this company/);
    await expect(h.call("billing.add-quote-line", { quoteId, ...pct, sourceFileKey: theirs })).rejects.toThrow(/does not belong to this company/);
    const receipt = (await h.call<{ key: string }>("billing.upload-url", { purpose: "receipt", fileName: "till.png", mime: "image/png", bytes: 10 })).key;
    await expect(h.call("billing.add-line", { invoiceId, ...pct, sourceFileKey: receipt })).rejects.toThrow(/does not belong to this company/);
    const { lineId } = await h.call<{ lineId: string }>("billing.add-line", { invoiceId, ...pct, sourceRef: "PAR-1" });
    await expect(h.call("billing.update-line", { invoiceId, lineId, sourceFileKey: theirs })).rejects.toThrow(/does not belong to this company/);
    // A foreign key written straight into the row is still refused on read.
    await h.client.query(`UPDATE ${NS}.invoice_lines SET source_file_key = $2 WHERE id = $1`, [lineId, theirs]);
    await expect(h.call("billing.invoice-line-source-file", { id: invoiceId, lineId })).rejects.toThrow(/does not belong to this company/);
  });

  it("(g) a line's kind cannot change; omitted source fields are kept, null clears, the last source cannot be cleared", async () => {
    const invoiceId = await invoice();
    const key = await upload();
    const { lineId } = await h.call<{ lineId: string }>("billing.add-line", { invoiceId, ...pct, sourceLabel: "P&L", sourceRef: "PAR-1", sourceFileKey: key, sourceFileName: "nov-pnl.csv", sourceFileMime: "text/csv", sourceFileBytes: 2_048 });
    await expect(h.call("billing.update-line", { invoiceId, lineId, lineKind: "fixed" })).rejects.toThrow(/type cannot change/);
    const fixed = await h.call<{ lineId: string }>("billing.add-line", { invoiceId, description: "Fee", quantity: 1, unitAmountMinor: 100 });
    await expect(h.call("billing.update-line", { invoiceId, lineId: fixed.lineId, lineKind: "percentage", ratePercent: 15 })).rejects.toThrow(/type cannot change/);
    await expect(h.call("billing.update-line", { invoiceId, lineId: fixed.lineId, ratePercent: 15 })).rejects.toThrow(/for percentage lines/);
    await expect(h.call("billing.update-line", { invoiceId, lineId, unitAmountMinor: 5 })).rejects.toThrow(/not unitAmountMinor/);

    // Omitted: kept.
    await h.call("billing.update-line", { invoiceId, lineId, description: "Renamed" });
    let line = (await invoiceLines(invoiceId))[0]!;
    expect(line).toMatchObject({ description: "Renamed", sourceLabel: "P&L", sourceRef: "PAR-1", hasSourceFile: true, sourceFileName: "nov-pnl.csv", sourceFileBytes: 2_048 });
    // File details only change with their key.
    await expect(h.call("billing.update-line", { invoiceId, lineId, sourceFileName: "other.csv" })).rejects.toThrow(/sourceFileKey/);
    // null on the key clears the file and its details; the reference keeps the line valid.
    await h.call("billing.update-line", { invoiceId, lineId, sourceFileKey: null, sourceLabel: null });
    line = (await invoiceLines(invoiceId))[0]!;
    expect(line).toMatchObject({ hasSourceFile: false, sourceFileName: null, sourceFileMime: null, sourceFileBytes: null, sourceLabel: null, sourceRef: "PAR-1" });
    // Clearing the last source is refused, and the row is unchanged.
    await expect(h.call("billing.update-line", { invoiceId, lineId, sourceRef: null })).rejects.toThrow(/needs a source/);
    expect((await invoiceLines(invoiceId))[0]).toMatchObject({ sourceRef: "PAR-1" });
    // Quote lines follow the same rules.
    const quoteId = await quote();
    const q = await h.call<{ lineId: string }>("billing.add-quote-line", { quoteId, ...pct, sourceUrl: "https://r.example.com" });
    await expect(h.call("billing.update-quote-line", { quoteId, lineId: q.lineId, lineKind: "fixed" })).rejects.toThrow(/type cannot change/);
    await expect(h.call("billing.update-quote-line", { quoteId, lineId: q.lineId, sourceUrl: null })).rejects.toThrow(/needs a source/);
    await h.call("billing.update-quote-line", { quoteId, lineId: q.lineId, sourceRef: "PAR-2", sourceUrl: null });
    expect((await quoteLines(quoteId))[0]).toMatchObject({ sourceRef: "PAR-2", sourceUrl: null });
  });

  it("(h) a quote-only person uploads and reads quote sources and is refused on invoice ones", async () => {
    const quoteId = await quote();
    const invoiceId = await invoice();
    const q = await h.call<{ lineId: string }>("billing.add-quote-line", { quoteId, ...pct, sourceFileKey: await upload(), sourceFileName: "q.csv" });
    const i = await h.call<{ lineId: string }>("billing.add-line", { invoiceId, ...pct, sourceFileKey: await upload(), sourceFileName: "i.csv" });
    await h.ctx.state.set(accessGrantScope(COMPANY, QUOTER), { allow: ["billing.quotes:view", "billing.quotes:create", "billing.quotes:edit"], deny: [], scopeOverrides: { "billing.quotes": "all" } });
    await mode("enforce");
    const up = await h.call("billing.quote-line-source-upload-url", { quoteId, fileName: "more.csv", mime: "text/csv", bytes: 100 }, as(QUOTER));
    expect(isRefusal(up)).toBe(false);
    expect((up as { key: string }).key).toMatch(/\/line_source\//);
    const view = await h.call("billing.quote-line-source-file", { id: quoteId, lineId: q.lineId }, as(QUOTER));
    expect(isRefusal(view)).toBe(false);
    expect((view as { url: string }).url).toContain("/line_source/");
    expect(isRefusal(await h.call("billing.upload-url", { purpose: "line_source", fileName: "x.csv", mime: "text/csv", bytes: 100 }, as(QUOTER)))).toBe(true);
    expect(isRefusal(await h.call("billing.invoice-line-source-file", { id: invoiceId, lineId: i.lineId }, as(QUOTER)))).toBe(true);
  });

  it("(h) a linked person cannot read another customer's line through his own document, nor another customer's document", async () => {
    const mineInvoice = await invoice(MINE);
    const otherInvoice = await invoice(OTHER);
    const mineQuote = await quote(MINE);
    const otherQuote = await quote(OTHER);
    const mineLine = (await h.call<{ lineId: string }>("billing.add-line", { invoiceId: mineInvoice, ...pct, sourceFileKey: await upload() })).lineId;
    const otherLine = (await h.call<{ lineId: string }>("billing.add-line", { invoiceId: otherInvoice, ...pct, sourceFileKey: await upload() })).lineId;
    const otherQuoteLine = (await h.call<{ lineId: string }>("billing.add-quote-line", { quoteId: otherQuote, ...pct, sourceFileKey: await upload() })).lineId;
    await h.ctx.state.set(accessGrantScope(COMPANY, LIMITED), { allow: ["billing.invoices:view", "billing.invoices:create", "billing.quotes:view", "billing.quotes:create"], deny: [], scopeOverrides: {} });
    await mode("enforce");
    // His own document with the other customer's line: the line is bound to the document, so it is not found.
    await expect(h.call("billing.invoice-line-source-file", { id: mineInvoice, lineId: otherLine }, as(LIMITED))).rejects.toThrow(/Line was not found/);
    await expect(h.call("billing.quote-line-source-file", { id: mineQuote, lineId: otherQuoteLine }, as(LIMITED))).rejects.toThrow(/Line was not found/);
    // The other customer's document: refused by scope.
    expect(refused(await h.call("billing.invoice-line-source-file", { id: otherInvoice, lineId: otherLine }, as(LIMITED)))).toBe(OUTSIDE_SCOPE);
    expect(refused(await h.call("billing.quote-line-source-file", { id: otherQuote, lineId: otherQuoteLine }, as(LIMITED)))).toBe(OUTSIDE_SCOPE);
    expect(refused(await h.call("billing.quote-line-source-upload-url", { quoteId: otherQuote, mime: "text/csv", bytes: 10 }, as(LIMITED)))).toBe(OUTSIDE_SCOPE);
    // His own: works, and a line-source upload passes the scope check.
    expect((await h.call<{ url: string }>("billing.invoice-line-source-file", { id: mineInvoice, lineId: mineLine }, as(LIMITED))).url).toContain("/line_source/");
    expect(isRefusal(await h.call("billing.upload-url", { purpose: "line_source", mime: "text/csv", bytes: 10 }, as(LIMITED)))).toBe(false);
    expect(refused(await h.call("billing.upload-url", { purpose: "receipt", mime: "application/pdf", bytes: 10 }, as(LIMITED)))).toBe(OUTSIDE_SCOPE);
  });

  it("(h) a partner company that sees a shared invoice cannot download its source file", async () => {
    const invoiceId = await invoice();
    const { lineId } = await h.call<{ lineId: string }>("billing.add-line", { invoiceId, ...pct, sourceFileKey: await upload() });
    await insertGrant(h.ctx, { companyId: COMPANY, invoiceId, granteeCompanyId: OTHER_COMPANY });
    const shared = await h.call<Detail & { readOnly: boolean }>("billing.invoice-detail", { invoiceId }, userContext(OTHER_COMPANY));
    expect(shared.readOnly).toBe(true);
    expect(shared.lines[0]).toMatchObject({ lineKind: "percentage", hasSourceFile: true });
    await expect(h.call("billing.invoice-line-source-file", { id: invoiceId, lineId }, userContext(OTHER_COMPANY))).rejects.toThrow(/Only the company that issued this invoice/);
  });

  it("(i) CSV is refused for a receipt, POP or bill upload and accepted for a line source; source files stop at 10 MB", async () => {
    for (const purpose of ["receipt", "pop", "bill"]) {
      await expect(h.call("billing.upload-url", { purpose, fileName: "x.csv", mime: "text/csv", bytes: 100 })).rejects.toThrow(/PDF, JPEG, PNG, WebP or GIF/);
    }
    expect((await h.call<{ key: string }>("billing.upload-url", { purpose: "line_source", fileName: "x.csv", mime: "text/csv", bytes: 100 })).key).toMatch(/\.csv$/);
    await expect(h.call("billing.upload-url", { purpose: "line_source", mime: "application/pdf", bytes: 10 * 1024 * 1024 + 1 })).rejects.toThrow(/10 MB/);
    await expect(h.call("billing.upload-url", { purpose: "statement", mime: "application/pdf", bytes: 10 })).rejects.toThrow(/purpose is/);
    const invoiceId = await invoice();
    await expect(h.call("billing.add-line", { invoiceId, ...pct, sourceFileKey: await upload(), sourceFileBytes: 10 * 1024 * 1024 + 1 })).rejects.toThrow(/10 MB/);
    await expect(h.call("billing.add-line", { invoiceId, ...pct, sourceFileKey: await upload(), sourceFileMime: "application/x-msdownload" })).rejects.toThrow(/sourceFileMime/);
  });
});

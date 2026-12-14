/**
 * A percentage line's source file travels with the sent document (PAR-19491): after the PDF, within the 14 MB budget,
 * the rest as 7-day links in the body, on every send path (invoice send, quote send, retry).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../src/worker.js";
import { NAMESPACE } from "../src/namespace.js";
import { COMPANY, embeddedAvailable, R2_SETTINGS, SETTINGS, startHarness, type Harness } from "./helpers/harness.js";

const available = await embeddedAvailable();
const MB = 1024 * 1024;
interface MailAttachment { url: string; filename: string; mime: string; bytes: number }
interface MailPayload { context: unknown; attachments: MailAttachment[]; text: string; html: string }
interface Outcome { sourcesLinked?: number }
const OTHER_COMPANY = "22222222-2222-2222-2222-222222222222";
const pct = { lineKind: "percentage", description: "Profit share November", ratePercent: 15, baseKind: "gross_profit", baseAmountMinor: 10_000_000 };

describe.skipIf(!available)("percentage line sources on sent documents (postgres)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
    await plugin.definition.setup(h.ctx);
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(async () => {
    await h.reset();
    h.config.set(COMPANY, { ...SETTINGS, r2: R2_SETTINGS });
    vi.stubGlobal("fetch", async () => new Response()); // R2 accepts the PDF
    await h.deliver("plugin.partnersinbiz.crm.company.upserted", COMPANY, { id: "co-acme", name: "Acme Ltd", domain: null, lifecycle: null, updatedAt: new Date(Date.UTC(2026, 11, 1)).toISOString(), billing: { email: "accounts@acme.test" } });
  });

  const mails = async () => (await h.client.query(`SELECT key, payload FROM ${NAMESPACE}.outbox WHERE event = 'mail.send.requested' ORDER BY created_at`)).rows as Array<{ key: string; payload: MailPayload }>;
  const source = async (name: string, mb: number) => {
    const { key } = await h.call<{ key: string }>("billing.upload-url", { purpose: "line_source", fileName: name, mime: "text/csv", bytes: mb * MB });
    return { sourceFileKey: key, sourceFileName: name, sourceFileMime: "text/csv", sourceFileBytes: mb * MB };
  };
  async function invoiceWith(files: Array<[string, number]>) {
    const invoice = await h.call<{ id: string }>("billing.create-invoice", { currency: "ZAR", customerKind: "company", customerRef: "co-acme" });
    for (const [name, mb] of files) await h.call("billing.add-line", { invoiceId: invoice.id, ...pct, description: `Share ${name}`, ...(await source(name, mb)) });
    return invoice.id;
  }
  const names = (payload: MailPayload) => payload.attachments.map((a) => a.filename);

  it("invoice send attaches the source after the PDF; retry-send does the same", async () => {
    const id = await invoiceWith([["nov-pnl.csv", 2]]);
    const outcome = await h.call<Outcome>("billing.retry-send", { kind: "invoice", id }); // a draft goes through startInvoiceSend
    expect(outcome.sourcesLinked).toBe(0);
    let [first] = await mails();
    expect(names(first!.payload)).toEqual([expect.stringMatching(/\.pdf$/), "nov-pnl.csv"]);
    expect(first!.payload.attachments[1]).toMatchObject({ mime: "text/csv", bytes: 2 * MB });
    expect(first!.payload.attachments[1].url).toContain("/line_source/");
    await h.deliver("plugin.partnersinbiz.mailbox.mail.send.result", COMPANY, { key: first!.key, status: "sent", sentAt: "2026-12-14T08:00:00.000Z", context: first!.payload.context });
    await h.call("billing.retry-send", { kind: "invoice", id }); // a sent invoice goes through retrySend
    const all = await mails();
    expect(all).toHaveLength(2);
    expect(names(all[1]!.payload)).toEqual([expect.stringMatching(/\.pdf$/), "nov-pnl.csv"]);
  });

  it("2 x 8 MB sources: one attached, one linked in the body, total within 14 MB", async () => {
    const id = await invoiceWith([["a.csv", 8], ["b.csv", 8]]);
    const outcome = await h.call<Outcome>("billing.retry-send", { kind: "invoice", id });
    expect(outcome.sourcesLinked).toBe(1);
    const [m] = await mails();
    expect(names(m!.payload)).toEqual([expect.stringMatching(/\.pdf$/), "a.csv"]);
    expect(m!.payload.html).toContain("Supporting source files too large to attach");
    expect(m!.payload.attachments.reduce((n, a) => n + a.bytes, 0)).toBeLessThanOrEqual(14 * MB);
    expect(m!.payload.text).toContain("b.csv: https://");
    expect(m!.payload.text).toContain("too large to attach");
    expect(m!.payload.html).toContain("b.csv");
    expect(m!.payload.text).not.toContain("a.csv:");
  });

  it("quote send attaches the source", async () => {
    const quote = await h.call<{ id: string }>("billing.create-quote", { currency: "ZAR", customerKind: "company", customerRef: "co-acme" });
    await h.call("billing.add-quote-line", { quoteId: quote.id, ...pct, ...(await source("q.csv", 1)) });
    await h.call("billing.retry-send", { kind: "quote", id: quote.id });
    const [m] = await mails();
    expect(names(m!.payload)).toEqual([expect.stringMatching(/\.pdf$/), "q.csv"]);
  });

  it("a source key of another company is neither attached nor linked; the PDF still goes", async () => {
    const id = await invoiceWith([["mine.csv", 1]]);
    await h.client.query(`UPDATE ${NAMESPACE}.invoice_lines SET source_file_key = $2 WHERE invoice_id = $1`, [id, `billing/${OTHER_COMPANY}/line_source/2026-12/x-theirs.csv`]);
    const outcome = await h.call<Outcome>("billing.retry-send", { kind: "invoice", id });
    expect(outcome.sourcesLinked).toBe(0);
    const [m] = await mails();
    expect(names(m!.payload)).toEqual([expect.stringMatching(/\.pdf$/)]);
    expect(JSON.stringify(m!.payload)).not.toContain(OTHER_COMPANY);
  });

  it("a document without sources gets only its PDF", async () => {
    const invoice = await h.call<{ id: string }>("billing.create-invoice", { currency: "ZAR", customerKind: "company", customerRef: "co-acme" });
    await h.call("billing.add-line", { invoiceId: invoice.id, description: "Setup", quantity: 1, unitAmountMinor: 5_000 });
    await h.call("billing.retry-send", { kind: "invoice", id: invoice.id });
    expect(names((await mails())[0]!.payload)).toHaveLength(1);
  });
});

/**
 * A paid invoice is filed to Drive through a filing issue for the Account Manager (PAR-4111): one issue per
 * invoice, the printable invoice as the `invoice` document, nothing for drafts, unpaid or canary clients.
 */
import { readFileSync } from "node:fs";
import { rememberClientProjects } from "@partnersinbiz/pib-plugin-kit";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import plugin from "../src/worker.js";
import { getInvoice } from "../src/db.js";
import { openInvoiceFilingIssue } from "../src/filing.js";
import { NAMESPACE } from "../src/namespace.js";
import { COMPANY, embeddedAvailable, seedClient, SETTINGS, startHarness, invoiceNumber, type Harness } from "./helpers/harness.js";

const available = await embeddedAvailable();
const ORIGIN = "billing:drive-file:invoice:";
/** The CRM's own rule for a saved file name, read from its source so the two cannot drift. */
const NAME_PATTERN = new RegExp(/NAME_PATTERN = \/(.+)\/;/.exec(readFileSync(new URL("../../plugin-crm/src/drive/save.ts", import.meta.url), "utf8"))![1]!);

describe.skipIf(!available)("paid invoice filing issue (postgres)", () => {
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
    h.state.clear();
    h.config.set(COMPANY, { ...SETTINGS });
    await seedClient(h, { id: "ct-lumen", name: "Lumen Digital", email: "ap@lumen.test" });
    await seedClient(h, { id: "canary-ct", name: "Canary Client", email: "x@canary.invalid" });
  });

  const filingIssues = () => [...h.issues.values()].filter((issue) => issue.originId?.startsWith(ORIGIN));

  async function draft(customerRef = "ct-lumen", description = "SEO sprint") {
    const invoice = await h.call<{ id: string; number: string }>("billing.create-invoice", { currency: "ZAR", customerKind: "contact", customerRef });
    await h.call("billing.add-line", { invoiceId: invoice.id, description, quantity: 1, unitAmountMinor: 100_000 });
    return invoice;
  }
  async function sent(customerRef = "ct-lumen", description = "SEO sprint") {
    const invoice = await draft(customerRef, description);
    await h.call("billing.mark-sent", { invoiceId: invoice.id });
    invoice.number = (await invoiceNumber(h, invoice.id))!;
    return invoice;
  }
  /** The file name in the filing issue of a paid invoice whose first line is `description`. */
  async function filedName(description: string) {
    const invoice = await sent("ct-lumen", description);
    await pay(invoice.id, invoice.id);
    const name = /\*\*File name:\*\* `([^`]+)`/.exec(filingIssues().find((i) => i.originId === `${ORIGIN}${invoice.id}`)!.description!)![1]!;
    expect(name).toMatch(NAME_PATTERN);
    return { name, start: `Lumen Digital invoice ${invoice.number} ` };
  }
  const pay = (invoiceId: string, key = "all") => h.call("billing.record-payment", { invoiceId, amountMinor: 115_000, paymentKey: key });

  it("opens one filing issue when an invoice is paid, with the invoice as a document and no link", async () => {
    const invoice = await sent();
    await pay(invoice.id);
    const [issue] = filingIssues();
    expect(filingIssues()).toHaveLength(1);
    expect(issue!.originId).toBe(`${ORIGIN}${invoice.id}`);
    expect(issue!.title).toBe(`File paid invoice ${invoice.number} (Lumen Digital)`);
    const body = issue!.description!;
    expect(body).toContain("Lumen Digital");
    expect(body).toMatch(new RegExp(`\\d{4}-\\d{2}-\\d{2} Lumen Digital invoice ${invoice.number} SEO sprint \\(paid\\) v01\\.pdf`));
    expect(body).toContain(`drive-file.sh invoice-pdf ${invoice.id} <outFile>`);
    expect(body).toContain("$PAPERCLIP_TMPDIR");
    expect(body).toContain("client folder missing");
    expect(body).toContain("Head of Engineering");
    expect(body).not.toMatch(/https?:\/\//);
    const doc = h.documents.get(`${issue!.id}:invoice`)!;
    expect(doc.format).toBe("markdown");
    expect(doc.body).toContain(invoice.number);
    expect(doc.body).toContain("1,150.00");
    expect(doc.body).toContain("<html");
  });

  it("sends the assignee to the CRM Drive tools with the client's project id", async () => {
    await rememberClientProjects(h.ctx, COMPANY, { clientKind: "contact", clientRef: "ct-lumen", projectIds: ["project-lumen"], updatedAt: new Date().toISOString() });
    const invoice = await sent();
    await pay(invoice.id);
    const [issue] = filingIssues();
    const body = issue!.description!;
    expect(body).toContain("**Client project id:** `project-lumen`");
    for (const tool of ["drive_folder_resolve", "drive_files_list", "drive_file_save", "drive_transfer_status"]) expect(body).toContain(`partnersinbiz.crm:${tool}`);
    expect(body).toContain("Contracts & Quotes");
    for (const removed of ["Google Drive (filing)", "upload", "search-files", "Peet", "agent_authorization_required", "0ADMOMlq1HzGgUk9PVA", "1FDrIxsipXHGSOCJzRls0kXAQqeCPFtnU"]) {
      expect(body).not.toContain(removed);
    }
    expect(issue!.projectId).toBeNull();
  });

  it("still opens the issue for a client without a project, saying how to find it", async () => {
    const invoice = await sent();
    await pay(invoice.id);
    expect(filingIssues()[0]!.description).toContain("Find the project with `partnersinbiz.crm:list-client-projects`");
  });

  it("prints the client name, line description and client ref only inside inline code", async () => {
    const ref = "ct` HOSTILEREF [now](evil.example)";
    await seedClient(h, { id: ref, name: "Acme` HOSTILENAME [now](evil.example)", email: "ap@acme.test" });
    const invoice = await sent(ref, "Work` HOSTILELINE [now](evil.example)");
    await pay(invoice.id);
    const body = filingIssues()[0]!.description!;
    const prose = body.replace(/`[^`\n]*`/g, "");
    for (const marker of ["HOSTILEREF", "HOSTILENAME", "HOSTILELINE"]) {
      expect(body).toContain(marker);
      expect(prose).not.toContain(marker);
    }
  });

  it("keeps the whole first line in the file name, without characters a file name cannot hold", async () => {
    const plain = await filedName("SA Exclusive Auctions platform: final payment on sign-off\nSecond line");
    expect(plain.name.slice(11)).toBe(`${plain.start}SA Exclusive Auctions platform final payment on sign-off (paid) v01.pdf`);
    const odd = await filedName('A*B? "C" <D>|E `F` G/H');
    expect(odd.name.slice(11)).toBe(`${odd.start}A B C D E F G H (paid) v01.pdf`);
  });

  it("cuts a first line over 100 characters after a whole word", async () => {
    const { name, start } = await filedName(`${"abcdefghi ".repeat(9)}abcdefghij overflowing words`);
    expect(name.slice(11)).toBe(`${start}${"abcdefghi ".repeat(9)}abcdefghij (paid) v01.pdf`);
    const cut = await filedName(`${"abcdefghi ".repeat(9)}abcdefghijk more`);
    expect(cut.name.slice(11)).toBe(`${cut.start}${"abcdefghi ".repeat(9).trim()} (paid) v01.pdf`);
  });

  it("does not open a second issue when the paid hand-off is replayed, and re-upserts the document once", async () => {
    const invoice = await sent();
    await pay(invoice.id);
    const row = (await getInvoice(h.ctx, invoice.id))!;
    const real = h.ctx.issues.documents.upsert;
    let upserts = 0;
    h.ctx.issues.documents.upsert = (async (input: Parameters<typeof real>[0]) => { upserts++; return real(input); }) as typeof real;
    try {
      await openInvoiceFilingIssue(h.ctx, row, new Date());
    } finally {
      h.ctx.issues.documents.upsert = real;
    }
    expect(upserts).toBe(1);
    await h.runJob("mark-overdue");
    await h.client.query(`UPDATE ${NAMESPACE}.handoffs SET last_emitted_at = now() - interval '2 hours'`);
    await h.runJob("mark-overdue");
    expect(filingIssues()).toHaveLength(1);
  });

  it("attaches the invoice on a replay when the first document write failed", async () => {
    const invoice = await sent();
    const real = h.ctx.issues.documents.upsert;
    let calls = 0;
    h.ctx.issues.documents.upsert = (async (input: Parameters<typeof real>[0]) => {
      if (calls++ === 0) throw new Error("document write failed");
      return real(input);
    }) as typeof real;
    try {
      await pay(invoice.id);
      expect(filingIssues()).toHaveLength(1);
      expect(h.documents.size).toBe(0);
      await openInvoiceFilingIssue(h.ctx, (await getInvoice(h.ctx, invoice.id))!, new Date());
    } finally {
      h.ctx.issues.documents.upsert = real;
    }
    expect(filingIssues()).toHaveLength(1);
    expect(h.documents.get(`${filingIssues()[0]!.id}:invoice`)!.body).toContain(invoice.number);
  });

  it("invoice-pdf returns the same sha256 twice for a paid invoice and rejects a draft", async () => {
    const invoice = await sent();
    await pay(invoice.id);
    type Pdf = { filename: string; mime: string; base64: string; sha256: string; bytes: number };
    const a = await h.call<Pdf>("billing.invoice-pdf", { invoiceId: invoice.id });
    const b = await h.call<Pdf>("billing.invoice-pdf", { invoiceId: invoice.id });
    expect(a.mime).toBe("application/pdf");
    expect(a.filename).toMatch(/\.pdf$/);
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(a.sha256).toBe(b.sha256);
    expect(a.bytes).toBe(Buffer.from(a.base64, "base64").length);
    expect(Buffer.from(a.base64, "base64").subarray(0, 4).toString()).toBe("%PDF");
    const d = await draft();
    await expect(h.call("billing.invoice-pdf", { invoiceId: d.id })).rejects.toThrow(/draft/i);
  });

  it("opens nothing for a draft, a sent invoice or a part payment", async () => {
    const draftInvoice = await draft();
    const sentInvoice = await sent();
    await h.call("billing.record-payment", { invoiceId: sentInvoice.id, amountMinor: 50_000, paymentKey: "part" });
    for (const id of [draftInvoice.id, sentInvoice.id]) {
      expect(await openInvoiceFilingIssue(h.ctx, (await getInvoice(h.ctx, id))!, new Date())).toBeNull();
    }
    expect(filingIssues()).toHaveLength(0);
  });

  it("files nothing for a canary client", async () => {
    const invoice = await sent("canary-ct");
    await pay(invoice.id);
    expect((await getInvoice(h.ctx, invoice.id))!.status).toBe("paid");
    expect(filingIssues()).toHaveLength(0);
    expect(h.documents.size).toBe(0);
  });
});

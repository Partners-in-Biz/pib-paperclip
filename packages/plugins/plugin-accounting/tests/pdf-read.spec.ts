/**
 * PAR-16199 T3a: PDF pre-read. The skim checks as plain unit tests, the claim job on real Postgres behind the host
 * SQL guard with a fake Gemini (no live calls; the figures are synthetic, shaped like tests/fixtures/fnb.csv).
 */
import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "../src/db.js";
import { checkSkim, mergeZoom, parseSkim, pdfPageCount, skimToCsv, zoomPages } from "../src/domain/pdf-skim.js";
import { ensureBook } from "../src/service/books.js";
import { importStatement, pdfBatchIssueText, pdfStatementsTool, queuePdfStatements, saveBankAccount } from "../src/service/bank.js";
import { readSettings } from "../src/service/common.js";
import { runGeminiSweep, runPdfReadTick } from "../src/service/pdf-read.js";
import { pgAvailable, startPgCtx, type PgCtx } from "./helpers/pg-ctx.js";

const G = "https://generativelanguage.googleapis.com";
const SKIM = {
  period: { start: "2026-09-01", end: "2026-09-30" },
  openingBalance: 10000,
  closingBalance: 20349.5,
  rows: [
    { date: "2026-09-01", description: "FNB Monthly account fee", reference: "FEE", amount: -150, balance: 9850, page: 1 },
    { date: "2026-09-02", description: "ACME PTY LTD INV-1001", reference: "INV-1001", amount: 11500, balance: 21350, page: 1 },
    { date: "2026-09-15", description: "Office rent, Sept", reference: "", amount: -1000.5, balance: 20349.5, page: 2 },
  ],
};

/** A synthetic PDF 1.5 shape: the page tree and the page objects only inside a compressed object stream (plus `plain` readable page objects). */
function objStmPdf(inside: number, plain = 0): Uint8Array {
  const body = deflateSync(Buffer.from(`<< /Type /Pages /Count ${inside + plain} >> ${"<< /Type /Page /Parent 1 0 R >> ".repeat(inside)}`));
  return new Uint8Array(Buffer.concat([
    Buffer.from("%PDF-1.5\n"),
    Buffer.from(`1 0 obj\n<< /Type /ObjStm /N ${inside + 1} /First 12 /Filter /FlateDecode /Length ${body.length} >>\nstream\n`),
    body,
    Buffer.from("\nendstream\nendobj\n"),
    Buffer.from("<< /Type /Page >>\n".repeat(plain)),
    randomBytes(300),
  ]));
}

describe("zoom page choice", () => {
  const skim = (over: Record<string, unknown> = {}) => parseSkim(JSON.stringify({ ...SKIM, ...over }))!;
  it("a balance break at row N zooms the pages of N-1 and N; a total mismatch alone zooms first and last; an empty page is zoomed", () => {
    const s = skim({ rows: SKIM.rows.map((r, i) => (i === 2 ? { ...r, balance: 20000 } : r)) });
    expect(zoomPages(s, checkSkim(s), 2)).toEqual([1, 2]);
    const t = skim({ closingBalance: 20000 });
    expect(zoomPages(t, checkSkim(t), 4)).toEqual([1, 4]);
    const e = skim({ emptyPages: [3] });
    expect(zoomPages(e, checkSkim(e), 4)).toEqual([3]);
    expect(zoomPages(skim(), checkSkim(skim()), 2)).toBeNull();
  });
  it("merges re-read rows over the skim rows of the zoomed pages only", () => {
    const s = skim();
    const z = skim({ rows: [{ ...SKIM.rows[2], amount: -2, page: 2 }] });
    expect(mergeZoom(s, z, [2], 2).rows.map((r) => r.amountMinor)).toEqual([-15000, 1150000, -200]);
  });
});

describe("skim parsing and checks", () => {
  it("a good skim passes all three checks and becomes the draft CSV", () => {
    const skim = parseSkim(JSON.stringify(SKIM))!;
    expect(checkSkim(skim)).toMatchObject({ passed: true, rows: 3 });
    expect(skimToCsv(skim)).toBe(
      ["Date,Description,Reference,Amount,Balance", "2026-09-01,FNB Monthly account fee,FEE,-150.00,9850.00", "2026-09-02,ACME PTY LTD INV-1001,INV-1001,11500.00,21350.00", '2026-09-15,"Office rent, Sept",,-1000.50,20349.50'].join("\n"),
    );
  });

  it("names the failing check: a running-balance break, a total that does not add up, dates outside or going backwards", () => {
    const wrongBalance = { ...SKIM, rows: SKIM.rows.map((r, i) => (i === 1 ? { ...r, balance: 21000 } : r)) };
    expect(checkSkim(parseSkim(JSON.stringify(wrongBalance))!)).toMatchObject({ passed: false, runningBalance: { ok: false, row: 2 } });
    expect(checkSkim(parseSkim(JSON.stringify({ ...SKIM, closingBalance: 20000 }))!)).toMatchObject({ passed: false, totals: { ok: false, expectedClosingMinor: 2034950 }, runningBalance: { ok: true } });
    expect(checkSkim(parseSkim(JSON.stringify({ ...SKIM, period: { start: "2026-09-02", end: "2026-09-30" } }))!).dates).toMatchObject({ ok: false, row: 1, problem: "outside the printed period" });
    const backwards = { ...SKIM, rows: [SKIM.rows[0]!, SKIM.rows[2]!, SKIM.rows[1]!] };
    expect(checkSkim(parseSkim(JSON.stringify(backwards))!).dates).toMatchObject({ ok: false, row: 3, problem: "earlier than the line before" });
    const noBalance = { ...SKIM, rows: SKIM.rows.map(({ balance: _b, ...r }) => r) };
    expect(checkSkim(parseSkim(JSON.stringify(noBalance))!).runningBalance).toMatchObject({ ok: false, missing: true });
  });

  it("refuses anything that is not the agreed shape", () => {
    for (const bad of ["not json", "{}", JSON.stringify({ ...SKIM, rows: [] }), JSON.stringify({ ...SKIM, openingBalance: "10000" }), JSON.stringify({ ...SKIM, rows: [{ ...SKIM.rows[0], date: "01/09/2026" }] })]) expect(parseSkim(bad)).toBeNull();
  });

  it("counts the pages of a PDF from its page objects", () => {
    const pdf = (n: number) => new TextEncoder().encode(`%PDF-1.4\n/Type /Pages /Count ${n}\n${"<< /Type /Page >>\n".repeat(n)}`);
    expect(pdfPageCount(pdf(3))).toBe(3);
    expect(pdfPageCount(new TextEncoder().encode("%PDF-1.4 /Type /Pages /Count 7"))).toBe(7);
    expect(pdfPageCount(new TextEncoder().encode("%PDF-1.4"))).toBe(0);
  });

  it("does not match endstream as a stream start, and a file of small bombs stops at the first one", () => {
    const bomb = deflateSync(Buffer.alloc(60 * 1024 * 1024));
    const many = Buffer.concat([Buffer.from("%PDF-1.5\n"), ...Array.from({ length: 200 }, () => Buffer.concat([Buffer.from("1 0 obj\n<< /Type /ObjStm >>\nstream\n"), bomb, Buffer.from("\nendstream\nendobj\n")])), Buffer.from("<< /Type /Page >>\n")]);
    const started = Date.now();
    expect(pdfPageCount(new Uint8Array(many))).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(pdfPageCount(new TextEncoder().encode("%PDF-1.4\n<< /Type /Page >>\nendstream\n<< /Type /Page >>"))).toBe(2);
  });

  it("counts pages kept in Flate object streams (PDF 1.5+: pdf-lib, cairo), alone and mixed with plain page objects", () => {
    expect(pdfPageCount(objStmPdf(20))).toBe(20);
    expect(pdfPageCount(objStmPdf(1))).toBe(1);
    expect(pdfPageCount(objStmPdf(3, 2))).toBe(5);
    expect(pdfPageCount(new Uint8Array(randomBytes(500)))).toBe(0);
  });
});

const CO = "co-pdfread";
const ROLES = { operatorAgentId: "agent-op", operatorStatus: "active", reviewerAgentId: null, reviewerStatus: null, ownerUserId: "user-owner", reviewOutward: false, team: { bookkeeper: { agentId: "agent-books", status: "active" } } };
const pdfOf = (pages: number) => new Uint8Array(Buffer.concat([Buffer.from(`%PDF-1.4\n${"<< /Type /Page >>\n".repeat(pages)}`), randomBytes(2_000)]));

interface Fake {
  fetch: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;
  calls: Array<{ method: string; url: string; body: unknown }>;
  canaryStatus: number;
  callStatus: number;
  text: string;
  texts: string[];
  usage: { total_input_tokens: number; total_output_tokens: number; total_thought_tokens: number };
  files: Array<{ name: string; displayName: string; createTime: string }>;
  uploads: () => number;
  interactions: () => number;
  deletes: () => number;
}

function fakeGemini(): Fake {
  const f = { calls: [], canaryStatus: 200, callStatus: 200, text: JSON.stringify(SKIM), texts: [], usage: { total_input_tokens: 4_000, total_output_tokens: 600, total_thought_tokens: 100 }, files: [], fetch: vi.fn() } as unknown as Fake;
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
  f.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    f.calls.push({ method, url, body });
    if (url === `${G}/upload/v1beta/files`) return json(200, {}, { "x-goog-upload-url": `${G}/upload/v1beta/files?upload_id=u1` });
    if (url.startsWith(`${G}/upload/v1beta/files?upload_id=`)) return json(200, { file: { name: "files/f1", uri: `${G}/v1beta/files/f1`, mimeType: "application/pdf", state: "ACTIVE" } });
    if (url === `${G}/v1beta/interactions` && method === "POST") {
      if ((body as { model?: string }).model === "gemini-4-neon") return json(f.canaryStatus, { status: "incomplete" });
      if (f.callStatus !== 200) return json(f.callStatus, { error: { status: "X" } });
      return json(200, { status: "completed", usage: f.usage, steps: [{ type: "model_output", content: [{ type: "text", text: f.texts.shift() ?? f.text }] }] });
    }
    if (url.startsWith(`${G}/v1beta/files?`)) return json(200, { files: f.files });
    if (method === "DELETE") return json(200, {});
    return json(404, {});
  });
  f.uploads = () => f.calls.filter((c) => c.url === `${G}/upload/v1beta/files`).length;
  f.interactions = () => f.calls.filter((c) => c.url === `${G}/v1beta/interactions` && (c.body as { model?: string }).model === "gemini-4-hydrogen").length;
  f.deletes = () => f.calls.filter((c) => c.method === "DELETE").length;
  return f;
}

describe.skipIf(!pgAvailable)("pdf-read job on real Postgres", () => {
  let h: PgCtx;
  let fake: Fake;
  const row = async (key: string) => (await h.q(`SELECT status, attempts, pages, draft_csv, checks, claim_token, next_try_at > now() AS later FROM plugin_accounting_03d0185a67.pdf_reads WHERE object_key = $1`, [key]))[0] as Record<string, any>;
  const enqueue = async (key: string, company = CO) => db.queuePdfRead(h.ctx.db, company, "batch-1", key);
  const tick = (over: Parameters<typeof runPdfReadTick>[1] = {}, pages = 2) => runPdfReadTick(h.ctx, { fetchImpl: fake.fetch, loadBytes: async () => pdfOf(pages), ...over });

  beforeAll(async () => {
    h = await startPgCtx();
  });
  afterAll(async () => {
    await h?.stop();
  });
  beforeEach(async () => {
    fake = fakeGemini();
    h.state.clear();
    h.configs.set(CO, { legalName: "Pdf Co", pdfPreRead: true, jev: { apiKey: "gk-test" } });
    await h.q(`DELETE FROM plugin_accounting_03d0185a67.pdf_reads`);
  });

  it("pdfPreRead is off by default and the old job_marks insert still runs on the new schema (PAR-4100)", async () => {
    expect((await readSettings(h.ctx, "co-fresh")).pdfPreRead).toBe(false);
    expect(await db.setMark(h.ctx.db, CO, "t3a-old-mark", "x")).toBe(true);
    expect(await db.getMark(h.ctx.db, CO, "t3a-old-mark")).toBe("x");
  });

  it("queuePdfStatements writes a queued row per file only with the switch on", async () => {
    const R2 = { accountId: "acc", bucket: "books-private", accessKeyId: "AK", secretAccessKey: "secret-ref-1" };
    const P = "co-queue";
    h.configs.set(P, { legalName: "Q Co", vatCategory: "B", financialYearEndMonth: 2, r2: R2 });
    h.setRoles(P, ROLES);
    await ensureBook(h.ctx, P);
    const bank = await saveBankAccount(h.ctx, P, { name: "Cheque" });
    const user = { kind: "user" as const, userId: "user-owner" };
    const files = [{ objectKey: `accounting/${P}/statements/a.pdf`, fileName: "a.pdf" }];
    await queuePdfStatements(h.ctx, P, user, { bankAccountId: bank.id, files });
    expect(await h.q(`SELECT 1 FROM plugin_accounting_03d0185a67.pdf_reads WHERE company_id = $1`, [P])).toHaveLength(0);
    h.configs.set(P, { ...h.configs.get(P), pdfPreRead: true });
    const q = await queuePdfStatements(h.ctx, P, user, { bankAccountId: bank.id, files });
    const rows = await h.q(`SELECT status, batch_id FROM plugin_accounting_03d0185a67.pdf_reads WHERE company_id = $1`, [P]);
    expect(rows).toMatchObject([{ status: "queued", batch_id: q.batchId }]);
  });

  it("a passing skim becomes a draft; the file is uploaded, used once and deleted in the same tick", async () => {
    await enqueue("a.pdf");
    expect(await tick()).toMatchObject({ outcome: "drafted" });
    expect(fake.uploads()).toBe(1);
    expect(fake.interactions()).toBe(1);
    expect(fake.deletes()).toBe(1);
    const call = fake.calls.find((c) => (c.body as { model?: string } | undefined)?.model === "gemini-4-hydrogen")!.body as Record<string, any>;
    expect(call.generation_config).toMatchObject({ max_output_tokens: 4_000 + 1_700 * 2, thinking_level: "low" });
    expect(call.input[1].processing.page_options.content_layers).toEqual(["page_text"]);
    const r = await row("a.pdf");
    expect(r).toMatchObject({ status: "drafted", pages: 2, claim_token: null });
    expect(r.draft_csv.split("\n")[0]).toBe("Date,Description,Reference,Amount,Balance");
    expect(r.checks).toMatchObject({ passed: true });
    expect(await tick()).toEqual({ outcome: "idle" });
  });

  it("a failing skim stays reading with its checks and is not skimmed again", async () => {
    fake.text = JSON.stringify({ ...SKIM, rows: SKIM.rows.map((r, i) => (i === 1 ? { ...r, balance: 21000 } : r)) });
    await enqueue("b.pdf");
    expect(await tick()).toMatchObject({ outcome: "skimmed" });
    const r = await row("b.pdf");
    expect(r).toMatchObject({ status: "reading", draft_csv: null });
    expect(r.checks).toMatchObject({ passed: false, runningBalance: { ok: false, row: 2 }, skim: { rows: expect.any(Array) } });
    expect(fake.interactions()).toBe(1);
  });

  const zoomText = (rows: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => JSON.stringify({ ...SKIM, rows, ...extra });
  const zoomCall = () => fake.calls.filter((c) => (c.body as { model?: string } | undefined)?.model === "gemini-4-hydrogen")[1]!.body as Record<string, any>;
  const bad3 = () => JSON.stringify({ ...SKIM, rows: SKIM.rows.map((r, i) => (i === 2 ? { ...r, balance: 20000 } : r)) });

  it("zoom: one wrong balance on page 2 zooms pages 1 and 2 only, as page_image at high, then drafts; never a third call", async () => {
    fake.texts = [bad3(), zoomText(SKIM.rows)];
    await enqueue("z.pdf");
    expect(await tick()).toMatchObject({ outcome: "skimmed" });
    expect(await tick()).toMatchObject({ outcome: "drafted" });
    const call = zoomCall();
    expect(call.input.slice(1).map((p: any) => [p.resolution, p.processing.page_options])).toEqual([
      ["high", { start_page: 1, end_page: 1, content_layers: ["page_image"] }],
      ["high", { start_page: 2, end_page: 2, content_layers: ["page_image"] }],
    ]);
    expect(call.generation_config.max_output_tokens).toBe(4_000 + 1_700 * 2);
    expect(fake.uploads()).toBe(2);
    expect(fake.deletes()).toBe(2);
    const r = await row("z.pdf");
    expect(r).toMatchObject({ status: "drafted", claim_token: null });
    expect(r.checks).toMatchObject({ passed: true, zoomed: [1, 2] });
    expect(r.draft_csv).toContain("20349.50");
    expect(await tick()).toEqual({ outcome: "idle" });
    expect(fake.interactions()).toBe(2);
  });

  it("zoom: a zoom reply with no period still merges (the skim's period is used)", async () => {
    const { period: _p, ...noPeriod } = { ...SKIM };
    fake.texts = [bad3(), JSON.stringify(noPeriod)];
    await enqueue("np.pdf");
    await tick();
    expect(await tick()).toMatchObject({ outcome: "drafted" });
    const prompt = (zoomCall().input[0] as { text: string }).text;
    expect(prompt).toContain("2026-09-01 to 2026-09-30");
  });

  it("the gemini-sweep job applies the retention, with no key configured", async () => {
    await enqueue("sw-old.pdf");
    await enqueue("sw-stale.pdf");
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET status = 'drafted', draft_csv = 'x'`);
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET created_at = now() - interval '91 days', expires_at = now() - interval '61 days' WHERE object_key = 'sw-old.pdf'`);
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET expires_at = now() - interval '1 day' WHERE object_key = 'sw-stale.pdf'`);
    h.configs.set(CO, { legalName: "Pdf Co", pdfPreRead: true });
    expect(await runGeminiSweep(h.ctx, { fetchImpl: fake.fetch, resolveKey: async () => undefined })).toMatchObject({ expired: 1, deleted: 1 });
    expect(await row("sw-old.pdf")).toBeUndefined();
    expect(await row("sw-stale.pdf")).toMatchObject({ status: "expired", draft_csv: null });
  });

  it("importing a statement clears its draft (new statement and already-seen digest), keeping status and checks", async () => {
    const R2 = { accountId: "acc", bucket: "books-private", accessKeyId: "AK", secretAccessKey: "secret-ref-1" };
    const P = "co-imp";
    h.configs.set(P, { legalName: "I Co", vatCategory: "B", financialYearEndMonth: 2, r2: R2, pdfPreRead: true });
    h.setRoles(P, ROLES);
    await ensureBook(h.ctx, P);
    const bank = await saveBankAccount(h.ctx, P, { name: "Cheque" });
    const k1 = `accounting/${P}/statements/i1.pdf`;
    const k2 = `accounting/${P}/statements/i2.pdf`;
    await db.queuePdfRead(h.ctx.db, P, "b", k1);
    await db.queuePdfRead(h.ctx.db, P, "b", k2);
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET status = 'drafted', draft_csv = 'x', checks = '{"passed":true}'::jsonb WHERE company_id = $1`, [P]);
    const csv = skimToCsv(parseSkim(JSON.stringify(SKIM))!);
    const user = { kind: "user" as const, userId: "user-owner" };
    const left = async (k: string) => (await h.q(`SELECT status, draft_csv, checks FROM plugin_accounting_03d0185a67.pdf_reads WHERE object_key = $1`, [k]))[0] as Record<string, any>;
    expect(await importStatement(h.ctx, P, user, { bankAccountId: bank.id, content: csv, fileName: "i1.pdf", pdfObjectKey: k1 })).toMatchObject({ duplicateFile: false });
    expect(await left(k1)).toMatchObject({ status: "drafted", draft_csv: null, checks: { passed: true } });
    expect(await left(k2)).toMatchObject({ draft_csv: "x" });
    expect(await importStatement(h.ctx, P, user, { bankAccountId: bank.id, content: csv, fileName: "i2.pdf", pdfObjectKey: k2 })).toMatchObject({ duplicateFile: true });
    expect(await left(k2)).toMatchObject({ status: "drafted", draft_csv: null, checks: { passed: true } });
  });

  it("zoom: a zoom that still fails is failed with its checks, after exactly one round", async () => {
    fake.texts = [bad3(), bad3()];
    await enqueue("zf.pdf");
    await tick();
    expect(await tick()).toMatchObject({ outcome: "failed" });
    const r = await row("zf.pdf");
    expect(r).toMatchObject({ status: "failed", draft_csv: null });
    expect(r.checks).toMatchObject({ passed: false, zoomed: [1, 2] });
    expect(await tick()).toEqual({ outcome: "idle" });
    expect(fake.interactions()).toBe(2);
  });

  it("zoom: more than 4 pages to zoom is failed with no call", async () => {
    const rows = [1, 2, 3, 4, 5].map((p, i) => ({ date: "2026-09-01", description: `Row ${i}`, reference: "", amount: 10, balance: 10 * (i + 1) + 1, page: p }));
    fake.text = JSON.stringify({ ...SKIM, openingBalance: 0, closingBalance: 50, rows, emptyPages: [1, 2, 3, 4, 5] });
    await enqueue("many.pdf");
    await tick({}, 5);
    expect(await tick({}, 5)).toMatchObject({ outcome: "failed" });
    expect(fake.interactions()).toBe(1);
    expect(await row("many.pdf")).toMatchObject({ status: "failed" });
  });

  it("deletes expired and old rows, and clears the draft when the file is imported", async () => {
    await enqueue("old.pdf");
    await enqueue("stale.pdf");
    await enqueue("fresh.pdf");
    await enqueue("imp.pdf");
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET status = 'drafted', draft_csv = 'x', checks = '{"passed":true}'::jsonb`);
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET created_at = now() - interval '91 days', expires_at = now() - interval '61 days' WHERE object_key = 'old.pdf'`);
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET created_at = now() - interval '31 days', expires_at = now() - interval '1 day' WHERE object_key = 'stale.pdf'`);
    await db.clearPdfDraft(h.ctx.db, CO, "imp.pdf");
    expect(await row("imp.pdf")).toMatchObject({ status: "drafted", draft_csv: null, checks: { passed: true } });
    expect(await db.retirePdfReads(h.ctx.db)).toEqual({ expired: 1, deleted: 1 });
    expect(await row("old.pdf")).toBeUndefined();
    expect(await row("stale.pdf")).toMatchObject({ status: "expired", draft_csv: null });
    expect(await row("fresh.pdf")).toMatchObject({ status: "drafted", draft_csv: "x" });
  });

  it("pdf-statements returns the draft per file, csv only while drafted", async () => {
    const R2 = { accountId: "acc", bucket: "books-private", accessKeyId: "AK", secretAccessKey: "secret-ref-1" };
    const P = "co-draft";
    h.configs.set(P, { legalName: "D Co", vatCategory: "B", financialYearEndMonth: 2, r2: R2, pdfPreRead: true });
    h.setRoles(P, ROLES);
    await ensureBook(h.ctx, P);
    const bank = await saveBankAccount(h.ctx, P, { name: "Cheque" });
    const keys = ["a", "b", "c"].map((n) => `accounting/${P}/statements/${n}.pdf`);
    const q = await queuePdfStatements(h.ctx, P, { kind: "user", userId: "user-owner" }, { bankAccountId: bank.id, files: keys.map((k) => ({ objectKey: k, fileName: k.split("/").pop() })) });
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET status = 'drafted', draft_csv = 'CSV', checks = '{"passed":true,"zoomed":[1,2],"skim":{"rows":[]}}'::jsonb WHERE object_key = $1`, [keys[0]]);
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET status = 'failed', checks = '{"passed":false}'::jsonb WHERE object_key = $1`, [keys[1]]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([37, 80]))));
    try {
      const out = await pdfStatementsTool(h.ctx, P, { batchId: q.batchId });
      expect(out.files.map((f: any) => f.draft)).toEqual([
        { status: "drafted", csv: "CSV", checks: { passed: true, zoomed: [1, 2] }, pagesZoomed: [1, 2] },
        { status: "failed", csv: null, checks: { passed: false }, pagesZoomed: [] },
        { status: "queued", csv: null, checks: null, pagesZoomed: [] },
      ]);
      expect(out.next[0]).toContain("drafted");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the batch text tells the agent to use a drafted draft and still import", () => {
    const text = pdfBatchIssueText({ id: "b1", name: "Cheque" }, "batch-1", ["a.pdf"]);
    expect(text).toContain("`drafted`");
    expect(text).toContain("still checked again at import");
  });

  it("two ticks at once: one claim wins and one upload happens", async () => {
    await enqueue("c.pdf");
    const [a, b] = await Promise.all([tick(), tick()]);
    expect([a.outcome, b.outcome].sort()).toEqual(["drafted", "idle"]);
    expect(fake.uploads()).toBe(1);
    expect(fake.interactions()).toBe(1);
  });

  it("a row someone else claimed is left alone until the claim runs out", async () => {
    await enqueue("d.pdf");
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET claim_token = 'other', claimed_until = now() + interval '200 seconds'`);
    expect(await tick()).toEqual({ outcome: "idle" });
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET claimed_until = now() - interval '1 second'`);
    expect(await tick()).toMatchObject({ outcome: "drafted" });
  });

  it("a refused call (charged: no) backs off 2, 10, 30 min and the third failure hands the file back; the spend is released", async () => {
    fake.callStatus = 429;
    await enqueue("e.pdf");
    for (const [n, status] of [[1, "queued"], [2, "queued"], [3, "failed"]] as const) {
      await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET next_try_at = now() WHERE object_key = 'e.pdf'`);
      await tick();
      const r = await row("e.pdf");
      expect(r).toMatchObject({ attempts: n, status, claim_token: null });
      if (status === "queued") expect(r.later).toBe(true);
    }
    const waits = await h.q(`SELECT 1 FROM plugin_accounting_03d0185a67.pdf_reads WHERE object_key = 'e.pdf' AND status = 'failed' AND checks->>'note' = 'Gemini rate_limited'`);
    expect(waits).toHaveLength(1);
    const spend = [...h.state].filter(([k]) => k.includes("gemini-files-spend"));
    expect(spend).toHaveLength(3);
    expect(spend.map(([, v]) => v)).toEqual([0, 0, 0]);
    expect(fake.deletes()).toBe(3);
  });

  it("the first back-off is 2 minutes", async () => {
    fake.callStatus = 429;
    await enqueue("e2.pdf");
    await tick();
    const [r] = await h.q(`SELECT extract(epoch FROM (next_try_at - now())) AS secs FROM plugin_accounting_03d0185a67.pdf_reads WHERE object_key = 'e2.pdf'`);
    expect(Number(r!.secs)).toBeGreaterThan(100);
    expect(Number(r!.secs)).toBeLessThanOrEqual(120);
  });

  it("a failure that may have been charged is never retried: failed, the agent reads it itself", async () => {
    fake.callStatus = 500;
    await enqueue("f.pdf");
    expect(await tick()).toMatchObject({ outcome: "failed" });
    expect(await row("f.pdf")).toMatchObject({ status: "failed", attempts: 1 });
    expect(await tick()).toEqual({ outcome: "idle" });
    expect(fake.interactions()).toBe(1);
  });

  it("a PDF with its pages in object streams reaches Gemini (page count not 0)", async () => {
    await enqueue("os.pdf");
    expect(await tick({ loadBytes: async () => objStmPdf(3) })).toMatchObject({ outcome: "drafted" });
    expect(await row("os.pdf")).toMatchObject({ pages: 3 });
    expect(fake.interactions()).toBe(1);
  });

  it("over 12 pages inside object streams is still refused with no call", async () => {
    await enqueue("os13.pdf");
    expect(await tick({ loadBytes: async () => objStmPdf(10, 3) })).toMatchObject({ outcome: "failed", reason: "too long for pre-read" });
    expect(fake.fetch).not.toHaveBeenCalled();
  });

  it("more than 12 pages: failed with the note and no Gemini call at all", async () => {
    await enqueue("g.pdf");
    expect(await tick({}, 13)).toMatchObject({ outcome: "failed", reason: "too long for pre-read" });
    expect(await row("g.pdf")).toMatchObject({ status: "failed", pages: 13 });
    expect(fake.fetch).not.toHaveBeenCalled();
  });

  it("a throwing read of the switch, the key or the spend state, or a switch that is off, makes no call and counts no attempt", async () => {
    await enqueue("h.pdf");
    const cases: Array<[string, () => void, () => void]> = [
      ["switch read throws", () => void (h.ctx.config.get = async () => { throw new Error("config down"); }), () => void (h.ctx.config.get = async (c?: string) => h.configs.get(c ?? "") ?? {})],
      ["switch off", () => h.configs.set(CO, { jev: { apiKey: "gk-test" } }), () => h.configs.set(CO, { pdfPreRead: true, jev: { apiKey: "gk-test" } })],
      ["no key", () => h.configs.set(CO, { pdfPreRead: true }), () => h.configs.set(CO, { pdfPreRead: true, jev: { apiKey: "gk-test" } })],
    ];
    for (const [, on, off] of cases) {
      await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET next_try_at = now()`);
      on();
      try {
        expect(await tick()).toMatchObject({ outcome: "deferred" });
      } finally {
        off();
      }
    }
    expect(await tick({ resolveKey: async () => { throw new Error("secrets down"); } })).toEqual({ outcome: "idle" }); // deferred above, not due yet
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET next_try_at = now()`);
    expect(await tick({ resolveKey: async () => { throw new Error("secrets down"); } })).toMatchObject({ outcome: "deferred" });
    await h.q(`UPDATE plugin_accounting_03d0185a67.pdf_reads SET next_try_at = now()`);
    const realGet = h.ctx.state.get;
    h.ctx.state.get = async (k: { namespace?: string }) => {
      if (k.namespace === "gemini-files-spend") throw new Error("state down");
      return realGet(k as never);
    };
    try {
      expect(await tick()).toMatchObject({ outcome: "deferred", reason: "Gemini spend state unreadable" });
    } finally {
      h.ctx.state.get = realGet;
    }
    expect(fake.uploads()).toBe(0);
    expect(fake.interactions()).toBe(0);
    expect(await row("h.pdf")).toMatchObject({ status: "queued", attempts: 0, claim_token: null });
  });

  it("a failed paid-tier canary defers with no upload and no attempt", async () => {
    fake.canaryStatus = 403;
    await enqueue("i.pdf");
    expect(await tick()).toMatchObject({ outcome: "deferred", reason: "Gemini key not on the paid tier" });
    expect(fake.uploads()).toBe(0);
    expect(await row("i.pdf")).toMatchObject({ attempts: 0, status: "queued" });
  });

  it("the company's share of the day is honoured: a 12-page file reserves about USD 0.20, so the second waits", async () => {
    fake.usage = { total_input_tokens: 11_600, total_output_tokens: 24_400, total_thought_tokens: 0 }; // settles at the reservation
    await enqueue("j1.pdf");
    await enqueue("j2.pdf");
    expect(await tick({}, 12)).toMatchObject({ outcome: "drafted" });
    expect(await tick({}, 12)).toMatchObject({ outcome: "deferred", reason: "Gemini budget_company" });
    expect(fake.uploads()).toBe(1);
    expect(await row("j2.pdf")).toMatchObject({ attempts: 0, status: "queued", later: true });
  });

  it("gemini-sweep deletes own-prefix uploads older than 10 minutes, for companies with a key, and nothing else", async () => {
    await enqueue("k.pdf");
    const own = `pib-accounting-${CO.replace(/[^a-z0-9-]/g, "").slice(0, 8)}-`;
    const old = new Date(Date.now() - 30 * 60_000).toISOString();
    fake.files = [
      { name: "files/old1", displayName: `${own}aaa`, createTime: old },
      { name: "files/new1", displayName: `${own}bbb`, createTime: new Date().toISOString() },
      { name: "files/other", displayName: "pib-crm-telephony-xxxx-ccc", createTime: old },
    ];
    expect(await runGeminiSweep(h.ctx, { fetchImpl: fake.fetch })).toMatchObject({ companies: 1, filesDeleted: 1, errors: 0 });
    expect(fake.calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([`${G}/v1beta/files/old1`]);
  });
});

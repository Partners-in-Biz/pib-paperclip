import { describe, expect, it } from "vitest";
import { attachToIssue, getAttachment, listMailboxes } from "../src/agent-mail.js";
import { attachmentKey, decodeText, isTextAttachment, TEXT_MAX_BYTES } from "../src/gmail/attachments.js";
import { openReplyIssues } from "../src/gmail/sync.js";
import { CO } from "./helpers/memory.js";
import { setup } from "./helpers/setup.js";

const R2 = { r2: { accountId: "acct123", bucket: "pib-private", accessKeyId: "AKID", secretAccessKey: "s3cr3t", prefix: "mailbox" } };
const CSV = "Date,Description,Amount\n2026-09-01,EFT INV-0001,1150.00\n";

function withMessage(ctx: ReturnType<typeof setup>, attachments = [{ attachmentId: "att-1", filename: "Statement Sep.csv", mime: "text/csv", bytes: CSV.length }]) {
  ctx.store.messages.set("gm_acc-1_m1", {
    id: "gm_acc-1_m1", company_id: CO, account_id: "acc-1", subject: "Your statement", body: "", direction: "inbound", status: "synced",
    created_at: new Date().toISOString(), read_at: null, gmail_message_id: "m1", gmail_thread_id: "t1", rfc_message_id: null, in_reply_to: null, refs: [],
    from_addr: { email: "bank@fnb.co.za", name: "FNB" }, to_addrs: [], cc_addrs: [], bcc_addrs: [], snippet: "", labels: [], attachments, bulk: false,
    received_at: new Date().toISOString(), triage: null, triaged_at: null, category: "bank_statement", urgency: null, needs_reply: null, phishing: null,
    client_kind: null, client_ref: null, reply_to: null, sent_context: null, send_key: null, draft: null, send_error: null, bounce: null,
    reply_to_addr: null, map_state: null, map_id: null,
  });
}

describe("list-mailboxes", () => {
  it("lists every account with its status, the default sender and this agent's delegation", async () => {
    const ctx = setup();
    ctx.store.addAccount({ id: "acc-2", company_id: CO, address: "ops@partnersinbiz.online", status: "needs_reconnect", token_sealed: "sealed" });
    ctx.store.delegate("acc-1", "agent-am", { can_send: true });
    ctx.store.delegate("acc-2", "agent-am");
    const result = await listMailboxes(ctx.env, CO, "agent-am");
    expect(result).toMatchObject({ defaultAccountId: "acc-1", defaultAddress: "peet@partnersinbiz.online" });
    expect(result.accounts).toEqual([
      expect.objectContaining({ accountId: "acc-1", status: "connected", isDefault: true, mayRead: true, mayDraft: true, maySend: true, problem: null }),
      expect.objectContaining({ accountId: "acc-2", status: "needs_reconnect", isDefault: false, mayDraft: true, maySend: false, problem: expect.stringMatching(/reconnected by a person/) }),
    ]);
    expect(result.next).toMatch(/mayDraft/);
  });

  it("tells an agent without delegation to ask the owner once", async () => {
    const ctx = setup();
    const result = await listMailboxes(ctx.env, CO, "agent-new");
    expect(result.accounts[0]).toMatchObject({ delegation: null, mayRead: false, mayDraft: false, maySend: false });
    expect(result.next).toMatch(/ask-owner/);
  });
});

describe("get-attachment", () => {
  it("returns a statement's text and a 15-minute private link", async () => {
    const ctx = setup(R2);
    withMessage(ctx);
    ctx.store.delegate("acc-1", "agent-bk");
    ctx.gmail.attachments.set("m1:att-1", new TextEncoder().encode(CSV));
    const result = await getAttachment(ctx.env, CO, "agent-bk", "gm_acc-1_m1", "att-1");
    expect(result).toMatchObject({ filename: "Statement Sep.csv", mime: "text/csv", bytes: CSV.length, text: CSV, note: null });
    const [[path, object]] = [...ctx.gmail.r2.entries()];
    expect(path).toMatch(new RegExp(`^/pib-private/mailbox/${CO}/attachments/\\d{4}-\\d{2}/[0-9a-f-]{36}-statement-sep\\.csv$`));
    expect(new TextDecoder().decode(object!.body)).toBe(CSV);
    expect(result.url).toMatch(/^https:\/\/acct123\.r2\.cloudflarestorage\.com\/pib-private\/mailbox\//);
    expect(result.url).toContain("X-Amz-Expires=900");
    expect(Date.parse(result.urlExpiresAt!) - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(result.next).toMatch(/import-statement/);
  });

  it("works without R2 for text files, and says what is missing for a PDF", async () => {
    const ctx = setup();
    withMessage(ctx, [
      { attachmentId: "att-1", filename: "statement.ofx", mime: "application/octet-stream", bytes: 20 },
      { attachmentId: "att-2", filename: "POP.pdf", mime: "application/pdf", bytes: 5 },
    ]);
    ctx.store.delegate("acc-1", "agent-bk");
    ctx.gmail.attachments.set("m1:att-1", new TextEncoder().encode("<OFX>...</OFX>"));
    ctx.gmail.attachments.set("m1:att-2", new Uint8Array([37, 80, 68, 70, 45]));
    const ofx = await getAttachment(ctx.env, CO, "agent-bk", "m1", "att-1");
    expect(ofx).toMatchObject({ text: "<OFX>...</OFX>", url: null });
    expect(ofx.note).toMatch(/The text is included/);
    const pdf = await getAttachment(ctx.env, CO, "agent-bk", "m1", "att-2");
    expect(pdf).toMatchObject({ text: null, url: null });
    expect(pdf.note).toMatch(/ask-owner/);
    expect(ctx.gmail.r2.size).toBe(0);
  });

  it("finds the file again when Gmail issued a new attachment id", async () => {
    const ctx = setup(R2);
    withMessage(ctx, [{ attachmentId: "stale", filename: "Statement.csv", mime: "text/csv", bytes: CSV.length }]);
    ctx.store.delegate("acc-1", "agent-bk");
    ctx.gmail.addMessage({ id: "m1", headers: { From: "bank@fnb.co.za", Subject: "Your statement" }, payload: { mimeType: "multipart/mixed", parts: [{ mimeType: "text/csv", filename: "Statement.csv", attachmentId: "fresh", size: CSV.length }] } });
    ctx.gmail.attachments.set("m1:fresh", new TextEncoder().encode(CSV));
    const result = await getAttachment(ctx.env, CO, "agent-bk", "gm_acc-1_m1", "stale");
    expect(result.text).toBe(CSV);
  });

  it("finds the message from the Gmail id and the mailbox address in the Bank statement issue", async () => {
    const ctx = setup();
    withMessage(ctx);
    ctx.store.addAccount({ id: "acc-2", company_id: CO, address: "accounts@partnersinbiz.online", token_sealed: "sealed" });
    ctx.store.delegate("acc-1", "agent-bk", { can_draft: false });
    ctx.gmail.attachments.set("m1:att-1", new TextEncoder().encode(CSV));
    const result = await getAttachment(ctx.env, CO, "agent-bk", "m1", "att-1", "peet@partnersinbiz.online");
    expect(result).toMatchObject({ accountId: "acc-1", gmailMessageId: "m1", text: CSV });
    await expect(getAttachment(ctx.env, CO, "agent-bk", "m1", "att-1", "accounts@partnersinbiz.online")).rejects.toThrow(/Message not found/);
    await expect(getAttachment(ctx.env, CO, "agent-bk", "m1", "att-1", "nobody@x.co")).rejects.toThrow(/No mailbox nobody@x\.co/);
  });

  it("needs read access, a listed attachment, and a connected mailbox", async () => {
    const ctx = setup();
    withMessage(ctx);
    await expect(getAttachment(ctx.env, CO, "agent-x", "gm_acc-1_m1", "att-1")).rejects.toThrow(/You may not read peet@partnersinbiz\.online\. Call list-mailboxes: that mailbox carries an askToOwner card/);
    ctx.store.delegate("acc-1", "agent-x");
    await expect(getAttachment(ctx.env, CO, "agent-x", "gm_acc-1_m1", "nope")).rejects.toThrow(/get-message lists each attachmentId/);
    ctx.store.accounts.get("acc-1")!.status = "needs_reconnect";
    await expect(getAttachment(ctx.env, CO, "agent-x", "gm_acc-1_m1", "att-1")).rejects.toThrow(/not connected to Gmail right now/);
  });

  it("returns text only for statement-like files up to 200 KB", () => {
    expect(isTextAttachment("x.CSV", "application/octet-stream")).toBe(true);
    expect(isTextAttachment("x.qif", "")).toBe(true);
    expect(isTextAttachment("x.bin", "text/plain")).toBe(true);
    expect(isTextAttachment("x.pdf", "application/pdf")).toBe(false);
    expect(TEXT_MAX_BYTES).toBe(200 * 1024);
    expect(decodeText(new Uint8Array([0x52, 0xe9, 0x73]))).toBe("Rés");
    expect(decodeText(new TextEncoder().encode("﻿Date,Amount"))).toBe("Date,Amount");
    expect(() => attachmentKey({ prefix: "mailbox" }, "../evil", "a.csv")).toThrow(/Unsafe/);
  });
});

describe("attach-to-issue and reply-issue auto-attachments", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  it("auto-attaches inbound email files onto the created Reply-needed issue before waking the agent", async () => {
    const ctx = setup({ triageIssueAssignee: "agent-am", replyIssues: true });
    ctx.store.messages.set("gm_acc-1_m-reply", {
      id: "gm_acc-1_m-reply", company_id: CO, account_id: "acc-1", subject: "Veranderinge", body: "", direction: "inbound", status: "synced",
      created_at: new Date().toISOString(), read_at: null, gmail_message_id: "m-reply", gmail_thread_id: "t-reply", rfc_message_id: null, in_reply_to: null, refs: [],
      from_addr: { email: "info@saexclusiveauctions.co.za", name: "SA Exclusive Auctions" }, to_addrs: [], cc_addrs: [], bcc_addrs: [],
      snippet: "Update net die logo asb", labels: [],
      attachments: [
        { attachmentId: "att-a", filename: "Auction Rooms.png", mime: "image/png", bytes: PNG.length },
        { attachmentId: "att-b", filename: "Live and Upcoming.png", mime: "image/png", bytes: PNG.length },
      ],
      bulk: false, received_at: new Date().toISOString(),
      triage: { category: "client", urgency: 2, needsReply: 0.9, phishing: 0, confidence: 0.9, clientKind: null, clientRef: null, clientName: null, source: "rules", clientSource: null, decisionIds: {}, model: "rules", labels: [] },
      triaged_at: new Date().toISOString(), category: "client", urgency: 2, needs_reply: 0.9, phishing: 0,
      client_kind: null, client_ref: null, reply_to: null, sent_context: null, send_key: null, draft: null, send_error: null, bounce: null,
      reply_to_addr: null, map_state: null, map_id: null,
    });
    ctx.gmail.attachments.set("m-reply:att-a", PNG);
    ctx.gmail.attachments.set("m-reply:att-b", PNG);

    const events: string[] = [];
    const origCreateAttachment = ctx.host.ctx.issues.createAttachment;
    const origWake = ctx.host.ctx.issues.requestWakeup;
    ctx.host.ctx.issues.createAttachment = async (input) => {
      events.push(`attach:${input.filename}`);
      return origCreateAttachment(input);
    };
    ctx.host.ctx.issues.requestWakeup = async (id, cid, opts) => {
      events.push(`wake:${id}`);
      return origWake(id, cid, opts);
    };

    const opened = await openReplyIssues(ctx.env, await ctx.loaded(), ctx.account, [ctx.store.messages.get("gm_acc-1_m-reply")!]);
    expect(opened).toBe(1);
    const [issueId] = [...ctx.host.issues.keys()];
    expect(ctx.host.attachments.get(issueId!)?.map((a) => a.originalFilename)).toEqual(["Auction Rooms.png", "Live and Upcoming.png"]);
    expect(events).toEqual(["attach:Auction Rooms.png", "attach:Live and Upcoming.png", `wake:${issueId}`]);
  });

  it("attach-to-issue copies all or one attachment onto a target issue and deduplicates retries", async () => {
    const ctx = setup();
    withMessage(ctx, [
      { attachmentId: "att-1", filename: "Auction Rooms.png", mime: "image/png", bytes: PNG.length },
      { attachmentId: "att-2", filename: "Live and Upcoming.png", mime: "image/png", bytes: PNG.length },
    ]);
    ctx.store.delegate("acc-1", "agent-pib");
    ctx.gmail.attachments.set("m1:att-1", PNG);
    ctx.gmail.attachments.set("m1:att-2", PNG);
    const target = await ctx.host.ctx.issues.create({ companyId: CO, title: "Spec ticket" });

    const first = await attachToIssue(ctx.env, CO, "agent-pib", { messageId: "gm_acc-1_m1", issueId: target.id });
    expect(first.attached).toHaveLength(2);
    expect(first.alreadyAttached).toEqual([]);
    expect(first.skipped).toEqual([]);
    expect(ctx.host.attachments.get(target.id)?.map((a) => a.originalFilename)).toEqual(["Auction Rooms.png", "Live and Upcoming.png"]);

    // Second call deduplicates instead of uploading twice.
    const second = await attachToIssue(ctx.env, CO, "agent-pib", { messageId: "gm_acc-1_m1", issueId: target.id });
    expect(second.attached).toHaveLength(0);
    expect(second.alreadyAttached).toEqual(["Auction Rooms.png", "Live and Upcoming.png"]);
    expect(ctx.host.attachments.get(target.id)).toHaveLength(2);
  });

  it("attach-to-issue enforces mailbox read delegation and refuses private client messages", async () => {
    const ctx = setup();
    withMessage(ctx, [{ attachmentId: "att-1", filename: "doc.png", mime: "image/png", bytes: PNG.length }]);
    const target = await ctx.host.ctx.issues.create({ companyId: CO, title: "Spec ticket" });
    await expect(attachToIssue(ctx.env, CO, "agent-no-read", { messageId: "gm_acc-1_m1", issueId: target.id })).rejects.toThrow(/You may not read/);

    ctx.store.delegate("acc-1", "agent-reader");
    ctx.store.messages.get("gm_acc-1_m1")!.sent_context = { plugin: "partnersinbiz.crm", kind: "client_message", id: "cm-1" };
    await expect(attachToIssue(ctx.env, CO, "agent-reader", { messageId: "gm_acc-1_m1", issueId: target.id })).rejects.toThrow(/Private client messages/);
  });
});

describe("get-attachment file mode", () => {
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
  const ftyp = (brand: string) => Uint8Array.from([0, 0, 0, 24, ...Buffer.from(`ftyp${brand}`, "latin1"), 0, 0, 0, 0, 0, 0, 0, 0]);

  function fileSetup(filename: string, bytes: Uint8Array, mime = "application/octet-stream") {
    const ctx = setup(R2);
    withMessage(ctx, [{ attachmentId: "att-1", filename, mime, bytes: bytes.length }]);
    ctx.store.delegate("acc-1", "agent-bk");
    ctx.gmail.attachments.set("m1:att-1", bytes);
    return ctx;
  }
  const call = (ctx: ReturnType<typeof setup>, file?: boolean) =>
    getAttachment(ctx.env, CO, "agent-bk", "gm_acc-1_m1", "att-1", null, file === undefined ? undefined : { file });
  type FileOut = { file: { filename: string; mimeType: string; data: string } };

  it("without file the result is the statement shape and has no file key", async () => {
    const ctx = setup(R2);
    withMessage(ctx);
    ctx.store.delegate("acc-1", "agent-bk");
    ctx.gmail.attachments.set("m1:att-1", new TextEncoder().encode(CSV));
    const result = await call(ctx);
    expect(result).not.toHaveProperty("file");
    expect(result.text).toBe(CSV);
    expect(result.url).toMatch(/^https:\/\//);
    expect(await call(ctx, false)).not.toHaveProperty("file");
  });

  it("returns the bytes of a PNG labelled octet-stream, with no R2 upload and no url", async () => {
    const ctx = fileSetup("IMG_0001", PNG);
    const result = await call(ctx, true);
    expect(result).toMatchObject({ url: null, urlExpiresAt: null, text: null, bytes: PNG.length });
    const { file } = result as unknown as FileOut;
    expect(file).toEqual({ filename: "IMG_0001.png", mimeType: "image/png", data: Buffer.from(PNG).toString("base64") });
    expect(Buffer.from(file.data, "base64")).toEqual(Buffer.from(PNG));
    expect(ctx.gmail.r2.size).toBe(0);
    expect(ctx.gmail.calls.filter((c) => c.url.host.endsWith(".r2.cloudflarestorage.com"))).toHaveLength(0);
  });

  it.each([
    ["IMG_0001", "IMG_0001.png"],
    ["scan.dat", "scan.dat.png"],
    ["photo.PNG", "photo.PNG"],
    ["../a/b.png", "ab.png"],
    ["", "attachment.png"],
    [".hidden.png", "hidden.png"],
  ])("makes %j an upload-safe name (%j)", async (name, expected) => {
    const ctx = fileSetup(name, PNG);
    const { file } = (await call(ctx, true)) as unknown as FileOut;
    expect(file.filename).toBe(expected);
    expect(file.filename).not.toMatch(/[/\\]|^\./);
  });

  it("keeps a .JPG name on a JPEG", async () => {
    const ctx = fileSetup("photo.JPG", Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]));
    expect(((await call(ctx, true)) as unknown as FileOut).file).toMatchObject({ filename: "photo.JPG", mimeType: "image/jpeg" });
  });

  it("refuses a text body labelled image/png, an SVG and a docx, with no file", async () => {
    for (const [name, mime, body] of [
      ["fake.png", "image/png", new TextEncoder().encode("just some text")],
      ["logo.svg", "image/svg+xml", new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")],
      ["doc.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", Uint8Array.from([0x50, 0x4b, 3, 4, 0, 0])],
    ] as const) {
      await expect(call(fileSetup(name, body, mime), true)).rejects.toThrow(/file:true cannot return .*not one of image\/jpeg/);
    }
  });

  it.each([
    ["heic", false],
    ["M4A ", false],
    ["qt  ", false],
    ["isom", true],
    ["mp42", true],
    ["M4V ", true],
  ])("treats ftyp brand %j as MP4 video: %s", async (brand, accepted) => {
    const ctx = fileSetup("clip.bin", ftyp(brand));
    if (accepted) expect(((await call(ctx, true)) as unknown as FileOut).file).toMatchObject({ mimeType: "video/mp4", filename: "clip.bin.mp4" });
    else await expect(call(ctx, true)).rejects.toThrow(/cannot return/);
  });

  it("still needs read access, a listed attachment and the 25 MB cap in file mode", async () => {
    const ctx = fileSetup("a.png", PNG);
    await expect(getAttachment(ctx.env, CO, "agent-x", "gm_acc-1_m1", "att-1", null, { file: true })).rejects.toThrow(/You may not read/);
    await expect(getAttachment(ctx.env, CO, "agent-bk", "gm_acc-1_m1", "nope", null, { file: true })).rejects.toThrow(/get-message lists each attachmentId/);
    const big = setup(R2);
    withMessage(big, [{ attachmentId: "att-1", filename: "big.png", mime: "image/png", bytes: 26 * 1024 * 1024 }]);
    big.store.delegate("acc-1", "agent-bk");
    await expect(call(big, true)).rejects.toThrow(/larger than 25 MB/);
  });
});

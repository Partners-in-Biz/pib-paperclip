import { describe, expect, it } from "vitest";
import { HANDOFF_EVENTS, MAIL_EVENTS } from "@partnersinbiz/pib-plugin-kit";
import { rememberClientProjects } from "@partnersinbiz/pib-plugin-kit";
import { replyIssueClient, runSyncJob, syncAccount, type SyncStats } from "../src/gmail/sync.js";
import { checkReplyThread } from "../src/done-checks.js";
import type { MessageRow } from "../src/gmail/types.js";
import { CO } from "./helpers/memory.js";
import { jevAnswers } from "./helpers/fake-gmail.js";
import { JEV_CONFIG, setup } from "./helpers/setup.js";

const received = (emitted: Array<{ name: string; payload: Record<string, unknown> }>) => emitted.filter((e) => e.name === MAIL_EVENTS.received);

describe("sync-mailbox", () => {
  it("does a 7-day resync without a cursor: metadata only, stores rows, sets the cursor, emits new mail", async () => {
    const { gmail, store, env, account, loaded, run, host } = setup();
    gmail.addMessage({ id: "m1", headers: { From: "Ann <ann@client.co.za>", To: "peet@partnersinbiz.online", Subject: "Website quote?", "Message-ID": "<m1@client.co.za>" }, snippet: "Can you quote us for a new site?" });
    gmail.addMessage({
      id: "m2",
      headers: { From: "accounts@supplier.co.za", To: "peet@partnersinbiz.online", Subject: "Invoice 881", "Content-Type": "multipart/mixed; boundary=x" },
      snippet: "Please find attached",
      payload: { mimeType: "multipart/mixed", parts: [{ mimeType: "text/plain", data: "secret body" }, { mimeType: "application/pdf", filename: "INV-881.pdf", attachmentId: "att-1", size: 5120 }] },
    });
    gmail.addMessage({ id: "m3", labelIds: ["SENT"], headers: { From: "peet@partnersinbiz.online", To: "x@y.co", Subject: "Sent by me" } });
    gmail.addMessage({ id: "m4", labelIds: ["DRAFT"], headers: { From: "peet@partnersinbiz.online", Subject: "Draft" } });

    const stats = (await syncAccount(env, await loaded(), account, await run())) as SyncStats;
    expect(stats.mode).toBe("full");
    expect(stats.stored).toBe(3);
    expect(stats.triaged).toBe(2);
    expect(store.accounts.get("acc-1")!.history_id).toBe(String(gmail.historyId));

    // Headers via format=metadata; attachment names via the parts-only mask; never a full body.
    const gets = gmail.calls.filter((c) => c.method === "GET" && /\/messages\/m\d$/.test(c.url.pathname));
    expect(gets.every((c) => c.url.searchParams.get("format") === "metadata" || c.url.searchParams.has("fields"))).toBe(true);
    expect(gets.find((c) => c.url.searchParams.has("fields"))?.url.pathname).toMatch(/m2$/);
    expect(gets.find((c) => c.url.searchParams.get("format") === "metadata")!.url.searchParams.getAll("metadataHeaders")).toContain("In-Reply-To");

    const m2 = store.messages.get("gm_acc-1_m2")!;
    expect(m2.attachments).toEqual([{ attachmentId: "att-1", filename: "INV-881.pdf", mime: "application/pdf", bytes: 5120 }]);
    expect(JSON.stringify(m2)).not.toContain("secret body");
    expect(store.messages.get("gm_acc-1_m3")!.direction).toBe("outbound");
    expect(store.messages.has("gm_acc-1_m4")).toBe(false);
    const m1 = store.messages.get("gm_acc-1_m1")!;
    expect(m1.from_addr).toEqual({ email: "ann@client.co.za", name: "Ann" });
    expect(m1.rfc_message_id).toBe("<m1@client.co.za>");
    expect(m1.read_at).toBeNull();

    const events = received(host.emitted);
    expect(events.map((e) => e.payload.key).sort()).toEqual(["mail:m1", "mail:m2"]);
    const payload = events.find((e) => e.payload.key === "mail:m2")!.payload;
    expect(payload).toMatchObject({ accountAddress: gmail.email, messageId: "m2", threadId: "t-m2", subject: "Invoice 881", triage: { category: "invoice_or_bill" } });
    expect(host.emitted.every((e) => e.companyId === CO)).toBe(true);
  });

  it("follows history from the cursor: fetches only new messages, applies label changes, moves the cursor", async () => {
    const { gmail, store, env, account, loaded, run } = setup();
    gmail.addMessage({ id: "old", headers: { From: "a@b.co", Subject: "Old" } });
    await syncAccount(env, await loaded(), account, await run());
    const cursor = store.accounts.get("acc-1")!.history_id;
    gmail.calls.length = 0;

    gmail.addMessage({ id: "new", headers: { From: "c@d.co", Subject: "New one" } });
    gmail.changeLabels("old", ["INBOX"]); // read in Gmail
    const again = { ...store.accounts.get("acc-1")! };
    const stats = (await syncAccount(env, await loaded(), again, await run())) as SyncStats;

    expect(stats.mode).toBe("history");
    expect(gmail.calls.find((c) => c.url.pathname.endsWith("/history"))!.url.searchParams.get("startHistoryId")).toBe(cursor);
    expect(gmail.count("GET", "/profile")).toBe(0);
    expect(gmail.calls.filter((c) => /\/messages\/old$/.test(c.url.pathname))).toHaveLength(0);
    expect(stats.stored).toBe(1);
    expect(stats.labelUpdates).toBe(1);
    expect(store.messages.get("gm_acc-1_old")!.read_at).not.toBeNull();
    expect(store.accounts.get("acc-1")!.history_id).toBe(String(gmail.historyId));
  });

  it("resyncs the last 7 days when Gmail says the cursor expired (404)", async () => {
    const { gmail, store, env, account, loaded, run } = setup();
    account.history_id = "5";
    store.accounts.get("acc-1")!.history_id = "5";
    gmail.minHistoryId = 900;
    gmail.addMessage({ id: "x1", headers: { From: "a@b.co", Subject: "Hello" } });
    const stats = (await syncAccount(env, await loaded(), account, await run())) as SyncStats;
    expect(stats.mode).toBe("full");
    expect(gmail.count("GET", "/profile")).toBe(1);
    expect(gmail.calls.find((c) => c.url.pathname.endsWith("/messages") && c.method === "GET")!.url.searchParams.get("q")).toContain("newer_than:7d");
    expect(stats.stored).toBe(1);
    expect(store.accounts.get("acc-1")!.history_id).toBe(String(gmail.historyId));
  });

  it("re-emits the last 30 minutes on every run with the same keys", async () => {
    const { gmail, env, account, loaded, run, host, store } = setup();
    gmail.addMessage({ id: "r1", headers: { From: "ann@client.co.za", Subject: "Question" } });
    await syncAccount(env, await loaded(), account, await run());
    const first = received(host.emitted).map((e) => e.payload.key);
    await syncAccount(env, await loaded(), { ...store.accounts.get("acc-1")! }, await run());
    const all = received(host.emitted).map((e) => e.payload.key);
    expect(first).toEqual(["mail:r1"]);
    expect(all).toEqual(["mail:r1", "mail:r1"]);
  });

  it("creates PiB labels once and applies them in one batch per label", async () => {
    const { gmail, env, account, loaded, run, store } = setup();
    gmail.addMessage({ id: "p1", headers: { From: "ann@client.co.za", Subject: "Proof of payment INV-7" } });
    gmail.addMessage({ id: "p2", headers: { From: "bob@client.co.za", Subject: "Remittance advice" } });
    await syncAccount(env, await loaded(), account, await run());
    expect(gmail.labels.map((l) => l.name)).toEqual(expect.arrayContaining(["PiB", "PiB/POP"]));
    const batches = gmail.calls.filter((c) => c.url.pathname.endsWith("/batchModify"));
    expect(batches).toHaveLength(1);
    expect(JSON.parse(batches[0]!.body!).ids.sort()).toEqual(["p1", "p2"]);
    expect(gmail.messages.get("p1")!.labelIds).toContain(store.accounts.get("acc-1")!.label_ids!["PiB/POP"]);
    // Cached: a second run does not create labels again.
    gmail.addMessage({ id: "p3", headers: { From: "c@client.co.za", Subject: "POP attached" } });
    await syncAccount(env, await loaded(), { ...store.accounts.get("acc-1")! }, await run());
    expect(gmail.calls.filter((c) => c.method === "POST" && c.url.pathname.endsWith("/labels"))).toHaveLength(2);
  });

  it("skips a locked account and companies whose settings were never saved", async () => {
    const { env, account, loaded, run, store, gmail, host } = setup();
    store.locks.add("acc-1");
    expect(await syncAccount(env, await loaded(), account, await run())).toEqual({ skipped: expect.any(String) });
    store.locks.clear();
    (host.ctx.config as { get: () => Promise<unknown> }).get = async () => ({});
    gmail.addMessage({ id: "z", headers: { From: "a@b.co", Subject: "x" } });
    expect(await runSyncJob(env)).toEqual({ accounts: 1, synced: 0, failed: 0, leadsResent: 0, leadsFailed: 0 });
    expect(gmail.calls).toHaveLength(0);
  });

  it("opens one reply issue per thread when an assignee is set", async () => {
    const { gmail, env, host, store, loaded, run, account } = setup({ ...JEV_CONFIG, triageIssueAssignee: "agent-42" });
    // A lead from a known CRM contact: the CRM opens nothing, so the Mailbox asks for a reply.
    store.crm.push({ kind: "contact", id: "c-new", name: "New Prospect", domain: null, emails: ["new@prospect.co.za"], accountIds: [] });
    gmail.jevResponse = jevAnswers({
      category: { type: "choice", choice: "lead", probabilities: { lead: 0.92 }, confidence: 0.92 },
      urgency: { type: "score", score: 1.4, probabilities: { "1": 0.6, "2": 0.4 }, confidence: 0.6 },
      needs_reply: { type: "noul", noul: 0.95 },
      phishing: { type: "noul", noul: 0.01 },
    });
    gmail.addMessage({ id: "q1", threadId: "th-1", headers: { From: "new@prospect.co.za", Subject: "Quote for a website?" }, snippet: "We are interested in a new site" });
    await syncAccount(env, await loaded(), account, await run());
    gmail.addMessage({ id: "q2", threadId: "th-1", headers: { From: "new@prospect.co.za", Subject: "Re: Quote for a website?" }, snippet: "Following up on pricing" });
    await syncAccount(env, await loaded(), { ...store.accounts.get("acc-1")! }, await run());
    const issues = [...host.issues.values()];
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ assigneeAgentId: "agent-42", status: "todo", originKind: "plugin:partnersinbiz.mailbox", originId: "mailbox:reply:acc-1:th-1" });
    expect(host.wakeups).toEqual([issues[0]!.id]);
    // Still open and awake: the new mail goes on the issue as a comment, no second wake.
    expect(host.comments).toHaveLength(1);
    expect(host.comments[0]!.body).toContain("gm_acc-1_q2");
  });
});

describe("the steps after triage", () => {
  type Step = "suppress" | "lane bounce check" | "lead" | "reply issue" | "mail.received";

  /** Six mails in one sync (two opt-outs, two new leads, two client questions), with every step's outside effect written down in the order it happens. */
  async function syncAndRecord(coldLane: boolean) {
    const t = setup({ ...JEV_CONFIG, triageIssueAssignee: "agent-42" });
    t.account.cold_lane = coldLane;
    t.store.crm.push({ kind: "company", id: "co-1", name: "Client Co", domain: "client.co.za", emails: ["ann@client.co.za", "bob@client.co.za"], accountIds: [] });
    t.gmail.jevResponse = (body) => {
      const text = JSON.stringify(body);
      const category = text.includes("Question") ? "client" : text.includes("Quote") ? "lead" : "other";
      return jevAnswers({
        category: { type: "choice", choice: category, probabilities: { [category]: 0.92 }, confidence: 0.92 },
        urgency: { type: "score", score: 1, probabilities: { "1": 1 }, confidence: 0.6 },
        needs_reply: { type: "noul", noul: category === "other" ? 0.05 : 0.95 },
        phishing: { type: "noul", noul: 0.01 },
      })();
    };
    // Mixed on purpose: a step that ran mail by mail, instead of over all mail, would show.
    t.gmail.addMessage({ id: "client-1", headers: { From: "ann@client.co.za", Subject: "Question one" }, snippet: "Can you look at this?" });
    t.gmail.addMessage({ id: "lead-1", headers: { From: "new1@prospect.co.za", Subject: "Quote one" }, snippet: "We are interested in a new site" });
    t.gmail.addMessage({ id: "stop-1", headers: { From: "stop1@list.co.za", Subject: "Re: Offer" }, snippet: "unsubscribe" });
    t.gmail.addMessage({ id: "client-2", headers: { From: "bob@client.co.za", Subject: "Question two" }, snippet: "Can you look at this?" });
    t.gmail.addMessage({ id: "lead-2", headers: { From: "new2@prospect.co.za", Subject: "Quote two" }, snippet: "We are interested in a new site" });
    t.gmail.addMessage({ id: "stop-2", headers: { From: "stop2@list.co.za", Subject: "Re: Offer" }, snippet: "unsubscribe" });

    const steps: Array<{ step: Step; of: string }> = [];
    const upsert = t.store.upsertSuppression.bind(t.store);
    t.store.upsertSuppression = async (input) => {
      steps.push({ step: "suppress", of: input.email });
      return upsert(input);
    };
    const query = t.host.ctx.db.query.bind(t.host.ctx.db);
    t.host.ctx.db.query = async <T,>(sql: string, params?: unknown[]) => {
      if (sql.includes(".cold_mailboxes")) steps.push({ step: "lane bounce check", of: "acc-1" });
      return query<T>(sql, params);
    };
    const create = t.host.ctx.issues.create.bind(t.host.ctx.issues);
    t.host.ctx.issues.create = async (input) => {
      steps.push({ step: "reply issue", of: String(input.originId) });
      return create(input);
    };
    const emit = t.host.ctx.events.emit.bind(t.host.ctx.events);
    t.host.ctx.events.emit = async (name, companyId, payload) => {
      const key = String((payload as { key?: unknown }).key);
      if (name === HANDOFF_EVENTS.leadCaptured) steps.push({ step: "lead", of: key });
      if (name === MAIL_EVENTS.received) steps.push({ step: "mail.received", of: key });
      return emit(name, companyId, payload);
    };
    const stats = (await syncAccount(t.env, await t.loaded(), t.account, await t.run())) as SyncStats;
    return { stats, order: steps.map((entry) => entry.step), of: (step: Step) => steps.filter((entry) => entry.step === step).map((entry) => entry.of).sort() };
  }

  it.each([
    ["an ordinary mailbox", false],
    ["a cold lane mailbox", true],
  ])("run in this order for %s: suppression, lead hand-off, reply issues without the handed-off leads, mail.received", async (_name, coldLane) => {
    const { stats, order, of } = await syncAndRecord(coldLane);
    expect(order).toEqual([
      ...Array<Step>(2).fill("suppress"),
      ...(coldLane ? (["lane bounce check"] as Step[]) : []),
      ...Array<Step>(2).fill("lead"),
      ...Array<Step>(2).fill("reply issue"),
      ...Array<Step>(6).fill("mail.received"),
    ]);
    expect(of("suppress")).toEqual(["stop1@list.co.za", "stop2@list.co.za"]);
    expect(of("lead")).toEqual(["mail:lead-1", "mail:lead-2"]);
    // Both leads need a reply too: they have no issue only because the CRM took them.
    expect(of("reply issue")).toEqual(["mailbox:reply:acc-1:t-client-1", "mailbox:reply:acc-1:t-client-2"]);
    expect(of("mail.received")).toEqual(["mail:client-1", "mail:client-2", "mail:lead-1", "mail:lead-2", "mail:stop-1", "mail:stop-2"]);
    expect(stats).toMatchObject({ triaged: 6, suppressed: 2, leads: 2, issues: 2, emitted: 6 });
  });
});

describe("reply issues: follow-ups and client projects", () => {
  const needsReply = () =>
    jevAnswers({
      category: { type: "choice", choice: "client", probabilities: { client: 0.92 }, confidence: 0.92 },
      urgency: { type: "score", score: 1.4, probabilities: { "1": 0.6, "2": 0.4 }, confidence: 0.6 },
      needs_reply: { type: "noul", noul: 0.95 },
      phishing: { type: "noul", noul: 0.01 },
    });

  async function firstMail(sender = "ann@client.co.za") {
    const t = setup({ ...JEV_CONFIG, triageIssueAssignee: "agent-42" });
    t.store.crm.push({ kind: "company", id: "co-1", name: "Client Co", domain: "client.co.za", emails: [sender], accountIds: [] });
    t.gmail.jevResponse = needsReply();
    return t;
  }
  const sync = async (t: Awaited<ReturnType<typeof firstMail>>) => syncAccount(t.env, await t.loaded(), { ...t.store.accounts.get("acc-1")! }, await t.run());
  const mail = (t: Awaited<ReturnType<typeof firstMail>>, id: string, from = "ann@client.co.za") =>
    t.gmail.addMessage({ id, threadId: "th-1", headers: { From: from, Subject: "Please fix the site" }, snippet: "Can you look at this" });

  for (const status of ["done", "cancelled"]) {
    it(`reopens a ${status} issue and wakes the assignee on new mail`, async () => {
      const t = await firstMail();
      mail(t, "a1");
      await sync(t);
      const issue = [...t.host.issues.values()][0]!;
      issue.status = status;
      t.host.wakeups.length = 0;
      mail(t, "a2");
      await sync(t);
      expect(t.host.issues.size).toBe(1);
      expect(issue.status).toBe("todo");
      expect(t.host.wakeups).toEqual([issue.id]);
      expect(t.host.comments).toHaveLength(1);
      expect(t.host.comments[0]!.body).toContain("reopened");
      expect(t.host.comments[0]!.body).toContain("gm_acc-1_a2");
    });
  }

  it("a reply to a cold lane mailbox: its task sends the agent to a person, never to a draft, and can be closed", async () => {
    const t = await firstMail();
    Object.assign(t.store.accounts.get("acc-1")!, { cold_lane: true, is_default: false, owner_user_id: "u-owner" });
    mail(t, "l1");
    await sync(t);
    mail(t, "l2");
    await sync(t);
    expect(t.host.issues.size).toBe(1);
    const task = [...t.host.issues.values()][0]!;
    expect(task).toMatchObject({ status: "todo", assigneeAgentId: "agent-42" });
    expect(t.host.comments).toHaveLength(1);
    for (const text of [String(task.description), t.host.comments[0]!.body]) {
      expect(text).not.toMatch(/create-draft|send-draft/);
      expect(text).toMatch(/cannot draft or send from it/);
      expect(text).toContain("assigneeUserId `u-owner`");
    }
    const close = (issues: unknown[]) =>
      checkReplyThread(t.store, { id: task.id, companyId: CO, originId: task.originId } as never, { issues: { getSubtree: async () => ({ issues }) } } as never);
    expect((await close([])).done).toBe(false);
    expect(await close([{ id: "child", status: "todo", createdAt: new Date().toISOString(), assigneeUserId: "u-owner" }])).toEqual({ done: true });
  });

  it("wakes a blocked issue without changing its status", async () => {
    const t = await firstMail();
    mail(t, "b1");
    await sync(t);
    const issue = [...t.host.issues.values()][0]!;
    issue.status = "blocked";
    t.host.wakeups.length = 0;
    mail(t, "b2");
    await sync(t);
    expect(issue.status).toBe("blocked");
    expect(t.host.wakeups).toEqual([issue.id]);
    expect(t.host.comments).toHaveLength(1);
  });

  it("leaves a closed issue alone when the new mail does not need a reply", async () => {
    const t = await firstMail();
    mail(t, "c1");
    await sync(t);
    const issue = [...t.host.issues.values()][0]!;
    issue.status = "done";
    t.host.wakeups.length = 0;
    t.gmail.jevResponse = jevAnswers({
      category: { type: "choice", choice: "client", probabilities: { client: 0.92 }, confidence: 0.92 },
      urgency: { type: "score", score: 1, probabilities: { "1": 1 }, confidence: 0.6 },
      needs_reply: { type: "noul", noul: 0.1 },
      phishing: { type: "noul", noul: 0.01 },
    });
    mail(t, "c2");
    await sync(t);
    expect(issue.status).toBe("done");
    expect(t.host.wakeups).toEqual([]);
    expect(t.host.comments).toEqual([]);
  });

  it("leaves a closed issue alone when the thread was answered after the new mail", async () => {
    const t = await firstMail();
    mail(t, "d1");
    await sync(t);
    const issue = [...t.host.issues.values()][0]!;
    issue.status = "done";
    t.host.wakeups.length = 0;
    const receivedAt = new Date(Date.now() - 60_000);
    t.gmail.addMessage({ id: "d2", threadId: "th-1", internalDate: receivedAt.getTime(), headers: { From: "ann@client.co.za", Subject: "Please fix the site" }, snippet: "Can you look at this" });
    t.gmail.addMessage({ id: "d3", threadId: "th-1", labelIds: ["SENT"], headers: { From: t.gmail.email, To: "ann@client.co.za", Subject: "Re: Please fix the site" }, snippet: "Done" });
    await sync(t);
    expect(issue.status).toBe("done");
    expect(t.host.comments).toEqual([]);
  });

  it("does not reopen on a backlog older than 7 days", async () => {
    const t = await firstMail();
    mail(t, "e1");
    await sync(t);
    const issue = [...t.host.issues.values()][0]!;
    issue.status = "done";
    t.host.wakeups.length = 0;
    t.gmail.addMessage({ id: "e2", threadId: "th-1", internalDate: Date.now() - 8 * 86_400_000, headers: { From: "ann@client.co.za", Subject: "Old" }, snippet: "Old" });
    await sync(t);
    expect(issue.status).toBe("done");
    expect(t.host.wakeups).toEqual([]);
  });

  it("opens the issue a failed create left missing", async () => {
    const t = await firstMail();
    t.store.threadIssues.set("acc-1:th-1", null);
    mail(t, "f1");
    await sync(t);
    expect(t.host.issues.size).toBe(1);
    expect(t.store.threadIssues.get("acc-1:th-1")).toBe([...t.host.issues.keys()][0]);
  });

  const linkWebsite = (t: Awaited<ReturnType<typeof firstMail>>) =>
    rememberClientProjects(t.host.ctx, CO, {
      clientKind: "company",
      clientRef: "co-1",
      projects: [
        { projectId: "proj-seo", kind: "seo" },
        { projectId: "proj-web", kind: "website" },
      ],
      updatedAt: new Date().toISOString(),
    });

  it("opens in the client's website project for an outside sender the CRM knows", async () => {
    const t = await firstMail();
    await linkWebsite(t);
    mail(t, "g1");
    await sync(t);
    expect([...t.host.issues.values()][0]).toMatchObject({ projectId: "proj-web", assigneeAgentId: "agent-42" });
  });

  it("opens with no project for a client without a linked project", async () => {
    const t = await firstMail();
    mail(t, "h1");
    await sync(t);
    expect([...t.host.issues.values()][0]!.projectId).toBeUndefined();
    expect(String([...t.host.issues.values()][0]!.description)).toContain("do not guess");
  });

  it("does not file our own staff's mail under the client their address matches", async () => {
    const staff = `stean@${setup().gmail.email.split("@")[1]}`;
    const t = await firstMail();
    // Live case: a staff member's address sits on a CRM contact of one client, so every mail they send matches it.
    t.store.crm.push({ kind: "contact", id: "c-staff", name: "Staff", domain: null, emails: [staff], accountIds: ["co-1"] });
    await linkWebsite(t);
    // A client on copy: not team-only mail, so it still opens a Reply-needed issue (PAR-17319).
    t.gmail.addMessage({ id: "i1", threadId: "th-1", headers: { From: staff, Cc: "ann@client.co.za", Subject: "Please fix the site" }, snippet: "Can you look at this" });
    await sync(t);
    // The CRM match is really there, so this proves the guard and not a missing match.
    expect(t.store.messages.get("gm_acc-1_i1")!.client_ref).toBe("co-1");
    const issue = [...t.host.issues.values()][0]!;
    expect(issue).toBeDefined();
    expect(issue.projectId).toBeUndefined();
  });

  it("opens no issue for team-only mail on a thread no agent wrote on (PAR-17319)", async () => {
    const staff = `stean@${setup().gmail.email.split("@")[1]}`;
    const t = await firstMail();
    t.store.crm.push({ kind: "contact", id: "c-staff", name: "Staff", domain: null, emails: [staff], accountIds: ["co-1"] });
    mail(t, "i2", staff);
    await sync(t);
    expect(t.store.messages.get("gm_acc-1_i2")).toBeDefined();
    expect(t.host.issues.size).toBe(0);
  });

  it("still opens the issue when the project refuses it", async () => {
    const t = await firstMail();
    await linkWebsite(t);
    const create = t.host.ctx.issues.create.bind(t.host.ctx.issues);
    (t.host.ctx.issues as { create: unknown }).create = async (input: { projectId?: string }) => {
      if (input.projectId) throw new Error("project archived");
      return create(input as never);
    };
    mail(t, "j1");
    await sync(t);
    expect(t.host.issues.size).toBe(1);
    expect([...t.host.issues.values()][0]!.projectId).toBeUndefined();
  });

  it("inherits the project of an outbound draft's sourceIssueId when staff replies on that thread", async () => {
    const staff = `stean@${setup().gmail.email.split("@")[1]}`;
    const t = await firstMail();
    t.store.crm.push({ kind: "contact", id: "c-staff", name: "Staff", domain: null, emails: [staff], accountIds: ["co-1"] });
    await linkWebsite(t);
    const source = await t.host.ctx.issues.create({
      companyId: CO,
      title: "Elemental cover page changes",
      projectId: "proj-elemental",
      status: "done",
    });
    await t.store.insertDraft({
      id: "draft-out-1",
      companyId: CO,
      accountId: "acc-1",
      subject: "Elemental cover page preview: your feedback",
      body: "Please review",
      to: [{ email: staff }],
      cc: [],
      bcc: [],
      draft: { by: { kind: "agent", id: "agent-42" }, sourceIssueId: source.id, threadId: null },
    });
    await t.store.markDraftSent(CO, "draft-out-1", {
      accountId: "acc-1",
      fromAddress: t.gmail.email,
      gmailMessageId: "gm-out-1",
      gmailThreadId: "th-1",
      rfcMessageId: "<out-1@partnersinbiz.online>",
      context: { plugin: "partnersinbiz.mailbox", kind: "draft", id: "draft-out-1" },
      sendKey: "draft:draft-out-1",
    });
    mail(t, "k1", staff);
    await sync(t);
    const created = [...t.host.issues.values()].find((issue) => issue.id !== source.id)!;
    expect(created).toBeDefined();
    expect(created.projectId).toBe("proj-elemental");
    expect(String(created.description)).toContain("This issue is in the client's own project");
  });

  it("opens without a project when a staff reply thread's sourceIssueId is missing or projectless", async () => {
    const staff = `stean@${setup().gmail.email.split("@")[1]}`;
    const t = await firstMail();
    await t.store.insertDraft({
      id: "draft-out-2",
      companyId: CO,
      accountId: "acc-1",
      subject: "Internal note",
      body: "Quick check",
      to: [{ email: staff }],
      cc: [],
      bcc: [],
      draft: { by: { kind: "agent", id: "agent-42" }, sourceIssueId: "missing-issue-id", threadId: null },
    });
    await t.store.markDraftSent(CO, "draft-out-2", {
      accountId: "acc-1",
      fromAddress: t.gmail.email,
      gmailMessageId: "gm-out-2",
      gmailThreadId: "th-1",
      rfcMessageId: "<out-2@partnersinbiz.online>",
      context: { plugin: "partnersinbiz.mailbox", kind: "draft", id: "draft-out-2" },
      sendKey: "draft:draft-out-2",
    });
    mail(t, "k2", staff);
    await sync(t);
    const created = [...t.host.issues.values()][0]!;
    expect(created).toBeDefined();
    expect(created.projectId).toBeUndefined();
  });

  it("prefers the CRM client project over an outbound draft's sourceIssueId for an outside client", async () => {
    const t = await firstMail();
    await linkWebsite(t);
    const source = await t.host.ctx.issues.create({
      companyId: CO,
      title: "Other project issue",
      projectId: "proj-other",
      status: "done",
    });
    await t.store.insertDraft({
      id: "draft-out-3",
      companyId: CO,
      accountId: "acc-1",
      subject: "Website quote",
      body: "Following up",
      to: [{ email: "ann@client.co.za" }],
      cc: [],
      bcc: [],
      draft: { by: { kind: "agent", id: "agent-42" }, sourceIssueId: source.id, threadId: null },
    });
    await t.store.markDraftSent(CO, "draft-out-3", {
      accountId: "acc-1",
      fromAddress: t.gmail.email,
      gmailMessageId: "gm-out-3",
      gmailThreadId: "th-1",
      rfcMessageId: "<out-3@partnersinbiz.online>",
      context: { plugin: "partnersinbiz.mailbox", kind: "draft", id: "draft-out-3" },
      sendKey: "draft:draft-out-3",
    });
    mail(t, "k3");
    await sync(t);
    const created = [...t.host.issues.values()].find((issue) => issue.id !== source.id)!;
    expect(created).toBeDefined();
    expect(created.projectId).toBe("proj-web");
  });

  it("resolves a multi-company contact to their sole company with a linked project, or lists all linked companies when multiple have projects", async () => {
    const t = setup({ ...JEV_CONFIG, triageIssueAssignee: "agent-42" });
    t.store.crm.push(
      { kind: "company", id: "co-hold", name: "Intellidrive", domain: "intellidrive.co.za", emails: [], accountIds: [] },
      { kind: "company", id: "co-brand", name: "Covalonic", domain: "covalonic.com", emails: [], accountIds: [] },
      { kind: "contact", id: "ct-jaco", name: "Jaco", domain: null, emails: ["jaco@intellidrive.co.za"], accountIds: ["co-hold", "co-brand"] },
    );
    await rememberClientProjects(t.host.ctx, CO, {
      clientKind: "company",
      clientRef: "co-brand",
      projects: [{ projectId: "proj-cov", kind: "website" }],
      updatedAt: new Date().toISOString(),
    });
    t.gmail.jevResponse = needsReply();
    t.gmail.addMessage({ id: "mc1", threadId: "th-mc1", headers: { From: "Jaco <jaco@intellidrive.co.za>", Subject: "Small request" }, snippet: "Can we update the button?" });
    await syncAccount(t.env, await t.loaded(), { ...t.store.accounts.get("acc-1")! }, await t.run());
    const single = [...t.host.issues.values()][0]!;
    expect(single.projectId).toBe("proj-cov");

    // When a contact has TWO companies with linked projects and the email is ambiguous, don't guess — list all linked companies on the issue.
    t.store.crm.push(
      { kind: "company", id: "co-igen", name: "iGen", domain: "igen.co.za", emails: [], accountIds: [] },
      { kind: "company", id: "co-penny", name: "Penny", domain: null, emails: [], accountIds: [] },
      { kind: "company", id: "co-saga", name: "SA Gun Auctions", domain: "sagunauctions.co.za", emails: [], accountIds: [] },
      { kind: "contact", id: "ct-werner", name: "Werner Vos", domain: null, emails: ["wernervos@igen.co.za"], accountIds: ["co-igen", "co-saga", "co-penny"] },
    );
    await rememberClientProjects(t.host.ctx, CO, { clientKind: "company", clientRef: "co-penny", projects: [{ projectId: "proj-penny", kind: "website" }], updatedAt: new Date().toISOString() });
    await rememberClientProjects(t.host.ctx, CO, { clientKind: "company", clientRef: "co-saga", projects: [{ projectId: "proj-saga", kind: "website" }], updatedAt: new Date().toISOString() });
    t.gmail.addMessage({ id: "mc2", threadId: "th-mc2", headers: { From: "Werner Vos <wernervos@igen.co.za>", Subject: "Exclusive Auctions" }, snippet: "1. Regte Logo insit 2. Verwyder Categories" });
    await syncAccount(t.env, await t.loaded(), { ...t.store.accounts.get("acc-1")! }, await t.run());
    const multi = [...t.host.issues.values()].find((i) => i.originId === "mailbox:reply:acc-1:th-mc2")!;
    expect(multi.projectId).toBeUndefined();
    expect(String(multi.description)).toContain("contact:ct-werner");
    expect(String(multi.description)).toContain("Penny (`company:co-penny`, project linked)");
    expect(String(multi.description)).toContain("SA Gun Auctions (`company:co-saga`, project linked)");
  });

  describe("replyIssueClient", () => {
    const row = (clientSource: string | null, email = "ann@client.co.za") =>
      ({ client_kind: "company", client_ref: "co-1", from_addr: { email }, triage: { clientSource } }) as unknown as MessageRow;
    const own = ["peet@partnersinbiz.online"];
    const scope = { kind: "company", id: "co-1" };

    it.each(["email", "domain", "reply", "mapping", "correction"])("trusts %s from an outside sender", (source) => {
      expect(replyIssueClient(row(source), own)).toEqual(scope);
    });
    it("does not trust Jev's guess or a missing source", () => {
      expect(replyIssueClient(row("jev"), own)).toBeNull();
      expect(replyIssueClient(row(null), own)).toBeNull();
    });
    it("does not trust a CRM match on our own staff or the mailbox itself", () => {
      expect(replyIssueClient(row("email", "stean@partnersinbiz.online"), own)).toBeNull();
      expect(replyIssueClient(row("reply", "PEET@partnersinbiz.online"), own)).toBeNull();
    });
    it("lets a person's correction or a mapping overrule that", () => {
      expect(replyIssueClient(row("correction", "stean@partnersinbiz.online"), own)).toEqual(scope);
      expect(replyIssueClient(row("mapping", "stean@partnersinbiz.online"), own)).toEqual(scope);
    });
    it("does not treat a shared free-mail domain as our staff", () => {
      expect(replyIssueClient(row("email", "ann@gmail.com"), ["peet@gmail.com"])).toEqual(scope);
      expect(replyIssueClient(row("email", "peet@gmail.com"), ["peet@gmail.com"])).toBeNull();
    });
  });
});

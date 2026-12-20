/**
 * 30-day retention of Google-derived mail text (PAR-20329 T2), on a real Postgres with every migration: what is blanked, what is kept,
 * what a dry run does, that a second run changes nothing, and that an issue description is rewritten exactly once.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { SqlStore } from "../src/db.js";
import { followUpComment, replyIssueDescription } from "../src/gmail/sync.js";
import manifest from "../src/manifest.js";
import { NAMESPACE } from "../src/namespace.js";
import { ageIssueDescription, MAIL_TEXT_REMOVED, runRetention } from "../src/retention.js";
import { CO } from "./helpers/memory.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const NOW = Date.parse("2026-12-20T10:00:00Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

describe.skipIf(!available)("mail retention (real Postgres)", () => {
  let pg: PgHarness;
  beforeAll(async () => {
    pg = await startPg();
  }, 180_000);
  afterAll(async () => {
    await pg?.stop();
  });
  beforeEach(async () => {
    await pg.reset();
    await new SqlStore(pg.db).insertAccount({ id: "acc-1", companyId: CO, provider: "gmail", address: "me@x.co", ownerUserId: null, isDefault: true });
  });

  const sql = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pg.client.query(text, params)).rows as T[];

  function boot(config: Record<string, unknown>) {
    const harness = createTestHarness({ manifest, config });
    harness.seed({ companies: [{ id: CO, name: "Co", issuePrefix: "CO" } as never] });
    (harness.ctx as unknown as { db: unknown }).db = pg.db;
    return harness;
  }

  async function message(id: string, o: { status?: string; direction?: string; days: number; thread?: string; decision?: boolean }) {
    await sql(
      `INSERT INTO ${NAMESPACE}.messages (id, company_id, account_id, subject, body, snippet, direction, status, gmail_message_id, gmail_thread_id, labels, attachments,
          triage, category, urgency, needs_reply, phishing, draft, received_at, created_at, send_key, client_ref)
       VALUES ($1, $2, 'acc-1', 'Subject', 'secret body', 'secret snippet', $3, $4, $1, $5, '["INBOX"]'::jsonb, '[{"filename":"a.pdf"}]'::jsonb,
          '{"category":"x"}'::jsonb, 'x', 0.5, 0.6, 0.1, '{"text":"d"}'::jsonb, $6::timestamptz, $6::timestamptz, 'key-' || $1, 'cl-1')`,
      [id, CO, o.direction ?? "inbound", o.status ?? "synced", o.thread ?? `t-${id}`, ago(o.days)],
    );
    if (o.decision !== false) {
      await sql(
        `INSERT INTO ${NAMESPACE}.decisions (id, company_id, purpose, subject_kind, subject_id, question_key, answer_type, confidence, model, created_at)
         VALUES ($1, $2, 'triage', 'message', $3, 'q', 'text', 0.9, 'm', $4::timestamptz)`,
        [`d-${id}`, CO, id, ago(o.days)],
      );
    }
  }
  const row = async (id: string) => (await sql<Record<string, unknown>>(`SELECT * FROM ${NAMESPACE}.messages WHERE id = $1`, [id]))[0]!;
  const logged = (h: ReturnType<typeof boot>, text: string) => h.logs.filter((l) => l.message.includes(text));

  async function seedAll() {
    await message("old-in", { days: 31 });
    await message("old-sent", { days: 40, direction: "outbound", status: "sent" });
    await message("old-queued", { days: 40, direction: "outbound", status: "queued" });
    await message("old-draft", { days: 60, direction: "outbound", status: "draft" });
    await message("young", { days: 29 });
  }

  it("blanks the old set, keeps the kept set, leaves open drafts and young mail alone", async () => {
    const h = boot({ retention: { dryRun: false } });
    await seedAll();
    await runRetention(h.ctx, CO, NOW);
    for (const id of ["old-in", "old-sent", "old-queued"]) {
      expect(await row(id), id).toMatchObject({ body: "", snippet: null, triage: null, category: null, urgency: null, needs_reply: null, phishing: null, attachments: [] });
    }
    expect((await row("old-sent")).draft).toBeNull();
    expect((await row("old-queued")).draft).toBeNull();
    // kept
    expect(await row("old-sent")).toMatchObject({ subject: "Subject", gmail_message_id: "old-sent", gmail_thread_id: "t-old-sent", labels: ["INBOX"], direction: "outbound", status: "sent", send_key: "key-old-sent", client_ref: "cl-1" });
    // open draft and young mail untouched
    expect(await row("old-draft")).toMatchObject({ body: "secret body", snippet: "secret snippet", draft: { text: "d" }, attachments: [{ filename: "a.pdf" }] });
    expect(await row("young")).toMatchObject({ body: "secret body", snippet: "secret snippet", category: "x" });
  });

  it("deletes old message decisions, keeps newer ones and other subjects", async () => {
    const h = boot({ retention: { dryRun: false } });
    await seedAll();
    await sql(`INSERT INTO ${NAMESPACE}.decisions (id, company_id, purpose, subject_kind, subject_id, question_key, answer_type, confidence, model, created_at) VALUES ('d-other', $1, 'p', 'sender', 's', 'q', 'text', 0.9, 'm', $2::timestamptz)`, [CO, ago(90)]);
    await runRetention(h.ctx, CO, NOW);
    const left = (await sql<{ id: string }>(`SELECT id FROM ${NAMESPACE}.decisions ORDER BY id`)).map((r) => r.id);
    expect(left).toEqual(["d-other", "d-young"]);
  });

  it("changes nothing on a second run, even on a later day", async () => {
    const h = boot({ retention: { dryRun: false } });
    await seedAll();
    await runRetention(h.ctx, CO, NOW);
    const first = JSON.stringify(await sql(`SELECT * FROM ${NAMESPACE}.messages ORDER BY id`));
    await runRetention(h.ctx, CO, NOW + 1000);
    expect(logged(h, "applied")).toHaveLength(1);
    await runRetention(h.ctx, CO, NOW + DAY);
    expect(JSON.stringify(await sql(`SELECT * FROM ${NAMESPACE}.messages ORDER BY id`))).toBe(first);
    const second = logged(h, "applied").at(-1)!;
    expect(second.meta).toMatchObject({ messages: 0, decisions: 0, issues: 0 });
  });

  it("writes nothing when the setting is missing (dry run) and logs the counts", async () => {
    const h = boot({});
    await seedAll();
    await runRetention(h.ctx, CO, NOW);
    expect((await row("old-in")).body).toBe("secret body");
    expect((await sql(`SELECT 1 FROM ${NAMESPACE}.decisions`)).length).toBe(5);
    expect(logged(h, "dry run")[0]!.meta).toMatchObject({ messages: 3, decisions: 4 });
  });

  it("writes nothing when dryRun is true, and nothing when the settings read throws", async () => {
    const h = boot({ retention: { dryRun: true } });
    await seedAll();
    await runRetention(h.ctx, CO, NOW);
    expect((await row("old-in")).body).toBe("secret body");
    expect(logged(h, "dry run")).toHaveLength(1);

    const broken = boot({ retention: { dryRun: false } });
    (broken.ctx as unknown as { config: unknown }).config = { get: async () => { throw new Error("boom"); } };
    (broken.ctx as unknown as { state: unknown }).state = { get: async () => { throw new Error("boom"); }, set: async () => { throw new Error("boom"); } };
    await runRetention(broken.ctx, CO, NOW);
    expect((await row("old-in")).body).toBe("secret body");
    expect(logged(broken, "unreadable")).toHaveLength(1);
  });

  it("rewrites an issue description once, only for threads whose newest mail is old", async () => {
    const h = boot({ retention: { dryRun: false } });
    const store = new SqlStore(pg.db);
    const description = replyIssueDescription({ id: "m1", account_id: "acc-1", subject: "Hi", snippet: "secret snippet", from_addr: { email: "a@b.c" }, created_at: ago(40), received_at: ago(40), triage: null, attachments: [] } as never, "me@x.co");
    // The shape written before this change had the quote block between the facts and step 1.
    const legacy = description.replace("\n\n1. Read it", "\n\n> secret snippet\n\n1. Read it");
    expect(legacy).toContain("> secret snippet");
    const oldIssue = await h.ctx.issues.create({ companyId: CO, title: "Reply needed: Hi", description: legacy } as never);
    const youngIssue = await h.ctx.issues.create({ companyId: CO, title: "Reply needed: Young", description: legacy } as never);
    await message("old-in", { days: 40, thread: "t1" });
    await message("young", { days: 5, thread: "t2" });
    await sql(`INSERT INTO ${NAMESPACE}.thread_issues (account_id, gmail_thread_id, company_id, issue_id) VALUES ('acc-1','t1',$1,$2), ('acc-1','t2',$1,$3)`, [CO, oldIssue.id, youngIssue.id]);
    void store;
    await runRetention(h.ctx, CO, NOW);
    const after = (await h.ctx.issues.get(oldIssue.id, CO))!.description!;
    expect(after).toContain(MAIL_TEXT_REMOVED);
    expect(after).not.toContain("secret snippet");
    expect(after).toContain("- Subject: Hi");
    expect((await h.ctx.issues.get(youngIssue.id, CO))!.description).toContain("secret snippet");
    // Once: the next day's pass leaves it as it is.
    expect(ageIssueDescription(after)).toBeNull();
    const updates = h.logs.length;
    await runRetention(h.ctx, CO, NOW + DAY);
    expect((await h.ctx.issues.get(oldIssue.id, CO))!.description).toBe(after);
    expect(h.logs.length).toBeGreaterThan(updates);
    expect(logged(h, "applied").at(-1)!.meta).toMatchObject({ issues: 0 });
  });

  it("deletes everything of an account on disconnect, as before", async () => {
    await seedAll();
    const store = new SqlStore(pg.db);
    const out = await store.deleteAccount(CO, "acc-1");
    expect(out.messages).toBe(5);
    expect(await sql(`SELECT 1 FROM ${NAMESPACE}.messages`)).toHaveLength(0);
    expect(await sql(`SELECT 1 FROM ${NAMESPACE}.decisions`)).toHaveLength(0);
  });
});

describe("new issue text carries no snippet", () => {
  const row = { id: "m1", account_id: "acc-1", subject: "Hi", snippet: "SECRET-SNIPPET", from_addr: { email: "a@b.c", name: "A" }, created_at: ago(0), received_at: ago(0), triage: null, attachments: [] } as never;
  it("follow-up comment and first description keep From, Subject and the get-message step", () => {
    for (const text of [followUpComment(row, false), replyIssueDescription(row, "me@x.co")]) {
      expect(text).not.toContain("SECRET-SNIPPET");
      expect(text).toContain("- From: A <a@b.c>");
      expect(text).toContain("- Subject: Hi");
      expect(text).toContain("partnersinbiz.mailbox:get-message");
    }
  });
});

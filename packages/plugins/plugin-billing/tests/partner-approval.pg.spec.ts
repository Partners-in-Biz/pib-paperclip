/**
 * A quote a partner organization accepts inside its own Paperclip (M6), on a real Postgres under the host's SQL rules.
 * Billing announces a sent quote of a CRM company; the partner's decision comes back as an event and goes through the quote's
 * own accept path, once, however many times it is delivered.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NAMESPACE } from "../src/namespace.js";
import plugin from "../src/worker.js";
import { COMPANY, embeddedAvailable, seedClient, SETTINGS, startHarness, type Harness } from "./helpers/harness.js";

const available = await embeddedAvailable();
const DECIDED = "plugin.partnersinbiz.partners.partner-approval.decided";

describe.skipIf(!available)("partner quote approval (postgres)", () => {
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
    h.config.set(COMPANY, { ...SETTINGS });
    await seedClient(h, { id: "co-acme", name: "Acme Holdings", kind: "company" });
    await seedClient(h, { id: "ct-lumen", name: "Lumen Digital", email: "ap@lumen.test" });
  });

  const q = async (sql: string, params: unknown[] = []) => (await h.client.query(sql, params)).rows as Array<Record<string, unknown>>;
  const requests = () => h.emitted.filter((e) => e.name === "partner-approval.requested");
  const applied = () => h.emitted.filter((e) => e.name === "partner-approval.applied");

  async function sentQuote(kind: "company" | "contact", ref: string) {
    const made = await h.call<{ id: string }>("billing.create-quote", { currency: "ZAR", customerKind: kind, customerRef: ref });
    await h.call("billing.add-quote-line", { quoteId: made.id, description: "Audit", quantity: 1, unitAmountMinor: 100_000 });
    h.emitted.length = 0;
    await h.call("billing.set-quote-status", { quoteId: made.id, status: "sent" });
    return made.id;
  }
  const decide = (quoteId: string, over: Record<string, unknown> = {}) =>
    h.deliver(DECIDED, COMPANY, {
      key: `quote:${quoteId}`, kind: "quote", originRef: quoteId, decision: "approved", note: null, decidedByUserId: "u-books",
      decidedAt: "2026-12-04T08:00:00.000Z", version: null, partnerCompanyId: "co-partner", partnerCompanyName: "Partners in Books", ...over,
    });

  it("offers a sent quote of a CRM company to Partners, once per send", async () => {
    const id = await sentQuote("company", "co-acme");
    expect(requests()).toHaveLength(1);
    expect(requests()[0]!.payload).toMatchObject({ key: `quote:${id}:${requests()[0]!.payload && (requests()[0]!.payload as { version: string }).version}`, kind: "quote", originRef: id, crmCompanyId: "co-acme", title: expect.stringContaining("Quote") });
  });

  it("a revised quote re-sent after a change request gets a NEW card key; a decision on the old version is stale", async () => {
    const id = await sentQuote("company", "co-acme");
    const first = requests()[0]!.payload as { key: string; version: string };
    await decide(id, { key: first.key, version: first.version, decision: "changes_requested", note: "Lower it" });
    await h.call("billing.set-quote-status", { quoteId: id, status: "expired" });
    h.emitted.length = 0;
    await h.call("billing.set-quote-status", { quoteId: id, status: "sent" });
    const second = requests()[0]!.payload as { key: string; version: string };
    expect(second.key).not.toBe(first.key);
    expect(second.version).not.toBe(first.version);
    await decide(id, { key: first.key, version: first.version });
    expect(applied().at(-1)!.payload).toMatchObject({ key: first.key, outcome: "stale" });
    expect((await q(`SELECT status FROM ${NAMESPACE}.quotes WHERE id = $1`, [id]))[0]).toMatchObject({ status: "sent" });
    await decide(id, { key: second.key, version: second.version });
    expect((await q(`SELECT status FROM ${NAMESPACE}.quotes WHERE id = $1`, [id]))[0]).toMatchObject({ status: "accepted" });
  });

  it("does not offer a quote to a person (a contact): only companies can be bound to a partner org", async () => {
    await sentQuote("contact", "ct-lumen");
    expect(requests()).toEqual([]);
  });

  it("accepts the quote when the partner approves, tells the CRM, and treats a re-delivered decision as already applied", async () => {
    const id = await sentQuote("company", "co-acme");
    h.emitted.length = 0;
    await decide(id);
    expect((await q(`SELECT status, accepted_at FROM ${NAMESPACE}.quotes WHERE id = $1`, [id]))[0]).toMatchObject({ status: "accepted" });
    expect(h.emitted.filter((e) => e.name === "quote.accepted")).toHaveLength(1);
    expect(applied().map((e) => e.payload)).toEqual([{ key: `quote:${id}`, outcome: "applied" }]);

    await decide(id); // Partners re-sends until it sees the acknowledgement
    expect(h.emitted.filter((e) => e.name === "quote.accepted")).toHaveLength(1);
    expect(applied().map((e) => e.payload)).toEqual([{ key: `quote:${id}`, outcome: "applied" }, { key: `quote:${id}`, outcome: "already_applied" }]);
  });

  it("records a change request once as a follow-up note and leaves the quote sent", async () => {
    const id = await sentQuote("company", "co-acme");
    await decide(id, { decision: "changes_requested", note: "Lower the deposit" });
    await decide(id, { decision: "changes_requested", note: "Lower the deposit" });
    expect((await q(`SELECT status FROM ${NAMESPACE}.quotes WHERE id = $1`, [id]))[0]).toMatchObject({ status: "sent" });
    const notes = await q(`SELECT note FROM ${NAMESPACE}.follow_ups WHERE subject_kind = 'quote' AND subject_id = $1`, [id]);
    expect(notes).toHaveLength(1);
    expect(String(notes[0]!.note)).toContain("Lower the deposit");
  });

  it("never revives a declined quote and ignores a decision for another company's quote", async () => {
    const id = await sentQuote("company", "co-acme");
    await h.call("billing.set-quote-status", { quoteId: id, status: "declined" });
    await decide(id);
    expect((await q(`SELECT status FROM ${NAMESPACE}.quotes WHERE id = $1`, [id]))[0]).toMatchObject({ status: "declined" });
    expect(applied().at(-1)!.payload).toMatchObject({ outcome: "not_open" });

    await h.deliver(DECIDED, "some-other-company", { key: `quote:${id}`, kind: "quote", originRef: id, decision: "approved", decidedAt: "2026-12-04T08:00:00.000Z" });
    expect(applied().at(-1)!.payload).toMatchObject({ outcome: "gone" });
  });

  it("ignores decisions of other kinds", async () => {
    const before = h.emitted.length;
    await h.deliver(DECIDED, COMPANY, { key: "social_post:p-1", kind: "social_post", originRef: "p-1", decision: "approved", decidedAt: "2026-12-04T08:00:00.000Z" });
    expect(h.emitted.length).toBe(before);
  });
});

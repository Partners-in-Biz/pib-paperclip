/**
 * PAR-17088: a wake a person's action (or an agent run's tool call) causes names that cause, so the host does not run it
 * as the standing agent service. A wake a job, a bank feed or an external party causes names nobody.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import plugin from "../src/worker.js";
import { recordPop } from "../src/pop.js";
import { deleteDraftInvoice } from "../src/draft-delete.js";
import { settle } from "../src/settle.js";
import { NAMESPACE } from "../src/namespace.js";
import { COMPANY, agentContext, embeddedAvailable, seedClient, SETTINGS, startHarness, userContext, type Harness } from "./helpers/harness.js";

const available = await embeddedAvailable();
const ROLES = "plugin.partnersinbiz.cockpit.roles.updated";
const DEAL_WON = "plugin.partnersinbiz.crm.deal.won";
const FILING_ORIGIN = "billing:drive-file:invoice:";
const DRAFTS_KEY = `billing:drafts-to-send:${COMPANY}`;

/** The cause fields a wake named; empty when the host runs it as the standing agent service. */
function causeOf(options: unknown): Record<string, unknown> {
  const o = (options ?? {}) as Record<string, unknown>;
  return Object.fromEntries(["actorUserId", "actorAgentId", "actorRunId"].filter((k) => o[k] != null).map((k) => [k, o[k]]));
}

describe.skipIf(!available)("wake cause on person-caused and job-caused wakes (postgres, PAR-17088)", () => {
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
    await seedClient(h, { id: "ct-lumen", name: "Lumen Digital", email: "ap@lumen.test" });
    await seedClient(h, { id: "co-acme", name: "Acme Holdings", kind: "company" });
    await h.deliver(ROLES, COMPANY, {
      companyId: COMPANY,
      operatorAgentId: "agent-op",
      reviewerAgentId: null,
      reviewOutward: false,
      ownerUserId: "owner-1",
      team: { "account-manager": { agentId: "agent-am", status: "idle" } },
      updatedAt: new Date().toISOString(),
    });
  });

  const wakesOf = (issueId: string) => h.wakeOptions.filter((w) => w.issueId === issueId).map((w) => causeOf(w.options));
  const filingIssueId = (invoiceId: string) => [...h.issues.values()].find((issue) => issue.originId === `${FILING_ORIGIN}${invoiceId}`)?.id;
  const workIssueId = async (key: string) => ((await h.client.query(`SELECT issue_id FROM ${NAMESPACE}.work_issues WHERE key = $1`, [key])).rows[0] as { issue_id: string } | undefined)?.issue_id;
  const age = (table: "invoices", id: string) => h.client.query(`UPDATE ${NAMESPACE}.${table} SET created_at = now() - interval '48 hours' WHERE id = $1`, [id]);

  /** A sent invoice for 1,150.00 (with VAT), ready to be paid. */
  async function sentInvoice() {
    const invoice = await h.call<{ id: string }>("billing.create-invoice", { currency: "ZAR", customerKind: "contact", customerRef: "ct-lumen" });
    await h.call("billing.add-line", { invoiceId: invoice.id, description: "SEO sprint", quantity: 1, unitAmountMinor: 100_000 });
    await h.call("billing.mark-sent", { invoiceId: invoice.id });
    return invoice;
  }

  async function draftInvoice() {
    const invoice = await h.call<{ id: string }>("billing.create-invoice", { currency: "ZAR", customerKind: "contact", customerRef: "ct-lumen" });
    await h.call("billing.add-line", { invoiceId: invoice.id, description: "Work", quantity: 1, unitAmountMinor: 100_000 });
    return invoice;
  }

  const won = (over: Record<string, unknown> = {}) => ({
    key: "crm:deal:deal-9:won",
    dealId: "deal-9",
    title: "Website rebuild",
    valueMinor: 2_500_000,
    currency: "ZAR",
    clientKind: "company",
    clientRef: "co-acme",
    clientName: "Acme Holdings",
    ...over,
  });

  describe("paid invoice filing wake: the payment's cause", () => {
    it("a person recording the payment: the filing wake names that person", async () => {
      const invoice = await sentInvoice();
      await h.call("billing.record-payment", { invoiceId: invoice.id, amountMinor: 115_000, paymentKey: "p-user" }, userContext());
      expect(wakesOf(filingIssueId(invoice.id)!)).toEqual([{ actorUserId: "user-1" }]);
    });

    it("a person confirming a proof of payment: the filing wake names that person", async () => {
      const invoice = await sentInvoice();
      const pop = await recordPop(h.ctx, {
        companyId: COMPANY,
        invoiceId: invoice.id,
        source: "upload",
        basis: "upload",
        amountMinor: 115_000,
        fileKey: `${COMPANY}/pop/p1.pdf`,
        fileName: "proof.pdf",
        fileMime: "application/pdf",
        subject: "Proof of payment",
        createdBy: "user:user-1",
      }, SETTINGS as never);
      await h.call("billing.confirm-pop", { popId: pop.popId }, userContext());
      expect(wakesOf(filingIssueId(invoice.id)!)).toEqual([{ actorUserId: "user-1" }]);
    });

    it("a payment with no person or run behind it (a bank line): the filing wake names nobody", async () => {
      const invoice = await sentInvoice();
      await settle(h.ctx, { companyId: COMPANY, invoiceId: invoice.id, amountMinor: 115_000, sourceKey: "bank:tx-feed-1", source: "bank", bankTxId: "tx-feed-1", paidAt: null, createdBy: null }, SETTINGS as never);
      expect(wakesOf(filingIssueId(invoice.id)!)).toEqual([{}]);
    });
  });

  describe("standing issues: the cause of their wakes", () => {
    it("a draft a person deletes: the drafts wake names that person; the job that opened the digest named nobody", async () => {
      const first = await draftInvoice();
      await age("invoices", first.id);
      await h.runJob("drafts-to-send");
      const issueId = (await workIssueId(DRAFTS_KEY))!;
      expect(wakesOf(issueId)).toEqual([{}]);

      const second = await draftInvoice();
      await age("invoices", second.id);
      await deleteDraftInvoice(h.ctx, userContext() as never, { invoiceId: first.id });
      expect(wakesOf(issueId)).toEqual([{}, { actorUserId: "user-1" }]);
    });

    it("an agent run deleting a draft through its tool: the drafts wake names the agent and its run", async () => {
      const first = await draftInvoice();
      await age("invoices", first.id);
      await h.runJob("drafts-to-send");
      const issueId = (await workIssueId(DRAFTS_KEY))!;
      const second = await draftInvoice();
      await age("invoices", second.id);
      await deleteDraftInvoice(h.ctx, agentContext() as never, { invoiceId: first.id });
      expect(wakesOf(issueId)).toEqual([{}, { actorAgentId: "agent-1", actorRunId: "run-1" }]);
    });

    it("a deal won by a person in the CRM: the won-deal wake names that person", async () => {
      await h.deliver(DEAL_WON, COMPANY, won(), { actorType: "user", actorId: "user-9" });
      expect(wakesOf((await workIssueId("billing:deal-won:deal-9"))!)).toEqual([{ actorUserId: "user-9" }]);
    });

    it("a deal won with no person on the event: the won-deal wake names nobody", async () => {
      await h.deliver(DEAL_WON, COMPANY, won({ key: "crm:deal:deal-8:won", dealId: "deal-8" }));
      expect(wakesOf((await workIssueId("billing:deal-won:deal-8"))!)).toEqual([{}]);
    });
  });
});

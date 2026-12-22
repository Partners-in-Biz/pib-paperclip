/**
 * W1-22 (PAR-20840, plan PAR-20807 rev 3, 5.2 step 5; S4, B6): promotion of an approved tranche, on a real Postgres.
 * The CRM is played by the test: an import writes the projection the way the CRM's import and contact events do
 * (dedupe by address, the tag added). Proof: a run killed half way, then rerun, ends with every candidate `promoted`
 * and one contact per address (S4); a candidate who became a client is dropped (B6); a changed tranche binds nothing.
 * G2 (W2-14, PAR-21568): only rows with a verified email are bound; an accepted row awaiting its check stays accepted.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext, PluginEvent, ToolRunContext } from "@paperclipai/plugin-sdk";
import { outboundTag, PIB_PLUGINS, PROSPECTING_ROUTE_EVENTS } from "@partnersinbiz/pib-plugin-kit";
import { promoteTranche, promotionKey, registerPromoteRoute, type PendingLead } from "../src/promote.js";
import { runProspectingTool } from "../src/tools.js";
import { trancheHash, trancheSnapshot } from "../src/tranche.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const NS = "plugin_prospecting_8ed884ee55";
const CO = "co-1";
const APPROVAL = "11111111-2222-3333-4444-555555555555";
let pg: PgHarness;
let icpId = "";
const run = (): ToolRunContext => ({ companyId: CO, agentId: "agent-1", runId: "run-1", projectId: "" }) as ToolRunContext;

beforeAll(async () => { if (available) pg = await startPg(); }, 120_000);
afterAll(async () => { if (available) await pg?.stop(); });
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  icpId = ((await runProspectingTool(pg.ctx, "create-icp", { name: "Dentists", markets: ["GB"] }, run())).data as { icp: { id: string } }).icp.id;
});

/** Accepted with a verified email unless `over` says otherwise. */
async function seed(email: string, over: { status?: string; domain?: string; emailStatus?: string; outcome?: string | null } = {}): Promise<string> {
  const id = randomUUID();
  await pg.client.query(
    `INSERT INTO ${NS}.candidates (id, company_id, icp_id, person_name, email, org_domain, country, entity_type, basis_proposed, fit, status, email_status, email_outcome)
     VALUES ($1, $2, $3, 'Person', $4, $5, 'GB', 'company', 'legitimate_interest', 70, $6, $7, $8)`,
    [id, CO, icpId, email, over.domain ?? "smile.test", over.status ?? "accepted", over.emailStatus ?? "verified", over.outcome === undefined ? "verified" : over.outcome],
  );
  return id;
}

/** The tranche's hash as Campaigns stored it at approval: the one the snapshot answered. */
const approvedHash = async (): Promise<string> => (await trancheSnapshot(pg.ctx, CO, icpId))!.tranche.hash;

/** The CRM's import as the projection sees it: an address we have gets the tag; a new one becomes a lead. */
async function crmImport(rows: PendingLead[], tag: string): Promise<void> {
  for (const r of rows) {
    const found = (await pg.client.query(`SELECT id FROM ${NS}.crm_contacts WHERE company_id = $1 AND $2 = ANY(emails)`, [CO, r.email])).rows[0] as { id: string } | undefined;
    if (found) await pg.client.query(`UPDATE ${NS}.crm_contacts SET tags = array_append(tags, $2) WHERE id = $1 AND NOT ($2 = ANY(tags))`, [found.id, tag]);
    else await pg.client.query(`INSERT INTO ${NS}.crm_contacts (id, company_id, name, emails, lifecycle, tags, updated_at) VALUES ($1, $2, 'P', ARRAY[$3], 'lead', ARRAY[$4], now())`, [randomUUID(), CO, r.email, tag]);
  }
}

const statuses = async () => (await pg.client.query(`SELECT email, status, excluded_reason, promotion_approval, promotion_key, crm_contact_id, id FROM ${NS}.candidates WHERE icp_id = $1 ORDER BY email`, [icpId])).rows as Array<{ email: string; status: string; excluded_reason: string | null; promotion_approval: string | null; promotion_key: string | null; crm_contact_id: string | null; id: string }>;

describe.skipIf(!available)("promoteTranche", () => {
  it("binds the approved tranche once, with a key per approval and candidate; a changed tranche binds nothing", async () => {
    for (const e of ["a@a.test", "b@b.test", "c@c.test"]) await seed(e);
    await seed("e@e.test", { status: "scored" });
    const hash = await approvedHash();
    await expect(promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: "0".repeat(64) })).rejects.toThrow("tranche_changed");
    expect((await statuses()).filter((r) => r.status === "promoting")).toHaveLength(0);
    const p = await promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: hash });
    expect(p).toMatchObject({ icpId, tag: outboundTag(icpId), total: 3, promoted: 0, droppedClients: 0, pendingTotal: 3 });
    expect(p.pending.map((r) => r.email).sort()).toEqual(["a@a.test", "b@b.test", "c@c.test"]);
    const rows = await statuses();
    for (const r of rows.filter((x) => x.email !== "e@e.test")) expect(r).toMatchObject({ status: "promoting", promotion_approval: APPROVAL, promotion_key: promotionKey(APPROVAL, r.id) });
    expect(rows.find((r) => r.email === "e@e.test")).toMatchObject({ status: "scored", promotion_approval: null });
    expect(await promoteTranche(pg.ctx, "co-2", { icpId, approvalId: APPROVAL, trancheHash: hash }).catch((e: Error) => e.message)).toBe("icp_not_found");
  });

  it("S4 kill-mid-batch: the rerun finishes the batch; no duplicate contact; every candidate promoted", async () => {
    for (const e of ["a@a.test", "b@b.test", "c@c.test", "d@d.test"]) await seed(e);
    const hash = await approvedHash();
    const first = await promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: hash });
    // The page sent the import, and the run was killed after the CRM took two rows.
    await crmImport(first.pending.slice(0, 2), first.tag);
    const second = await promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: hash });
    expect(second).toMatchObject({ total: 4, promoted: 2, pendingTotal: 2 });
    expect(second.pending.map((r) => r.key)).toEqual(first.pending.slice(2).map((r) => r.key));
    // A page that re-sends the whole first batch: the CRM dedupes by address.
    await crmImport(first.pending, first.tag);
    // A lead accepted after the approval is not part of it.
    await seed("late@x.test");
    const third = await promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: hash });
    expect(third).toMatchObject({ total: 4, promoted: 4, pendingTotal: 0, pending: [] });
    const contacts = (await pg.client.query(`SELECT emails[1] AS email, count(*)::int AS n FROM ${NS}.crm_contacts GROUP BY 1 ORDER BY 1`)).rows;
    expect(contacts).toEqual(["a@a.test", "b@b.test", "c@c.test", "d@d.test"].map((email) => ({ email, n: 1 })));
    const rows = await statuses();
    expect(rows.filter((r) => r.email !== "late@x.test").every((r) => r.status === "promoted" && r.crm_contact_id)).toBe(true);
    expect(rows.find((r) => r.email === "late@x.test")).toMatchObject({ status: "accepted", promotion_approval: null });
  });

  it("B6: a candidate who became a client, or works at a client company, is dropped before it is sent", async () => {
    for (const e of ["a@a.test", "b@b.test"]) await seed(e);
    await seed("c@dental.test", { domain: "dental.test" });
    const hash = await approvedHash();
    await promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: hash });
    // Since the approval: b is a customer, and c's company is one.
    await pg.client.query(`INSERT INTO ${NS}.crm_contacts (id, company_id, name, emails, lifecycle, tags, updated_at) VALUES ('cust', $1, 'B', ARRAY['b@b.test'], 'customer', '{}', now())`, [CO]);
    await pg.client.query(`INSERT INTO ${NS}.crm_companies (id, company_id, name, domain, lifecycle, updated_at) VALUES ('dent', $1, 'Dental', 'dental.test', 'customer', now())`, [CO]);
    const p = await promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: hash });
    expect(p).toMatchObject({ total: 3, droppedClients: 2, pendingTotal: 1 });
    expect(p.pending.map((r) => r.email)).toEqual(["a@a.test"]);
    expect((await statuses()).filter((r) => r.status === "excluded").map((r) => [r.email, r.excluded_reason])).toEqual([["b@b.test", "client"], ["c@dental.test", "client"]]);
  });

  it("S6: a failed client read refuses and changes nothing", async () => {
    await seed("a@a.test");
    const hash = await approvedHash();
    await promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: hash });
    const failing = { ...pg.ctx, db: { ...pg.ctx.db, query: async (sql: string, params?: unknown[]) => { if (sql.includes("crm_contacts")) throw new Error("db down"); return pg.ctx.db.query(sql, params); } } } as unknown as PluginContext;
    await expect(promoteTranche(failing, CO, { icpId, approvalId: APPROVAL, trancheHash: hash })).rejects.toThrow("client_check_unavailable");
    expect((await statuses())[0]).toMatchObject({ status: "promoting" });
  });
});

describe.skipIf(!available)("G2: only a verified email is promoted (W2-14)", () => {
  it("an accepted row awaiting its check is skipped and stays accepted; a not_sendable row is not promoted", async () => {
    const good = await seed("good@a.test");
    await seed("never@b.test", { emailStatus: "unknown", outcome: null });
    await seed("pending@c.test", { emailStatus: "unknown", outcome: "pending" });
    await seed("catchall@d.test", { emailStatus: "catch_all", outcome: "pending" });
    // The finder excludes a not_sendable row in the same statement; one still accepted must not pass either.
    await seed("refused@e.test", { emailStatus: "unknown", outcome: "not_sendable" });
    // Half a verdict is not one, whichever column says verified.
    await seed("half1@f.test", { emailStatus: "verified", outcome: null });
    await seed("half2@g.test", { emailStatus: "unknown", outcome: "verified" });
    const hash = await approvedHash();
    expect(hash).toBe(trancheHash([{ id: good, email: "good@a.test" }]));
    const p = await promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: hash });
    expect(p).toMatchObject({ total: 1, pendingTotal: 1, pending: [{ candidateId: good, email: "good@a.test" }] });
    for (const r of (await statuses()).filter((x) => x.id !== good)) expect(r, r.email).toMatchObject({ status: "accepted", excluded_reason: null, promotion_approval: null, promotion_key: null });
  });

  it("a hash that covers unverified rows is tranche_changed, and so is a tranche with no verified row", async () => {
    const a = await seed("a@a.test");
    const b = await seed("b@b.test", { emailStatus: "unknown", outcome: "pending" });
    const both = trancheHash([{ id: a, email: "a@a.test" }, { id: b, email: "b@b.test" }]);
    await expect(promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: both })).rejects.toThrow("tranche_changed");
    await pg.client.query(`UPDATE ${NS}.candidates SET status = 'rejected' WHERE id = $1`, [a]);
    await expect(promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: trancheHash([]) })).rejects.toThrow("tranche_changed");
    expect((await statuses()).filter((r) => r.status === "promoting")).toHaveLength(0);
  });

  it("the bind checks again: a row that lost its verified email after the read is not bound", async () => {
    await seed("a@a.test");
    const b = await seed("b@b.test");
    const hash = await approvedHash();
    // Between the SELECT and the UPDATE.
    const racing = { ...pg.ctx, db: { ...pg.ctx.db, execute: async (sql: string, params?: unknown[]) => {
      if (sql.includes("unnest")) await pg.client.query(`UPDATE ${NS}.candidates SET email_status = 'unknown', email_outcome = 'pending' WHERE id = $1`, [b]);
      return pg.ctx.db.execute(sql, params);
    } } } as unknown as PluginContext;
    const p = await promoteTranche(racing, CO, { icpId, approvalId: APPROVAL, trancheHash: hash });
    expect(p.pending.map((r) => r.email)).toEqual(["a@a.test"]);
    expect((await statuses()).find((r) => r.id === b)).toMatchObject({ status: "accepted", promotion_approval: null });
  });

  it("a verified-set read that throws binds nothing", async () => {
    await seed("a@a.test");
    const hash = await approvedHash();
    const failing = { ...pg.ctx, db: { ...pg.ctx.db, query: async (sql: string, params?: unknown[]) => { if (sql.includes("email_outcome")) throw new Error("db down"); return pg.ctx.db.query(sql, params); } } } as unknown as PluginContext;
    await expect(promoteTranche(failing, CO, { icpId, approvalId: APPROVAL, trancheHash: hash })).rejects.toThrow("db down");
    expect((await statuses())[0]).toMatchObject({ status: "accepted", promotion_approval: null });
  });
});

describe.skipIf(!available)("the promote route", () => {
  type Handler = (event: PluginEvent) => Promise<void>;
  it("answers Campaigns for its company only; bad input and failures are answers, another plugin is never heard", async () => {
    await seed("a@a.test");
    const hash = await approvedHash();
    const handlers = new Map<string, Handler[]>();
    const emitted: Array<{ name: string; companyId: string; payload: Record<string, unknown> }> = [];
    registerPromoteRoute({
      db: pg.ctx.db, logger: pg.ctx.logger,
      events: {
        on: (type: string, h: Handler) => void handlers.set(type, [...(handlers.get(type) ?? []), h]),
        emit: async (name: string, companyId: string, payload: unknown) => void emitted.push({ name, companyId, payload: payload as Record<string, unknown> }),
      },
    } as never);
    const send = async (from: string, companyId: string, payload: Record<string, unknown>) => {
      const type = `plugin.${from}.${PROSPECTING_ROUTE_EVENTS.promoteRequested}`;
      for (const h of handlers.get(type) ?? []) await h({ eventType: type, companyId, payload } as PluginEvent);
    };
    expect([...handlers.keys()]).toEqual([`plugin.${PIB_PLUGINS.campaigns}.${PROSPECTING_ROUTE_EVENTS.promoteRequested}`]);
    await send("partnersinbiz.crm", CO, { requestId: "r0", icpId, approvalId: APPROVAL, trancheHash: hash });
    expect(emitted).toEqual([]);
    await send(PIB_PLUGINS.campaigns, CO, { requestId: "r1", icpId, approvalId: "bad id!", trancheHash: hash });
    expect(emitted[0]).toEqual({ name: PROSPECTING_ROUTE_EVENTS.promoteFailed, companyId: CO, payload: { requestId: "r1", reason: "invalid_input" } });
    await send(PIB_PLUGINS.campaigns, CO, { requestId: "r2", icpId, approvalId: APPROVAL, trancheHash: "f".repeat(64) });
    expect(emitted[1]).toMatchObject({ name: PROSPECTING_ROUTE_EVENTS.promoteFailed, payload: { requestId: "r2", reason: "tranche_changed" } });
    await send(PIB_PLUGINS.campaigns, CO, { requestId: "r3", icpId, approvalId: APPROVAL, trancheHash: hash });
    expect(emitted[2]).toMatchObject({ name: PROSPECTING_ROUTE_EVENTS.promoteRead, companyId: CO, payload: { requestId: "r3", promotion: { total: 1, pendingTotal: 1, tag: outboundTag(icpId) } } });
  });
});

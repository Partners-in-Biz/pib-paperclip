/**
 * W1-24 (PAR-20841, plan PAR-20807 rev 3, section 15; proof S10, B1, N2): wave 1 end to end on a real Postgres, nothing sent.
 * 200 sourced rows -> the filter keeps 150 -> a person rejects 1 -> the rest is accepted as a tranche -> the approved tranche
 * is promoted and the CRM (played by the test, as in promote.pg.spec) creates one contact each -> enrolment of any of them is
 * refused with `no_cold_lane`. The plugin never wrote the CRM, bought or sent anything.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ToolRunContext } from "@paperclipai/plugin-sdk";
import { outboundTag } from "@partnersinbiz/pib-plugin-kit";
import { acceptTranche, rejectLeads } from "../src/leads.js";
import { NAMESPACE as NS } from "../src/namespace.js";
import { promoteTranche, type PendingLead } from "../src/promote.js";
import { runProspectingTool } from "../src/tools.js";
import { trancheHash } from "../src/tranche.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const CO = "co-1";
const APPROVAL = "11111111-2222-3333-4444-555555555555";
let pg: PgHarness;
const run = (): ToolRunContext => ({ companyId: CO, agentId: "agent-1", runId: "run-1", projectId: "" }) as ToolRunContext;

type ColdLane = { coldEnrolmentRefusal: (c: { id: string; icpId: string | null }, tags: string[], gate: string | null) => string | null };
/** Campaigns' own rule (read-only, loaded at runtime so tsc keeps its rootDir). */
async function coldLane(): Promise<ColdLane> {
  return (await import(/* @vite-ignore */ new URL("../../plugin-campaigns/src/cold-lane.ts", import.meta.url).href)) as ColdLane;
}

beforeAll(async () => { if (available) pg = await startPg(); }, 120_000);
afterAll(async () => { if (available) await pg.stop(); });
beforeEach(async () => { if (available) await pg.reset(); });

describe.skipIf(!available)("wave 1 proof (S10, B1, N2)", () => {
  it("200 seeded, 150 survive, reject 1, tranche approved, CRM contacts created, enrolment refused (no_cold_lane)", async () => {
    const icpId = ((await runProspectingTool(pg.ctx, "create-icp", { name: "Dentists", markets: ["GB"], keywords: ["dental"] }, run())).data as { icp: { id: string } }).icp.id;
    // 1. Source 200 rows on the mock adapter, then make 50 of them unlawful: 30 tombstoned and 20 customers.
    const sourced = (await runProspectingTool(pg.ctx, "run-source", { icpId, adapter: "mock", limit: 200 }, run())).data as { run: { found: number } };
    expect(sourced.run.found).toBe(200);
    const all = (await pg.client.query(`SELECT id, email FROM ${NS}.candidates WHERE icp_id = $1 ORDER BY email`, [icpId])).rows as Array<{ id: string; email: string }>;
    expect(all).toHaveLength(200);
    // The mock run already filtered; put every row back to unfiltered, then add the 50 reasons and filter again.
    // (Mock rows alternate sole traders; the proof is about the lawful 150, so they are all companies here.)
    await pg.client.query(`UPDATE ${NS}.candidates SET status = 'excluded', excluded_reason = 'unfiltered', entity_type = 'company' WHERE icp_id = $1`, [icpId]);
    const { tombstoneHash } = await import("../src/erase.js");
    for (const r of all.slice(0, 30)) await pg.client.query(`INSERT INTO ${NS}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'email', $2, 'erased')`, [CO, tombstoneHash(r.email)]);
    for (const r of all.slice(30, 50)) await pg.client.query(`INSERT INTO ${NS}.crm_contacts (id, company_id, name, emails, lifecycle, tags, updated_at) VALUES ($1, $2, 'C', ARRAY[$3], 'customer', '{}', now())`, [randomUUID(), CO, r.email]);
    const filtered = (await runProspectingTool(pg.ctx, "filter-candidates", { icpId }, run())).data as { filter: { kept: number } };
    expect(filtered.filter.kept).toBe(150);
    expect(Number(((await pg.client.query(`SELECT count(*) AS n FROM ${NS}.candidates WHERE icp_id = $1 AND status = 'new'`, [icpId])).rows[0] as { n: string }).n)).toBe(150);

    // 2. Scored (the scorer needs a key; the proof starts from its output), a person rejects 1 and accepts the other 149.
    await pg.client.query(`UPDATE ${NS}.candidates SET status = 'scored', fit = 70 WHERE icp_id = $1 AND status = 'new'`, [icpId]);
    const scored = (await pg.client.query(`SELECT id FROM ${NS}.candidates WHERE icp_id = $1 AND status = 'scored' ORDER BY email`, [icpId])).rows as Array<{ id: string }>;
    expect(await rejectLeads(pg.ctx, CO, { icpId, candidateIds: [scored[0]!.id] })).toEqual({ rejected: 1 });
    const accepted = await acceptTranche(pg.ctx, CO, { icpId, candidateIds: scored.slice(1).map((r) => r.id) });
    expect(accepted.accepted).toBe(149);

    // 3. The tranche is approved (its hash is what Campaigns stored at approval) and promoted.
    const tranche = (await pg.client.query(`SELECT id, email FROM ${NS}.candidates WHERE icp_id = $1 AND status = 'accepted'`, [icpId])).rows as Array<{ id: string; email: string }>;
    const first = await promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: trancheHash(tranche) });
    expect(first).toMatchObject({ total: 149, promoted: 0, pendingTotal: 149, tag: outboundTag(icpId) });

    // 4. The CRM import (played by the test) creates one contact per address, tagged.
    const importAll = async (rows: PendingLead[]) => {
      for (const r of rows) await pg.client.query(`INSERT INTO ${NS}.crm_contacts (id, company_id, name, emails, lifecycle, tags, updated_at) VALUES ($1, $2, 'P', ARRAY[$3], 'lead', ARRAY[$4], now())`, [randomUUID(), CO, r.email, first.tag]);
    };
    await importAll(first.pending);
    const last = await promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: trancheHash(tranche) });
    expect(last).toMatchObject({ total: 149, promoted: 149, pendingTotal: 0 });
    const tagged = await pg.client.query(`SELECT emails[1] AS email FROM ${NS}.crm_contacts WHERE $1 = ANY(tags)`, [first.tag]);
    expect(new Set(tagged.rows.map((r) => (r as { email: string }).email)).size).toBe(149);
    expect(tagged.rows).toHaveLength(149);

    // 5. Every promoted person is tagged outbound:<icp>, and Campaigns refuses to enrol them: no cold lane in wave 1, whatever the gate.
    const { coldEnrolmentRefusal } = await coldLane();
    for (const gate of ["off", "warn", "enforce", null]) expect(coldEnrolmentRefusal({ id: "manual", icpId: null }, [first.tag], gate)).toBe("no_cold_lane");
    expect(coldEnrolmentRefusal({ id: "icp-campaign", icpId }, [], "enforce")).toBe("no_cold_lane");

    // 6. Retention: the promoted people are the CRM's and are not purged, even a year on; the rest of the pool goes after 30 days.
    const { purgeCandidates } = await import("../src/retention.js");
    const year = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    const purged = await purgeCandidates(pg.ctx, { now: year });
    expect(purged.purged).toBe(51);
    expect(Number(((await pg.client.query(`SELECT count(*) AS n FROM ${NS}.candidates WHERE status = 'promoted'`)).rows[0] as { n: string }).n)).toBe(149);
  });
});

/**
 * Stage 5a, PR 2 (PAR-9249; plan PAR-9192 rev. 2, 5.3 and 7): the automatic pause. Per campaign since launch and per
 * sender over 7 days, each at its threshold and never before 50 sends; a late event trips it; the pause is `auto`, once,
 * with a change row and a "Waiting on you" item; an agent cannot resume it.
 */
import { agentMay } from "@partnersinbiz/pib-plugin-kit";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { afterNegativeEvent, breaches, checkAutoPause, DEFAULT_AUTO_PAUSE, mayStillSend } from "../src/auto-pause.js";
import { autoPausedWaiting, cockpitSnapshot } from "../src/cockpit.js";
import { getCampaign, insertCampaign } from "../src/db.js";
import { asCampaignDelivery, handleDelivery } from "../src/delivery.js";
import { createCampaign } from "../src/domain.js";
import { unsubscribeByLink } from "../src/webhook.js";
import { resumeRule } from "../src/mode-gates.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const CO = "co-1";

describe("breaches (pure)", () => {
  const t = DEFAULT_AUTO_PAUSE;
  it("never trips before the minimum number of sends", () => {
    expect(breaches({ sent: 49, hardBounces: 49, complaints: 49, optOuts: 49 }, t)).toEqual([]);
  });
  it("trips above each threshold, not at it", () => {
    expect(breaches({ sent: 100, hardBounces: 5, complaints: 0, optOuts: 2 }, t)).toEqual([]);
    expect(breaches({ sent: 100, hardBounces: 6, complaints: 0, optOuts: 0 }, t).map((b) => b.measure)).toEqual(["hard_bounces"]);
    expect(breaches({ sent: 1000, hardBounces: 0, complaints: 3, optOuts: 0 }, t)).toEqual([]);
    expect(breaches({ sent: 1000, hardBounces: 0, complaints: 4, optOuts: 0 }, t).map((b) => b.measure)).toEqual(["complaints"]);
    expect(breaches({ sent: 100, hardBounces: 0, complaints: 0, optOuts: 3 }, t)).toEqual([expect.objectContaining({ measure: "opt_outs", count: 3, sent: 100, rateBp: 300, thresholdBp: 200 })]);
  });
});

describe("auto-paused waiting item", () => {
  it("names the campaign and the reason, and asks a person", () => {
    const [item] = autoPausedWaiting([{ id: "c1", name: "Spring", client_name: null, client_ref: null, updated_at: "2026-12-14", reason: "Paused automatically: x." }]);
    expect(item).toMatchObject({ key: "auto-pause:c1", title: "Campaign Spring paused automatically", kind: "judgement", since: "2026-12-14" });
    expect(item!.why).toMatch(/^Paused automatically: x\. Open the campaign/);
  });
});

describe.skipIf(!available)("automatic pause (postgres)", () => {
  let h: PgHarness;
  beforeAll(async () => {
    h = await startPg();
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  beforeEach(async () => {
    await h.reset();
  });
  const q = (sql: string, params: unknown[] = []) => h.client.query(sql, params);

  async function campaign(id: string, opts: { clientRef?: string; status?: string; launchedAt?: string } = {}) {
    await insertCampaign(h.ctx, createCampaign({ id, companyId: CO, name: id, ...(opts.clientRef ? { client: { kind: "company", id: opts.clientRef, name: "Acme" } } : {}) }));
    await q(`UPDATE ${NAMESPACE}.campaigns SET status = $2, launched_at = $3 WHERE id = $1`, [id, opts.status ?? "active", opts.launchedAt ?? "2026-01-01T00:00:00Z"]);
  }
  /** `n` enrollments of a campaign, each sent once; the first `bad` of them also get `badType`. */
  async function sends(campaignId: string, n: number, bad = 0, badType = "bounce", at = "now()") {
    await q(
      `INSERT INTO ${NAMESPACE}.campaign_enrollments (id, company_id, campaign_id, contact_id, status, step_position)
       SELECT $1 || '-' || g, $2, $1, 'p' || g, 'done', 1 FROM generate_series(1, $3::int) g`,
      [campaignId, CO, n],
    );
    await q(
      `INSERT INTO ${NAMESPACE}.campaign_step_events (id, company_id, campaign_id, enrollment_id, step_position, event_type, occurred_at)
       SELECT 'sent-' || $1 || '-' || g, $2, $1, $1 || '-' || g, 1, 'sent', ${at} FROM generate_series(1, $3::int) g`,
      [campaignId, CO, n],
    );
    if (bad > 0) await negatives(campaignId, bad, badType);
  }
  async function negatives(campaignId: string, n: number, type: string) {
    await q(
      `INSERT INTO ${NAMESPACE}.campaign_step_events (id, company_id, campaign_id, enrollment_id, step_position, event_type, occurred_at)
       SELECT $4::text || '-' || $1 || '-' || g, $2, $1, $1 || '-' || g, 1, $4::text, now() FROM generate_series(1, $3::int) g`,
      [campaignId, CO, n, type],
    );
  }
  const changes = async () => (await q(`SELECT campaign_id, kind, proposed_by, reason FROM ${NAMESPACE}.campaign_changes ORDER BY campaign_id`)).rows as Array<{ campaign_id: string; kind: string; proposed_by: string; reason: string }>;

  it("pauses one campaign over a threshold as auto, with one change row; a second check changes nothing", async () => {
    await campaign("c1");
    await sends("c1", 100, 6, "bounce");
    const out = await checkAutoPause(h.ctx, CO, "c1");
    expect(out.paused).toEqual(["c1"]);
    expect(await getCampaign(h.ctx, "c1")).toMatchObject({ status: "paused", pausedBy: "auto" });
    expect(await changes()).toEqual([{ campaign_id: "c1", kind: "pause", proposed_by: "auto", reason: expect.stringMatching(/this campaign since launch: hard bounces 6 of 100 sends \(6%, limit 5%\)/) }]);
    expect((await checkAutoPause(h.ctx, CO, "c1")).paused).toEqual([]);
    expect(await changes()).toHaveLength(1);
  });

  for (const [type, bad, total] of [["complaint", 1, 50], ["unsubscribe", 2, 50]] as const) {
    it(`trips on ${type} too`, async () => {
      await campaign("c1");
      await sends("c1", total, bad, type);
      expect((await checkAutoPause(h.ctx, CO, "c1")).paused).toEqual(["c1"]);
    });
  }

  it("does not trip before 50 sends, however bad", async () => {
    await campaign("c1");
    await sends("c1", 49, 20, "bounce");
    expect((await checkAutoPause(h.ctx, CO, "c1")).paused).toEqual([]);
    expect(await getCampaign(h.ctx, "c1")).toMatchObject({ status: "active", pausedBy: null });
  });

  it("counts only events since launch for the campaign measure", async () => {
    await campaign("c1", { launchedAt: new Date(Date.now() + 60_000).toISOString() });
    await sends("c1", 100, 10, "bounce");
    expect((await checkAutoPause(h.ctx, CO, "c1")).campaign).toEqual([]);
  });

  it("a sender trip pauses every active campaign of that sender, and no other sender's", async () => {
    // Each campaign alone stays under 50 sends; the sender has 80 with 5 opt-outs (6.25%).
    await campaign("a1", { clientRef: "acme" });
    await campaign("a2", { clientRef: "acme" });
    await campaign("a3", { clientRef: "acme", status: "completed" });
    await campaign("own1");
    await sends("a1", 40, 5, "unsubscribe");
    await sends("a2", 40);
    await sends("own1", 100);
    const out = await checkAutoPause(h.ctx, CO, "a1");
    expect(out.campaign).toEqual([]);
    expect(out.sender.map((b) => b.measure)).toEqual(["opt_outs"]);
    expect(out.paused.sort()).toEqual(["a1", "a2"]);
    expect((await getCampaign(h.ctx, "a3"))?.status).toBe("completed");
    expect((await getCampaign(h.ctx, "own1"))?.status).toBe("active");
    expect((await changes()).map((c) => [c.campaign_id, c.reason.includes("sender company:acme over the last 7 days")])).toEqual([["a1", true], ["a2", true]]);
  });

  it("the sender measure only reads the last 7 days", async () => {
    await campaign("a1", { clientRef: "acme" });
    await sends("a1", 40, 0, "bounce", "now() - interval '10 days'");
    await campaign("a2", { clientRef: "acme" });
    await sends("a2", 40, 5, "bounce");
    expect((await checkAutoPause(h.ctx, CO, "a2")).sender).toEqual([]);
  });

  it("a late event on a finished campaign still pauses the sender's running campaigns", async () => {
    await campaign("done1", { clientRef: "acme", status: "completed" });
    await campaign("live1", { clientRef: "acme" });
    await sends("done1", 60);
    await sends("live1", 10);
    await negatives("done1", 6, "complaint");
    await afterNegativeEvent(h.ctx, CO, "done1");
    expect(await getCampaign(h.ctx, "live1")).toMatchObject({ status: "paused", pausedBy: "auto" });
  });

  it("before a send batch: a tripped campaign may not send; a sender trip seen first stops the next campaign too", async () => {
    await campaign("a1", { clientRef: "acme" });
    await campaign("a2", { clientRef: "acme" });
    await sends("a1", 60, 10, "bounce");
    expect(await mayStillSend(h.ctx, CO, "a1")).toBe(false);
    expect(await mayStillSend(h.ctx, CO, "a2")).toBe(false);
    await campaign("own1");
    await sends("own1", 60);
    expect(await mayStillSend(h.ctx, CO, "own1")).toBe(true);
  });

  it("a late hard bounce report through the delivery handler trips it", async () => {
    await campaign("c1");
    await sends("c1", 60, 3, "bounce");
    expect((await getCampaign(h.ctx, "c1"))?.status).toBe("active");
    const delivery = asCampaignDelivery({
      key: "esp:late", type: "bounced", provider: "resend", sendKey: "campaigns:step:c1-4:1", recipient: "p4@acme.test", at: "2026-12-14T09:00:00Z",
      context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: "c1-4" }, bounce: { kind: "hard", subType: "General" },
    })!;
    expect(await handleDelivery(h.ctx, CO, delivery)).toMatchObject({ recorded: true });
    expect(await getCampaign(h.ctx, "c1")).toMatchObject({ status: "paused", pausedBy: "auto" });
  });

  it("an opt-out by link counts once against the campaign that emailed them, and trips it", async () => {
    await campaign("c1");
    await sends("c1", 60, 1, "unsubscribe");
    await q(`UPDATE ${NAMESPACE}.campaign_step_events SET meta = $2::jsonb WHERE id = $1`, ["sent-c1-7", JSON.stringify({ to: "p7@acme.test" })]);
    const link = { companyId: CO, email: "p7@acme.test", senderKey: "own" };
    await unsubscribeByLink(h.ctx, link);
    await unsubscribeByLink(h.ctx, link);
    const optOuts = (await q(`SELECT enrollment_id, meta FROM ${NAMESPACE}.campaign_step_events WHERE source_key = 'optout:c1-7'`)).rows;
    expect(optOuts).toEqual([{ enrollment_id: "c1-7", meta: { via: "link" } }]);
    // 2 opt-outs of 60 sends (3.3%) is over the 2% limit.
    expect(await getCampaign(h.ctx, "c1")).toMatchObject({ status: "paused", pausedBy: "auto" });
  });

  it("soft bounces never count as hard bounces: neither type soft_bounced nor type bounced with bounce.kind soft", async () => {
    await campaign("c1");
    await sends("c1", 60, 3, "bounce");
    const report = (n: number, type: string, kind: "soft" | "hard" | null) => handleDelivery(h.ctx, CO, asCampaignDelivery({
      key: `esp:${type}-${n}`, type, provider: "resend", sendKey: `campaigns:step:c1-${n}:1`, recipient: `p${n}@acme.test`, at: "2026-12-14T09:00:00Z",
      context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: `c1-${n}` }, ...(kind ? { bounce: { kind, subType: "General" } } : {}),
    })!);
    // A soft report does not even run the check (no count query).
    const counted: string[] = [];
    const realQuery = h.ctx.db.query.bind(h.ctx.db);
    (h.ctx.db as { query: typeof realQuery }).query = (async (sql: string, params?: unknown[]) => {
      if (sql.includes("FILTER (WHERE event_type = 'sent')")) counted.push(sql);
      return realQuery(sql, params);
    }) as typeof realQuery;
    try {
      for (let n = 10; n < 20; n++) await report(n, "bounced", "soft");
      for (let n = 20; n < 30; n++) await report(n, "soft_bounced", null);
    } finally {
      (h.ctx.db as { query: typeof realQuery }).query = realQuery;
    }
    expect(counted).toEqual([]);
    // 3 hard of 60 (5%) is at the limit, not over it; the 20 soft ones are not counted.
    expect((await q(`SELECT count(*)::int AS n FROM ${NAMESPACE}.campaign_step_events WHERE meta ->> 'bounceKind' = 'soft'`)).rows).toEqual([{ n: 10 }]);
    expect(await getCampaign(h.ctx, "c1")).toMatchObject({ status: "active", pausedBy: null });
    expect((await checkAutoPause(h.ctx, CO, "c1")).campaign).toEqual([]);
    // One real hard bounce more (4 of 60) trips it.
    await report(30, "bounced", "hard");
    expect(await getCampaign(h.ctx, "c1")).toMatchObject({ status: "paused", pausedBy: "auto" });
  });

  it("before a send batch, a check that cannot run fails closed: nothing is sent this tick", async () => {
    await campaign("c1");
    await sends("c1", 10);
    const broken = { ...h.ctx, db: { ...h.ctx.db, query: async () => { throw new Error("connection reset"); } } } as typeof h.ctx;
    expect(await mayStillSend(broken, CO, "c1")).toBe(false);
    // Nothing changed: the next tick checks again and sends.
    expect((await getCampaign(h.ctx, "c1"))?.status).toBe("active");
    expect(await mayStillSend(h.ctx, CO, "c1")).toBe(true);
  });

  it("the Cockpit snapshot lists the paused campaign under Waiting on you, with the recorded reason and its scope", async () => {
    await campaign("a1", { clientRef: "acme" });
    await sends("a1", 100, 6, "bounce");
    await checkAutoPause(h.ctx, CO, "a1");
    const snap = await cockpitSnapshot(h.ctx, CO);
    const item = snap.waiting.find((w) => w.key === "auto-pause:a1");
    expect(item).toMatchObject({ title: "[Acme] Campaign a1 paused automatically", kind: "judgement" });
    expect(item!.why).toMatch(/^Paused automatically: this campaign since launch: hard bounces 6 of 100 sends \(6%, limit 5%\)\. Only a person can resume it\. Open the campaign/);
    expect(item!.href).toContain("campaign=a1");
    expect(item!.href).toContain("acme");
  });

  it("an agent cannot resume after it, in any mode; a person can", async () => {
    await campaign("c1");
    await sends("c1", 100, 6, "bounce");
    await checkAutoPause(h.ctx, CO, "c1");
    const paused = (await getCampaign(h.ctx, "c1"))!;
    const rule = resumeRule(paused, { kind: "agent", id: "agent-x" });
    expect(rule).toBe("resume-other-pause");
    for (const mode of ["off", "safe", "full"] as const) expect(agentMay(mode, rule, { isClient: false, reachesClients: false }).allowed).toBe(false);
  });
});

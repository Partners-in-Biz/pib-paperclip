/**
 * S5-07 (PAR-22266): an ICP campaign has two approvals. The first covers the leads and enrolls nobody; the second covers
 * the launch and enrolls exactly the contacts promoted under the first. Real Postgres behind the worker; Prospecting is
 * played by the test. The cold lane is closed, as in production, except where the Mailbox (also the test) announces it open.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { outboundTag, PIB_PLUGINS, PROSPECTING_ROUTE_EVENTS, savePreferences } from "@partnersinbiz/pib-plugin-kit";
import { needsNewLaunchApproval } from "../src/detail.js";
import { getCampaign } from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { campaignsPreferences } from "../src/preferences.js";
import { approvalKind, shownAudienceHash, trancheApprovals } from "../src/tranche-approval.js";
import { LANE_DOMAIN, laneState } from "./helpers/cold-lane.js";
import { boot, CO, issueUpdated, setRoles } from "./helpers/harness.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

/** Whether `setup` has the Mailbox announce an open lane. */
const lane = { open: false };

const available = await embeddedAvailable();
const T = `${NAMESPACE}.campaigns`;
const H = (c: string) => c.repeat(64);
const ICP = "icp-uk";
const TAG = outboundTag(ICP);
const NOT_A_LAUNCH = /covers the leads, not the launch/;
const ROUTES = ["button", "event", "job", "launch"] as const;
type Route = (typeof ROUTES)[number];

describe.skipIf(!available)("cold launch approval (postgres)", () => {
  let pg: PgHarness;
  beforeAll(async () => { pg = await startPg(); }, 60_000);
  afterAll(async () => { await pg?.stop(); });
  beforeEach(async () => { lane.open = false; await pg.reset(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  async function setup(extraConfig: Record<string, unknown> = {}) {
    const { harness, comments } = await boot({ config: { timezone: "Africa/Johannesburg", publicBaseUrl: "https://paperclip.test", ...extraConfig }, agents: [{ id: "agent-camp", status: "idle" }] });
    (harness.ctx as unknown as { db: unknown }).db = pg.ctx.db;
    (harness.ctx as unknown as { http: unknown }).http = { fetch: vi.fn(async () => new Response("ok", { status: 200 })) };
    const saved = await savePreferences(harness.ctx, { companyId: CO, actor: { type: "user", userId: "local-board" } }, campaignsPreferences, { postalAddress: "1 Main Road, Cape Town", emailBasisGate: "enforce" });
    if (!saved.ok) throw new Error("preferences not saved");
    await pg.client.query(`INSERT INTO ${NAMESPACE}.outreach_rules (company_id, country, regime, updated_by) VALUES ($1, 'GB', 'corporate_only', 'user-owner') ON CONFLICT DO NOTHING`, [CO]);
    const person = async (id: string, tags: string[], email = `${id}@smile.test`) =>
      pg.client.query(
        `INSERT INTO ${NAMESPACE}.crm_contacts (id, company_id, name, emails, lifecycle, tags, updated_at, country, entity_type, lawful_basis, basis_source, icp_id)
         VALUES ($1, $2, $1, ARRAY[$3::text], 'lead', $4::text[], now(), 'GB', 'company', 'legitimate_interest', 'Companies House', $5)`,
        [id, CO, email, tags, tags.includes(TAG) ? ICP : null],
      );
    await person("ann", [TAG]);
    await person("bob", []); // promoted, but its tag was taken off: still in the launch
    // Never promoted under this approval, whatever their tags say.
    await person("tagged", [TAG]);
    await person("vip", ["vip"]);
    await person("untagged", []);

    /** What the Mailbox says about the cold lane. */
    const announce = (extra: Record<string, unknown> = {}) => harness.emit(`plugin.${PIB_PLUGINS.mailbox}.mail.cold-lane.state`, laneState(extra), { companyId: CO });
    if (lane.open) await announce();

    const now = {
      criteria: H("a"),
      promoted: { pending: 0, contacts: [{ contactId: "ann", email: "ann@smile.test" }, { contactId: "bob", email: "bob@smile.test" }] } as { pending: number; contacts: Array<{ contactId: string; email: string }> } | null,
    };
    vi.mocked(harness.ctx.events.emit).mockImplementation(async (name: string, companyId: string, payload: unknown) => {
      const p = payload as Record<string, unknown>;
      const snapshot = {
        icp: { id: ICP, name: "UK dentists", scope: "own", status: "active", criteria: { markets: ["GB"] }, criteriaHash: now.criteria },
        tranche: { count: 2, accepted: 2, awaiting: 0, hash: H("b"), byBasis: { legitimate_interest: 2 }, byCountry: { GB: 2 }, clientsExcluded: 0, samples: [] },
      };
      const answer = name === PROSPECTING_ROUTE_EVENTS.trancheRequested
        ? { name: PROSPECTING_ROUTE_EVENTS.trancheRead, body: { snapshot, ...(p.approvalId && now.promoted ? { promoted: { approvalId: p.approvalId, ...now.promoted } } : {}) } }
        : name === PROSPECTING_ROUTE_EVENTS.promoteRequested
          ? { name: PROSPECTING_ROUTE_EVENTS.promoteRead, body: { promotion: { icpId: ICP, icpName: "UK dentists", tag: TAG, approvalId: p.approvalId, total: 2, promoted: 2, droppedClients: 0, pendingTotal: 0, pending: [] } } }
          : null;
      if (answer) setTimeout(() => void harness.emit(`plugin.${PIB_PLUGINS.prospecting}.${answer.name}`, { ...answer.body, requestId: p.requestId }, { companyId }), 1);
    });
    const tool = async (name: string, params: Record<string, unknown>) =>
      harness.executeTool<{ data?: Record<string, unknown>; error?: string }>(name, params, { companyId: CO, agentId: "agent-camp", runId: "run-1", projectId: "" } as never);
    const made = await tool("create-campaign", { name: "UK dental", icpId: ICP, audienceTags: ["vip"] });
    if (!made.data) throw new Error(made.error);
    const campaignId = String(made.data.campaignId ?? made.data.id);
    const step = await tool("add-campaign-step", { campaignId, subject: "Hi {{first_name|there}}", body: "Hello from Smile. Reply STOP to stop these emails." });
    if (step.error) throw new Error(step.error);
    await pg.client.query(`UPDATE ${T} SET li_assessment = 'Dentists buy check-up reminders; short, one opt-out.' WHERE id = $1`, [campaignId]);
    await setRoles(harness, { ownerUserId: "user-owner" });

    const board = { companyId: CO, actor: { type: "user", userId: "user-owner" } as never };
    const camp = async () => (await getCampaign(harness.ctx, campaignId))!;
    const enrolled = async () => (await pg.client.query(`SELECT contact_id FROM ${NAMESPACE}.campaign_enrollments ORDER BY contact_id`)).rows.map((r) => (r as { contact_id: string }).contact_id);
    const ask = async () => {
      const out = await tool("request-campaign-approval", { campaignId });
      if (!out.data || out.data.ok === false) throw new Error(String(out.data?.error ?? out.error));
      return out.data;
    };
    const issue = async () => (await harness.ctx.issues.get((await camp()).approvalIssueId!, CO))!;
    /** A person's yes, or a launch, by one of the four ways in. */
    const go = async (route: Route) => {
      const current = await camp();
      const issueId = current.approvalIssueId!;
      if (route === "button") return harness.performAction("campaigns.approve", { campaignId, audienceHash: shownAudienceHash(current, current.approvalAudienceHash!) }, board);
      await harness.ctx.issues.update(issueId, { status: "done", assigneeUserId: "user-owner", assigneeAgentId: null } as never, CO);
      if (route === "launch") return harness.performAction("campaigns.launch", { campaignId }, board);
      if (route === "event") return issueUpdated(harness, issueId, { type: "user", id: "user-owner" });
      await pg.client.query("INSERT INTO public.issues (id, company_id, status, assignee_user_id) VALUES ($1, gen_random_uuid(), 'done', 'user-owner') ON CONFLICT (id) DO UPDATE SET status = 'done'", [issueId]);
      return harness.runJob("open-due-steps");
    };
    const promote = () => harness.performAction<Record<string, unknown>>("campaigns.promote-tranche", { campaignId }, board);
    const said = () => comments.mock.calls.map((c) => String(c[1])).join("\n");
    /** Leads approved and in the CRM: the launch approval can be asked for. */
    const leadsApproved = async () => { await ask(); await go("button"); await promote(); };
    return { harness, announce, campaignId, board, tool, now, person, camp, enrolled, ask, issue, go, promote, said, leadsApproved };
  }

  it("asking for the launch approval says how many are enrolled and keeps the tranche approval, so promotion repeats", async () => {
    const s = await setup();
    await s.leadsApproved();
    const trancheIssue = (await s.camp()).approvalIssueId;
    expect(await s.ask()).toMatchObject({ kind: "launch", promoted: 2, willGet: 2 });
    const camp = await s.camp();
    expect(approvalKind(camp)).toBe("launch");
    expect(camp.approvalIssueId).not.toBe(trancheIssue);
    expect(camp.icpSnapshot).toMatchObject({ kind: "tranche", approvalIssueId: trancheIssue, approvedAt: expect.any(String), launch: { kind: "launch", approvalIssueId: camp.approvalIssueId, contactIds: ["ann", "bob"] } });
    const issue = await s.issue();
    expect(issue.title).toContain("Approve the launch of");
    expect(issue.description).toContain("**Will be enrolled and emailed:** 2 leads");
    expect(await s.promote()).toMatchObject({ promoted: 2, pendingTotal: 0, enrolled: 0 });
    expect(await trancheApprovals(s.harness.ctx, CO)).toEqual([]);
    expect(await s.enrolled()).toEqual([]);
  });

  it("the launch approval is refused while leads are pending, before promotion, and when the list is not answered", async () => {
    const s = await setup();
    await s.leadsApproved();
    const before = (await s.camp()).approvalIssueId;
    const list = s.now.promoted!;
    s.now.promoted = { ...list, pending: 1 };
    await expect(s.ask()).rejects.toThrow(/1 approved lead is still on the way into the CRM/);
    s.now.promoted = { pending: 0, contacts: [] };
    await expect(s.ask()).rejects.toThrow(/approved but not in the CRM yet/);
    s.now.promoted = null;
    await expect(s.ask()).rejects.toThrow(/did not say which leads were added/);
    expect((await s.camp()).approvalIssueId).toBe(before);
  });

  it.each(ROUTES)("lane open, %s: an approval with no kind is a tranche approval and enrolls nobody", async (route) => {
    lane.open = true;
    const s = await setup();
    await s.ask();
    expect((await s.camp()).icpSnapshot).toMatchObject({ kind: "tranche" });
    // Stored like every approval from before S5-07.
    await pg.client.query(`UPDATE ${T} SET icp_snapshot = icp_snapshot - 'kind' WHERE id = $1`, [s.campaignId]);
    if (route === "launch") await expect(s.go(route)).rejects.toThrow(NOT_A_LAUNCH);
    else {
      await s.go(route);
      expect((await s.camp()).icpSnapshot).toMatchObject({ approvedAt: expect.any(String) });
    }
    // Approved and promoted: every route again, still nobody.
    await s.harness.runJob("open-due-steps");
    await expect(s.go("launch")).rejects.toThrow(NOT_A_LAUNCH);
    expect((await s.camp()).status).toBe("draft");
    expect(await s.enrolled()).toEqual([]);
  });

  it.each(ROUTES)("lane closed, %s: an approved launch enrolls nobody", async (route) => {
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    const error = await s.go(route).then(() => "", (e: Error) => e.message);
    expect(`${error}\n${s.said()}\n${(await s.camp()).launchError ?? ""}`).toContain("no_cold_lane");
    expect((await s.camp()).status).toBe("draft");
    expect(await s.enrolled()).toEqual([]);
  });

  it.each(ROUTES)("lane open, %s: the launch enrolls the promoted contacts and nobody else", async (route) => {
    lane.open = true;
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    await s.go(route);
    expect((await s.camp()).launchError ?? null).toBeNull();
    expect((await s.camp()).status).toBe("active");
    expect(await s.enrolled()).toEqual(["ann", "bob"]);
  });

  it("a contact the CRM would email at another address than the verified one is left out, and the text says so", async () => {
    const s = await setup();
    await s.leadsApproved();
    await pg.client.query(`UPDATE ${NAMESPACE}.crm_contacts SET emails = ARRAY['other@smile.test'] WHERE id = 'bob'`);
    expect(await s.ask()).toMatchObject({ promoted: 2, willGet: 1 });
    const { description } = await s.issue();
    expect(description).toContain("**Will be enrolled and emailed:** 1 lead\n");
    expect(description).toContain("**Left out of the launch:** 1");
  });

  it.each(ROUTES)("lane open, %s: changed criteria or a changed promoted list needs a new launch approval", async (route) => {
    lane.open = true;
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    const first = (await s.camp()).approvalIssueId;
    const refused = async (why: RegExp) => {
      const error = await s.go(route).then(() => "", (e: Error) => e.message);
      expect(`${error}\n${(await s.camp()).launchError ?? ""}`).toMatch(why);
      expect((await s.camp()).status).toBe("draft");
      expect(await s.enrolled()).toEqual([]);
    };
    s.now.criteria = H("c");
    await refused(/ICP criteria changed since the launch approval/);
    s.now.criteria = H("a");
    s.now.promoted = { pending: 0, contacts: [...s.now.promoted!.contacts, { contactId: "tagged", email: "tagged@smile.test" }] };
    await refused(/leads added to the CRM changed/);
    // Asked again: a new issue for the new list, on the same tranche approval.
    expect(await s.ask()).toMatchObject({ kind: "launch", willGet: 3 });
    expect((await s.camp()).approvalIssueId).not.toBe(first);
    await s.go(route);
    expect(await s.enrolled()).toEqual(["ann", "bob", "tagged"]);
  });

  it("preflight: no empty-audience error before the launch approval; after it, the fix points to the leads", async () => {
    const s = await setup();
    const empty = async () => {
      const out = await s.tool("preflight-campaign", { campaignId: s.campaignId });
      expect(out.error).toBeUndefined();
      return (out.data!.errors as { code: string; fix: string }[]).filter((e) => e.code === "empty-audience");
    };
    expect(await empty()).toEqual([]);
    await s.leadsApproved();
    expect(await empty()).toEqual([]);
    await s.ask();
    expect(await empty()).toEqual([]);
    // Every promoted contact is gone from the CRM: nobody is left to email.
    await pg.client.query(`DELETE FROM ${NAMESPACE}.crm_contacts WHERE id IN ('ann', 'bob')`);
    const [error] = await empty();
    expect(error!.fix).toContain("never to a tag or segment");
    await expect(s.ask()).rejects.toThrow();
  });

  it("the launch approval is refused for UK leads without a legitimate-interest assessment", async () => {
    const s = await setup();
    await s.leadsApproved();
    const before = (await s.camp()).approvalIssueId;
    await pg.client.query(`UPDATE ${T} SET li_assessment = NULL WHERE id = $1`, [s.campaignId]);
    await expect(s.ask()).rejects.toThrow(/no legitimate-interest assessment/);
    expect((await s.camp()).approvalIssueId).toBe(before);
  });

  it("a changed list after a person marked it done: the comment points to a new launch approval", async () => {
    lane.open = true;
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    s.now.criteria = H("c");
    await s.go("event");
    expect(needsNewLaunchApproval((await s.camp()).launchError)).toBe(true);
    expect(s.said()).toContain("click **Ask for a new launch approval**");
    expect(s.said()).not.toContain("then click **Launch**");
  });

  it("editing the copy cancels the launch approval and keeps the tranche approval", async () => {
    lane.open = true;
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    const old = (await s.camp()).approvalIssueId!;
    const out = await s.tool("add-campaign-step", { campaignId: s.campaignId, subject: "One more", body: "Still there? Reply STOP to stop these emails.", delayDays: 3 });
    expect(out.error).toBeUndefined();
    expect((await s.harness.ctx.issues.get(old, CO))!.status).toBe("cancelled");
    expect((await s.camp()).approvalIssueId).toBeNull();
    await issueUpdated(s.harness, old, { type: "user", id: "user-owner" });
    await expect(s.harness.performAction("campaigns.launch", { campaignId: s.campaignId }, s.board)).rejects.toThrow(/Request approval first/);
    expect(await s.enrolled()).toEqual([]);
    expect(await s.ask()).toMatchObject({ kind: "launch", willGet: 2 });
  });

  it("a cold campaign must have email delivery: create, edit, approval, launch and step", async () => {
    lane.open = true;
    const s = await setup();
    const wrong = /must have delivery "email"/;
    for (const delivery of ["issue", "auto"]) {
      expect((await s.tool("create-campaign", { name: "By hand", icpId: ICP, delivery })).error).toMatch(wrong);
      expect((await s.tool("update-campaign", { campaignId: s.campaignId, delivery })).error).toMatch(wrong);
    }
    const set = (delivery: string) => pg.client.query(`UPDATE ${T} SET delivery = $2 WHERE id = $1`, [s.campaignId, delivery]);
    // An old draft with issue delivery, like the pilot.
    await set("issue");
    await expect(s.ask()).rejects.toThrow(wrong);
    expect((await s.tool("add-campaign-step", { campaignId: s.campaignId, subject: "Two", body: "Hello again.", delayDays: 3 })).error).toMatch(wrong);
    await set("email");
    await s.leadsApproved();
    await s.ask();
    await set("issue");
    await expect(s.go("button")).rejects.toThrow(wrong);
    await expect(s.go("launch")).rejects.toThrow(wrong);
    await set("email");
    await s.go("launch");
    expect(await s.enrolled()).toEqual(["ann", "bob"]);
    // Running with the wrong delivery: each step stops with the reason, and no send-by-hand issue opens.
    const create = vi.spyOn(s.harness.ctx.issues, "create");
    for (const delivery of ["issue", "auto"]) {
      await set(delivery);
      await pg.client.query(`DELETE FROM ${NAMESPACE}.campaign_step_events`);
      await pg.client.query(`UPDATE ${NAMESPACE}.campaign_enrollments SET status = 'running', next_due_at = now() - interval '1 minute'`);
      await s.harness.runJob("open-due-steps");
      expect((await pg.client.query(`SELECT DISTINCT status FROM ${NAMESPACE}.campaign_enrollments`)).rows).toEqual([{ status: "stopped" }]);
      const events = (await pg.client.query(`SELECT event_type, meta->>'why' AS why FROM ${NAMESPACE}.campaign_step_events`)).rows;
      expect(events).toHaveLength(2);
      for (const event of events) expect(event).toEqual({ event_type: "failed", why: expect.stringContaining(`delivery "${delivery}"`) });
    }
    expect(create).not.toHaveBeenCalled();
    expect((await pg.client.query(`SELECT count(*)::int AS n FROM ${NAMESPACE}.outbox WHERE event LIKE '%send%'`)).rows[0]).toEqual({ n: 0 });
  });

  /* ------------------------------------------------ the open lane (S5-14) ------------------------------------------------ */

  type Setup = Awaited<ReturnType<typeof setup>>;
  const rows = async <R = Record<string, unknown>>(sql: string) => (await pg.client.query(sql)).rows as R[];
  const enrollments = () => rows<{ id: string; contact_id: string; status: string; step_position: number }>(`SELECT id, contact_id, status, step_position FROM ${NAMESPACE}.campaign_enrollments ORDER BY contact_id`);
  const requests = async () => (await rows<{ payload: Record<string, unknown> }>(`SELECT payload FROM ${NAMESPACE}.outbox WHERE payload ? 'to' ORDER BY payload->>'key'`)).map((row) => row.payload);
  const stops = () => rows<{ contact_id: string; why: string }>(`SELECT e.contact_id, v.meta->>'why' AS why FROM ${NAMESPACE}.campaign_step_events v JOIN ${NAMESPACE}.campaign_enrollments e ON e.id = v.enrollment_id WHERE v.event_type = 'failed' ORDER BY e.contact_id`);
  const makeDue = () => pg.client.query(`UPDATE ${NAMESPACE}.campaign_enrollments SET next_due_at = now() - interval '1 minute' WHERE status = 'running'`);
  const mailbox = (s: Setup, event: string, payload: Record<string, unknown>) => s.harness.emit(`plugin.${PIB_PLUGINS.mailbox}.${event}`, payload, { companyId: CO });
  const notLaunched = async (s: Setup, why: RegExp) => {
    const error = await s.go("launch").then(() => "", (e: Error) => e.message);
    expect(error).toMatch(why);
    expect((await s.camp()).status).toBe("draft");
    expect(await s.enrolled()).toEqual([]);
  };
  /** A state read that fails, for one key or for the preferences. */
  const breakState = (s: Setup, broken: (key: { stateKey: string; namespace?: string }) => boolean) => {
    const get = s.harness.ctx.state.get.bind(s.harness.ctx.state);
    return vi.spyOn(s.harness.ctx.state, "get").mockImplementation(async (key) => {
      if (broken(key as never)) throw new Error("state down");
      return get(key);
    });
  };

  it("end to end: leads approved, promoted, launch approved, launched, first step to the verified address, reply", async () => {
    lane.open = true;
    const s = await setup({ jev: { apiKey: "test-only" } });
    await s.tool("add-campaign-step", { campaignId: s.campaignId, subject: "Again", body: "Still there? Reply STOP to stop these emails.", delayDays: 3 });
    await s.ask();
    await s.go("button");
    expect(await s.enrolled()).toEqual([]);
    expect(await s.promote()).toMatchObject({ promoted: 2, enrolled: 0 });
    expect(await s.ask()).toMatchObject({ kind: "launch", willGet: 2 });
    await s.go("button");
    expect((await s.camp()).status).toBe("active");
    expect(await s.enrolled()).toEqual(["ann", "bob"]);

    await makeDue();
    await s.harness.runJob("open-due-steps");
    const asked = await requests();
    expect(asked.map((p) => (p.to as { email: string }[])[0]!.email).sort()).toEqual(["ann@smile.test", "bob@smile.test"]);
    // Every one is asked for as a cold email, so the Mailbox lane alone decides, and it refuses live cold mail.
    for (const p of asked) expect(p).toMatchObject({ cold: true, coldSend: { step: "first" } });

    // The classifier reads the reply as interest.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ model: "jev-1.13.0", answers: { reply_kind: { type: "choice", choice: "interested", probabilities: { interested: 0.9 }, confidence: 0.9 } } }), { status: 200 })));
    const [ann] = await enrollments();
    const key = `campaigns:step:${ann!.id}:1`;
    await mailbox(s, "mail.send.result", { key, status: "sent", messageId: "m-out", threadId: "t-1", accountAddress: "sam@getpib.test", error: null, sentAt: new Date().toISOString() });
    expect((await enrollments())[0]).toMatchObject({ status: "running", step_position: 2 });
    await mailbox(s, "mail.received", {
      key: "mail:m-in", accountAddress: "sam@getpib.test", messageId: "m-in", threadId: "t-1", from: { email: "ann@smile.test", name: "Ann" }, to: [{ email: "sam@getpib.test" }],
      subject: "Re: Hi", snippet: "Sounds good", receivedAt: new Date(Date.now() + 1000).toISOString(), attachments: [], triage: { category: "reply", urgency: null, needsReply: null, phishing: null, confidence: null }, replyTo: null,
    });
    expect((await enrollments())[0]!.status).toBe("stopped");
    expect((await rows<{ event_type: string }>(`SELECT event_type FROM ${NAMESPACE}.campaign_step_events WHERE enrollment_id = '${ann!.id}' ORDER BY event_type`)).map((e) => e.event_type)).toEqual(["reply", "sent"]);
    // Nothing more goes to somebody who answered.
    const before = (await requests()).length;
    await makeDue();
    await s.harness.runJob("open-due-steps");
    expect((await requests()).filter((p) => (p.to as { email: string }[])[0]!.email === "ann@smile.test" && String(p.key).endsWith(":2"))).toEqual([]);
    expect((await requests()).length).toBe(before);
  });

  it.each(ROUTES)("%s: a launch approval asked for while the lane was closed enrolls nobody after it opens", async (route) => {
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    const old = (await s.camp()).approvalIssueId;
    await s.announce();
    const error = await s.go(route).then(() => "", (e: Error) => e.message);
    expect(`${error}\n${(await s.camp()).launchError ?? ""}`).toMatch(/asked for while the cold sending lane was closed/);
    expect((await s.camp()).status).toBe("draft");
    expect(await s.enrolled()).toEqual([]);
    expect(needsNewLaunchApproval((await s.camp()).launchError ?? error)).toBe(true);
    // Asked for again with the lane open: a new issue, and that one launches.
    await s.ask();
    expect((await s.camp()).approvalIssueId).not.toBe(old);
    await s.go(route);
    expect(await s.enrolled()).toEqual(["ann", "bob"]);
  });

  it("a lane that is closed, stale, without a transport or malformed since the approval refuses the launch", async () => {
    lane.open = true;
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    const key = { scopeKind: "company" as const, scopeId: CO, namespace: "campaigns-senders", stateKey: "cold-lane" };
    for (const state of [laneState({ open: false }), laneState({ transport: null }), laneState({ checkedAt: new Date(Date.now() - 25 * 3_600_000).toISOString() }), { open: true }, null]) {
      await s.harness.ctx.state.set(key, state);
      await notLaunched(s, /no_cold_lane/);
    }
  });

  it("a lane or a gate that cannot be read refuses the launch, and an approval asked for then never launches", async () => {
    lane.open = true;
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    let broken = breakState(s, (key) => key.stateKey === "cold-lane");
    await notLaunched(s, /no_cold_lane/);
    broken.mockRestore();
    broken = breakState(s, (key) => `${key.namespace}:${key.stateKey}`.includes("preferences"));
    await notLaunched(s, /cold_gate_not_enforce/);
    broken.mockRestore();
    broken = breakState(s, (key) => key.stateKey === "cold-lane");
    await s.tool("add-campaign-step", { campaignId: s.campaignId, subject: "Two", body: "Hello again. Reply STOP to stop these emails.", delayDays: 3 });
    await s.ask();
    broken.mockRestore();
    await notLaunched(s, /asked for while the cold sending lane was closed/);
  });

  it("a lane that can be read for the enrolment check and not for the preflight right after it refuses the launch", async () => {
    lane.open = true;
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    await s.harness.ctx.issues.update((await s.camp()).approvalIssueId!, { status: "done", assigneeUserId: "user-owner", assigneeAgentId: null } as never, CO);
    const { state } = s.harness.ctx;
    const get = state.get.bind(state);
    let reads = 0;
    const flaky = vi.spyOn(state, "get").mockImplementation(async (key) => {
      if (key.stateKey === "cold-lane" && ++reads === 2) throw new Error("state down");
      return get(key);
    });
    await expect(s.harness.performAction("campaigns.launch", { campaignId: s.campaignId }, s.board)).rejects.toThrow(/It cannot launch yet: .*cold sending lane is closed \(no_cold_lane\)/);
    flaky.mockRestore();
    expect(reads).toBe(2);
    expect(await s.enrolled()).toEqual([]);
    expect((await s.camp()).status).toBe("draft");
  });

  it.each(["off", "warn"])("the gate on %s refuses the launch with the lane open", async (value) => {
    lane.open = true;
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    const saved = await savePreferences(s.harness.ctx, { companyId: CO, actor: { type: "user", userId: "local-board" } }, campaignsPreferences, { emailBasisGate: value });
    expect(saved.ok).toBe(true);
    await notLaunched(s, /cold_gate_not_enforce/);
  });

  it("a launch approval cannot be asked for while the gate cannot be read; asked for with the gate on warn, it never launches", async () => {
    lane.open = true;
    const s = await setup();
    await s.leadsApproved();
    const before = (await s.camp()).approvalIssueId;
    const broken = breakState(s, (key) => `${key.namespace}:${key.stateKey}`.includes("preferences"));
    await expect(s.ask()).rejects.toThrow();
    broken.mockRestore();
    expect((await s.camp()).approvalIssueId).toBe(before);
    const gate = (emailBasisGate: string) => savePreferences(s.harness.ctx, { companyId: CO, actor: { type: "user", userId: "local-board" } }, campaignsPreferences, { emailBasisGate });
    await gate("warn");
    await s.ask();
    await gate("enforce");
    await notLaunched(s, /asked for while the cold sending lane was closed/);
  });

  it("a step whose launch approval holds no verified address for the lead is not sent and stops", async () => {
    lane.open = true;
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    await s.go("button");
    await pg.client.query(`UPDATE ${T} SET icp_snapshot = icp_snapshot #- '{launch,addressHashes,bob}' WHERE id = $1`, [s.campaignId]);
    await makeDue();
    await s.harness.runJob("open-due-steps");
    expect((await requests()).map((p) => (p.to as { email: string }[])[0]!.email)).toEqual(["ann@smile.test"]);
    expect(await stops()).toEqual([{ contact_id: "bob", why: expect.stringMatching(/does not say which verified address/) }]);
  });

  it("a bad lane domain refuses the launch and names the domain; healthy again, the same approval launches", async () => {
    lane.open = true;
    const s = await setup();
    await s.leadsApproved();
    await s.ask();
    await s.announce({ domains: [{ ...LANE_DOMAIN, status: "bad", reasons: ["No DMARC record."] }] });
    await notLaunched(s, /getpib\.test is not set up to send: No DMARC record/);
    await s.announce();
    await s.go("launch");
    expect(await s.enrolled()).toEqual(["ann", "bob"]);
  });

  it("a CRM address changed after the launch: that step is not sent and the enrollment stops with the reason, at every step", async () => {
    lane.open = true;
    const s = await setup();
    await s.tool("add-campaign-step", { campaignId: s.campaignId, subject: "Again", body: "Still there? Reply STOP to stop these emails.", delayDays: 3 });
    await s.leadsApproved();
    await s.ask();
    await s.go("button");
    const move = (id: string) => pg.client.query(`UPDATE ${NAMESPACE}.crm_contacts SET emails = ARRAY['new@smile.test', '${id}@smile.test'] WHERE id = '${id}'`);
    await move("bob");
    await makeDue();
    await s.harness.runJob("open-due-steps");
    expect((await requests()).map((p) => (p.to as { email: string }[])[0]!.email)).toEqual(["ann@smile.test"]);
    expect((await enrollments()).map((e) => [e.contact_id, e.status])).toEqual([["ann", "running"], ["bob", "stopped"]]);
    expect(await stops()).toEqual([{ contact_id: "bob", why: expect.stringMatching(/no longer the verified address/) }]);
    // The follow-up is checked too.
    const [ann] = await enrollments();
    await mailbox(s, "mail.send.result", { key: `campaigns:step:${ann!.id}:1`, status: "sent", messageId: "m-1", threadId: "t-1", accountAddress: "sam@getpib.test", error: null, sentAt: new Date().toISOString() });
    await move("ann");
    await makeDue();
    await s.harness.runJob("open-due-steps");
    expect((await enrollments())[0]).toMatchObject({ status: "stopped", step_position: 2 });
    expect((await requests()).filter((p) => String(p.key).endsWith(":2"))).toEqual([]);
  });
});

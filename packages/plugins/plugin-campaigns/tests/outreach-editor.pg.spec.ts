/**
 * W1-10 (PAR-20834, plan PAR-20807 rev 3; proof S5, S6): the owner-only rules editor, loosening as an owner ask, and
 * the warn report. Real Postgres; the page actions go through the worker's real action route (the access guard and
 * the handler), with the actor shapes the host builds: a person's session, an agent key (type agent, no user) and a
 * run JWT (type agent, a run id). The host's HTTP auth middleware is not reachable from a plugin test.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import { ASK_EVENTS, COCKPIT_PLUGIN, OUTREACH_LOOSEN_EFFECT, OUTREACH_LOOSEN_EVENT, parseOutreachLoosenRequest } from "@partnersinbiz/pib-plugin-kit";
import { gateWarningText, withGateWarning, type CampaignState } from "../src/attention.js";
import { insertCampaign, insertEnrollment } from "../src/db.js";
import type { CampaignDraft } from "../src/domain.js";
import manifest from "../src/manifest.js";
import { NAMESPACE } from "../src/namespace.js";
import { gateDirection, gateWarnReport, ruleDirection } from "../src/outreach-editor.js";
import { readEmailBasisGate } from "../src/preferences.js";
import plugin from "../src/worker.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const N = NAMESPACE;
const A = "b2b8f471-edba-4d05-abce-f15e99a94d9a";
const B = "0b7d5c1e-2f4a-4c3b-9d8e-1a2b3c4d5e6f";
const OWNER = "user-owner";
const ADMIN = "user-admin";
const AGENT = "agent-sam";

describe("direction rules (pure)", () => {
  it("a looser regime, a country opened and the gate going down are loosenings; the rest tightens", () => {
    expect(ruleDirection({}, "ZA", "opt_out")).toEqual({ from: "consent_required", to: "opt_out", direction: "loosen" });
    expect(ruleDirection({}, "FR", "corporate_only")).toMatchObject({ from: "blocked", direction: "loosen" });
    expect(ruleDirection({}, "GB", "consent_required")).toMatchObject({ direction: "tighten" });
    // Removing an owner row that loosened ZA goes back to the stricter default: a tightening.
    expect(ruleDirection({ ZA: "opt_out" }, "ZA", null)).toEqual({ from: "opt_out", to: "consent_required", direction: "tighten" });
    // Removing a row that tightened US goes back to opt_out: a loosening.
    expect(ruleDirection({ US: "blocked" }, "US", null)).toMatchObject({ direction: "loosen" });
    expect(ruleDirection({}, "DE", "opt_out")).toMatchObject({ direction: "same" });
    expect([gateDirection("off", "warn"), gateDirection("warn", "enforce"), gateDirection("off", "enforce")]).toEqual(["tighten", "tighten", "tighten"]);
    expect([gateDirection("enforce", "warn"), gateDirection("enforce", "off"), gateDirection("warn", "off")]).toEqual(["loosen", "loosen", "loosen"]);
  });

  it("S6: the warn line says unknown for a failed read, never 0; 0 adds nothing to Needs attention", () => {
    const running: CampaignState = { key: "running", label: "Running", tone: "ok", detail: null, attention: null };
    expect(gateWarningText(null, 10)).toMatch(/could not be read \(unknown\)/);
    expect(gateWarningText(null, 10)).not.toMatch(/\b0\b/);
    expect(gateWarningText(3, 10)).toBe("Email gate on warn: enforce would leave out 3 people of 10 still in it");
    expect(withGateWarning(running, 0, 10)).toBe(running);
    expect(withGateWarning(running, undefined, 10)).toBe(running);
    expect(withGateWarning({ ...running, attention: "2 emails could not be sent." }, 1, 4).attention).toBe("2 emails could not be sent. Email gate on warn: enforce would leave out 1 person of 4 still in it.");
  });
});

describe.skipIf(!available)("rules editor and warn report (postgres)", () => {
  let h: PgHarness;
  beforeAll(async () => {
    h = await startPg();
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  const q = (sql: string, params: unknown[] = []) => h.client.query(sql, params);

  let harness: TestHarness;
  let emit: { mock: { calls: unknown[][] }; mockClear(): void };
  beforeEach(async () => {
    await h.reset();
    harness = createTestHarness({ manifest, config: { timezone: "UTC", publicBaseUrl: "https://paperclip.test" } });
    const at = new Date().toISOString();
    const member = (companyId: string, userId: string, role: string) => ({ id: `m-${companyId}-${userId}`, companyId, principalType: "user", principalId: userId, status: "active", membershipRole: role, grants: [], createdAt: at, updatedAt: at }) as never;
    harness.seed({
      companies: [{ id: A, issuePrefix: "PIB", name: "PiB" } as never, { id: B, issuePrefix: "ACM", name: "Acme" } as never],
      agents: [{ id: AGENT, companyId: A, name: AGENT, status: "idle" } as never],
      // OWNER owns A only; in B he is an admin.
      accessMembers: [member(A, OWNER, "owner"), member(A, ADMIN, "admin"), member(B, OWNER, "admin"), member(B, "user-b-owner", "owner")],
    });
    (harness.ctx as unknown as { db: unknown }).db = h.ctx.db;
    emit = vi.spyOn(harness.ctx.events, "emit") as unknown as typeof emit;
    await plugin.definition.setup(harness.ctx);
  });

  const ACTORS = {
    owner: { type: "user", userId: OWNER },
    admin: { type: "user", userId: ADMIN },
    agentKey: { type: "agent", userId: null, agentId: AGENT, onBehalfOfUserId: OWNER },
    runJwt: { type: "agent", userId: null, agentId: AGENT, runId: "run-1", onBehalfOfUserId: OWNER },
  } as const;
  const act = <T = Record<string, unknown>>(key: string, params: Record<string, unknown>, actor: Record<string, unknown>, companyId = A) =>
    harness.performAction<T>(key, params, { companyId, actor } as never);
  const rules = async (companyId = A) => (await q(`SELECT country, regime FROM ${N}.outreach_rules WHERE company_id = $1 ORDER BY country`, [companyId])).rows;
  const audit = async (companyId = A) => (await q(`SELECT id, actor, direction, status, ask_ref, change FROM ${N}.outreach_audit WHERE company_id = $1 ORDER BY at, id`, [companyId])).rows as Array<Record<string, unknown>>;
  const loosenEvents = () => emit.mock.calls.filter((call) => call[0] === OUTREACH_LOOSEN_EVENT).map((call) => ({ companyId: call[1] as string, payload: call[2] }));
  const answer = async (auditId: string, text: string, by = OWNER, companyId = A) => {
    emit.mockClear();
    await harness.emit(`plugin.${COCKPIT_PLUGIN}.${ASK_EVENTS.answered}`, {
      key: `ask:ask-${auditId}:${text}:${by}`, askId: `ask-${auditId}`, issueId: "issue-card", kind: "decision",
      effect: { key: OUTREACH_LOOSEN_EFFECT, params: { auditId } }, question: "Change?", options: ["Yes: apply it", "No: keep the current rule"],
      answer: text, answeredByUserId: by, answeredAt: new Date().toISOString(), returnAgentId: null,
    }, { companyId });
    return emit.mock.calls.find((call) => call[0] === ASK_EVENTS.effectResult)?.[2] as Record<string, unknown> | undefined;
  };

  it("S5: agents (agent key, run JWT) and an admin are refused on every change, and nothing is written", async () => {
    for (const actor of [ACTORS.agentKey, ACTORS.runJwt, ACTORS.admin]) {
      await expect(act("campaigns.outreach-rules-change", { country: "GB", regime: "consent_required" }, actor)).rejects.toThrow(/Only the company owner/);
      await expect(act("campaigns.outreach-rules-change", { country: "ZA", regime: "opt_out" }, actor)).rejects.toThrow(/Only the company owner/);
      await expect(act("campaigns.outreach-rules-change", { gate: "enforce" }, actor)).rejects.toThrow(/Only the company owner/);
      expect(await act("campaigns.preferences-save", { patch: { emailBasisGate: "enforce" } }, actor)).toMatchObject({ ok: false });
    }
    expect(await rules()).toEqual([]);
    expect(await audit()).toEqual([]);
    expect(loosenEvents()).toEqual([]);
    expect(await readEmailBasisGate(harness.ctx, A)).toBe("off");
    // Reading is open to a member; only the owner sees the editor as editable.
    expect(await act("campaigns.outreach-rules", {}, ACTORS.admin)).toMatchObject({ canEdit: false });
    expect(await act("campaigns.outreach-rules", {}, ACTORS.owner)).toMatchObject({ canEdit: true, gate: "off" });
  });

  it("S5: the owner's tightening applies at once with an audit row (a rule, and the gate up to enforce)", async () => {
    expect(await act("campaigns.outreach-rules-change", { country: "gb", regime: "consent_required" }, ACTORS.owner)).toMatchObject({ status: "applied", direction: "tighten" });
    expect(await rules()).toEqual([{ country: "GB", regime: "consent_required" }]);
    expect(await act("campaigns.outreach-rules-change", { gate: "enforce" }, ACTORS.owner)).toMatchObject({ status: "applied" });
    expect(await readEmailBasisGate(harness.ctx, A, { strict: true })).toBe("enforce");
    expect(await audit()).toMatchObject([
      { actor: OWNER, direction: "tighten", status: "applied", ask_ref: null, change: { kind: "rule", country: "GB", from: "corporate_only", to: "consent_required" } },
      { actor: OWNER, direction: "tighten", status: "applied", change: { kind: "gate", from: "off", to: "enforce" } },
    ]);
    expect(loosenEvents()).toEqual([]);
  });

  it("S5: the owner's loosening is stored pending with an ask and an audit row; a yes applies it", async () => {
    const out = await act<{ status: string; auditId: string }>("campaigns.outreach-rules-change", { country: "ZA", regime: "opt_out" }, ACTORS.owner);
    expect(out).toMatchObject({ status: "pending", direction: "loosen" });
    expect(await rules()).toEqual([]);
    const [row] = await audit();
    expect(row).toMatchObject({ id: out.auditId, actor: OWNER, direction: "loosen", status: "pending", ask_ref: `${OUTREACH_LOOSEN_EFFECT}:${out.auditId}`, change: { kind: "rule", country: "ZA", from: "consent_required", to: "opt_out" } });
    // The ask: one event the Cockpit turns into an owner card, in the shape the kit parses.
    const [event] = loosenEvents();
    expect(event!.companyId).toBe(A);
    expect(parseOutreachLoosenRequest(event!.payload)).toMatchObject({ companyId: A, auditId: out.auditId, kind: "rule", country: "ZA", from: "consent_required", to: "opt_out", requestedByUserId: OWNER });
    // Asking again reuses the open request (no second row).
    expect(await act("campaigns.outreach-rules-change", { country: "ZA", regime: "opt_out" }, ACTORS.owner)).toMatchObject({ auditId: out.auditId });
    expect(await audit()).toHaveLength(1);
    expect(await act("campaigns.outreach-rules", {}, ACTORS.owner)).toMatchObject({ pending: [{ id: out.auditId }] });

    const result = await answer(out.auditId, "yes");
    expect(result).toMatchObject({ status: "applied", verified: true, effectKey: OUTREACH_LOOSEN_EFFECT });
    expect(await rules()).toEqual([{ country: "ZA", regime: "opt_out" }]);
    expect((await audit())[0]).toMatchObject({ status: "applied", change: { decidedBy: OWNER } });
  });

  it("S5: a no declines it; an answer by someone who is not the owner, or a stale request, applies nothing", async () => {
    const opened = await act<{ auditId: string }>("campaigns.outreach-rules-change", { country: "FR", regime: "corporate_only" }, ACTORS.owner);
    expect(await answer(opened.auditId, "no")).toMatchObject({ status: "applied", detail: expect.stringMatching(/said no/) });
    expect((await audit())[0]).toMatchObject({ status: "declined" });
    expect(await rules()).toEqual([]);

    const gate = await act<{ auditId: string }>("campaigns.outreach-rules-change", { gate: "enforce" }, ACTORS.owner);
    expect(gate).toMatchObject({ status: "applied" });
    const down = await act<{ pending: { auditId: string } }>("campaigns.preferences-save", { patch: { emailBasisGate: "warn", timezone: "Africa/Lagos" } }, ACTORS.owner);
    expect(down).toMatchObject({ ok: true, pending: { auditId: expect.any(String) } });
    // The rest of the form saved; the gate did not move.
    expect(await readEmailBasisGate(harness.ctx, A, { strict: true })).toBe("enforce");
    expect(await answer(down.pending.auditId, "yes", ADMIN)).toMatchObject({ status: "refused" });
    expect(await readEmailBasisGate(harness.ctx, A, { strict: true })).toBe("enforce");

    // The starting point moved after the ask (IT was blocked when asked, now has another row): a yes applies nothing.
    const it2 = await act<{ auditId: string }>("campaigns.outreach-rules-change", { country: "IT", regime: "consent_required" }, ACTORS.owner);
    expect(it2).toMatchObject({ status: "pending" });
    await q(`INSERT INTO ${N}.outreach_rules (company_id, country, regime, updated_by) VALUES ($1, 'IT', 'corporate_only', 'someone') ON CONFLICT (company_id, country) DO UPDATE SET regime = 'corporate_only'`, [A]);
    expect(await answer(it2.auditId, "yes")).toMatchObject({ status: "refused", detail: expect.stringMatching(/changed after this was asked/) });
    expect((await audit()).find((r) => r.id === it2.auditId)).toMatchObject({ status: "stale" });
  });

  it("a role that cannot be read refuses the owner too (fail closed), on the change and on the answer", async () => {
    const opened = await act<{ auditId: string }>("campaigns.outreach-rules-change", { country: "ZA", regime: "opt_out" }, ACTORS.owner);
    const members = harness.ctx.access.members;
    const list = members.list;
    members.list = async () => { throw new Error("members down"); };
    try {
      await expect(act("campaigns.outreach-rules-change", { country: "GB", regime: "consent_required" }, ACTORS.owner)).rejects.toThrow(/verify/i);
      expect(await answer(opened.auditId, "yes")).toMatchObject({ status: "refused" });
    } finally {
      members.list = list;
    }
    expect(await rules()).toEqual([]);
  });

  it("DE, AT and CH cannot be opened", async () => {
    await expect(act("campaigns.outreach-rules-change", { country: "DE", regime: "opt_out" }, ACTORS.owner)).rejects.toThrow(/DE stays blocked/);
    expect(await audit()).toEqual([]);
  });

  it("two scopes: a change in one company leaves the other alone; its owner's answer does not reach the other", async () => {
    const out = await act<{ auditId: string }>("campaigns.outreach-rules-change", { country: "ZA", regime: "opt_out" }, ACTORS.owner);
    // OWNER is only an admin in B: refused there.
    await expect(act("campaigns.outreach-rules-change", { country: "GB", regime: "blocked" }, ACTORS.owner, B)).rejects.toThrow(/Only the company owner/);
    await act("campaigns.outreach-rules-change", { country: "GB", regime: "blocked" }, { type: "user", userId: "user-b-owner" }, B);
    expect(await rules(B)).toEqual([{ country: "GB", regime: "blocked" }]);
    expect(await rules(A)).toEqual([]);
    // A's request answered as if in B: no such request there.
    expect(await answer(out.auditId, "yes", "user-b-owner", B)).toMatchObject({ status: "refused", detail: expect.stringMatching(/no such loosening request/) });
    expect(await rules(A)).toEqual([]);
    expect(await audit(B)).toHaveLength(1);
    expect(await act("campaigns.outreach-rules", {}, { type: "user", userId: "user-b-owner" }, B)).toMatchObject({ pending: [] });
  });

  it("the hourly job announces a pending loosening again", async () => {
    const out = await act<{ auditId: string }>("campaigns.outreach-rules-change", { country: "ZA", regime: "opt_out" }, ACTORS.owner);
    emit.mockClear();
    await harness.runJob("setup-status");
    expect(loosenEvents().map((e) => (e.payload as { auditId: string }).auditId)).toEqual([out.auditId]);
  });

  describe("warn report (S6)", () => {
    const campaign = (id: string, extra: Partial<CampaignDraft> = {}): CampaignDraft => ({
      id, companyId: A, name: id, description: "", status: "active", fromName: "PiB", fromLocal: "hello", replyTo: null, audienceTags: [],
      startAt: null, endAt: null, approvalIssueId: null, winnerVariant: null, clientKind: null, clientRef: null, clientName: null,
      audienceMode: "tags", delivery: "email", ownerUserId: OWNER, ownerAgentId: null, ...extra,
    } as CampaignDraft);
    const contact = (id: string, country: string | null, basis: string | null) =>
      q(`INSERT INTO ${N}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at, country, entity_type, lawful_basis)
         VALUES ($1, $2, $1, ARRAY[$1 || '@firm.example']::text[], '{}', 'lead', '{}', '{}', now(), $3, 'company', $4)`, [id, A, country, basis]);
    const enroll = (campaignId: string, contactId: string) =>
      insertEnrollment(h.ctx, { id: `e-${campaignId}-${contactId}`, companyId: A, campaignId, contactId, status: "running", stepPosition: 1, variant: "a", nextDueAt: null, openIssueId: null });

    beforeEach(async () => {
      // GB company with a basis passes; ZA without consent, no country, and DE are left out under enforce.
      await contact("gb", "GB", "legitimate_interest");
      await contact("za", "ZA", null);
      await contact("nowhere", null, null);
      await contact("de", "DE", "legitimate_interest");
      await insertCampaign(h.ctx, campaign("cmp-run"));
      await insertCampaign(h.ctx, campaign("cmp-draft", { status: "draft" }));
      for (const id of ["gb", "za", "nowhere", "de"]) await enroll("cmp-run", id);
    });

    it("counts per running campaign under warn only; a failed read is null (unknown), never 0", async () => {
      const list = [campaign("cmp-run"), campaign("cmp-draft", { status: "draft" })];
      expect(await gateWarnReport(harness.ctx, A, list)).toEqual(new Map());
      await act("campaigns.outreach-rules-change", { gate: "warn" }, ACTORS.owner);
      expect(await gateWarnReport(harness.ctx, A, list)).toEqual(new Map([["cmp-run", 3]]));
      const failing = { ...harness.ctx, db: { ...h.ctx.db, query: async (sql: string, params?: unknown[]) => { if (sql.includes(".outreach_rules")) throw new Error("rules down"); return h.ctx.db.query(sql, params); } } } as typeof harness.ctx;
      expect(await gateWarnReport(failing, A, list)).toEqual(new Map([["cmp-run", null]]));
      // Another company's gate is its own: B is off, so no report there.
      expect(await gateWarnReport(harness.ctx, B, [campaign("cmp-run", { companyId: B })])).toEqual(new Map());
    });

    it("the page's Needs attention line carries the count", async () => {
      await act("campaigns.outreach-rules-change", { gate: "warn" }, ACTORS.owner);
      const page = await act<{ campaigns: Array<{ id: string; state: CampaignState }> }>("campaigns.load", {}, ACTORS.owner);
      const run = page.campaigns.find((c) => c.id === "cmp-run")!;
      expect(run.state.attention).toContain("Email gate on warn: enforce would leave out 3 people of 4 still in it.");
      expect(page.campaigns.find((c) => c.id === "cmp-draft")!.state.attention ?? "").not.toContain("Email gate");
    });
  });
});

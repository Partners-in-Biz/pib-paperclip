/**
 * W1-10 (PAR-20834, S5): a looser outreach rule asked for on the Campaigns page becomes one owner card in the
 * Cockpit, carrying the internal effect that applies it on a yes. Real Postgres for the asks, the fake host for issues.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OUTREACH_LOOSEN_EFFECT, OUTREACH_LOOSEN_EVENT, PIB_PLUGINS, pluginEvent } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "../src/namespace.js";
import { saveTeam } from "../src/roles.js";
import { loosenOriginId } from "../src/outreach-loosen.js";
import { COMPANY, embeddedAvailable } from "./helpers/pg.js";
import { startWorlds, type Hybrid } from "./helpers/hybrid.js";

const available = await embeddedAvailable();
const d = available ? describe : describe.skip;

describe("CI runs this file", () => {
  it.runIf(Boolean(process.env.COCKPIT_REQUIRE_PG))("has embedded Postgres when it is required", () => expect(available).toBe(true));
});

const A = COMPANY;
const OP = "aaaaaaaa-0000-4000-8000-0000000000a1";
const OWNER = "user-owner";
const NOW = "2026-12-18T08:00:00.000Z";
const EVENT = pluginEvent(PIB_PLUGINS.campaigns, OUTREACH_LOOSEN_EVENT);
const AUDIT = "oa_0123456789abcdef01234567";
const request = (extra: Record<string, unknown> = {}) => ({ companyId: A, auditId: AUDIT, kind: "rule", country: "ZA", from: "consent_required", to: "opt_out", requestedByUserId: OWNER, requestedAt: NOW, ...extra });

d("outreach loosening card (Postgres)", () => {
  let worlds: Awaited<ReturnType<typeof startWorlds>>;
  beforeAll(async () => {
    worlds = await startWorlds();
  }, 120_000);
  afterAll(async () => {
    await worlds?.stop();
  });

  async function make(owner: string | null = OWNER) {
    const w = await worlds.make({ savedConfigs: { [A]: {} }, prefixes: { [A]: "PAR" }, agents: [{ id: OP, companyId: A, name: "PiB", status: "active", role: "general" }] }, NOW);
    await saveTeam(w.env, A, { operatorAgentId: OP, ownerUserId: owner }, null);
    return w;
  }
  const send = (w: Hybrid, payload: Record<string, unknown>, companyId = A) => w.fire(EVENT, { companyId, payload: payload as never });
  const rows = async (w: Hybrid) => (await w.client.query(`SELECT * FROM ${NAMESPACE}.asks WHERE company_id = $1 ORDER BY asked_at, id`, [A])).rows as Array<Record<string, unknown>>;
  const cards = (w: Hybrid) => [...w.issues.values()].filter((i) => i.originId === loosenOriginId(AUDIT));

  it("one decision card for the owner with the internal effect; re-sends and concurrent sends add none", async () => {
    const w = await make();
    await Promise.all([1, 2, 3].map(() => send(w, request())));
    await send(w, request());
    expect(cards(w)).toHaveLength(1);
    expect(cards(w)[0]).toMatchObject({ status: "in_review", assigneeUserId: OWNER });
    const all = await rows(w);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ kind: "decision", source: "cockpit", status: "open", effect: { key: OUTREACH_LOOSEN_EFFECT, params: { auditId: AUDIT } } });
    expect(all[0]!.question).toBe('Change the email rule for ZA from "only with recorded consent" to "anyone until they opt out"?');
    // A closed card is not opened again by the hourly re-announce.
    await w.client.query(`UPDATE ${NAMESPACE}.asks SET status = 'cancelled' WHERE id = $1`, [all[0]!.id]);
    await send(w, request());
    expect(await rows(w)).toHaveLength(1);
  });

  it("the gate request reads as a gate; malformed or another company's payloads open nothing", async () => {
    const w = await make();
    await send(w, request({ kind: "gate", country: undefined, from: "enforce", to: "warn" }));
    expect((await rows(w))[0]!.question).toBe("Change the email gate from enforce to warn?");
    const before = (await rows(w)).length;
    await send(w, request({ auditId: "oa_ffffffffffffffffffffffff", companyId: "other-company" }));
    await send(w, request({ auditId: "oa_eeeeeeeeeeeeeeeeeeeeeeee", to: "everyone <script>" }));
    await send(w, request({ auditId: "not-an-id" }));
    expect(await rows(w)).toHaveLength(before);
  });

  it("an agent cannot ask the owner for this effect itself", async () => {
    const w = await make();
    const issue = await w.ctx.issues.create({ companyId: A, title: "Some work", description: "", status: "in_progress", assigneeAgentId: OP } as never);
    const run = { agentId: OP, runId: "r1", companyId: A, projectId: "" };
    const refused = (await w.tools.get("ask-owner")!({ issueId: issue.id, question: "Loosen ZA?", why: "x", kind: "decision", links: [{ label: "Issue", href: `/PAR/issues/${issue.identifier}` }], effect: { key: OUTREACH_LOOSEN_EFFECT, params: { auditId: AUDIT } } }, run)) as { error?: string };
    expect(refused.error).toContain("is not an effect an agent may ask for");
  });
});

/**
 * `gemini-write` and `studio-write` through the harness and the real worker (PAR-16134 AC3, AC5): people who may
 * generate write; agents are refused on the page action and use the tool; viewers and a restricted member writing for
 * a client are refused before any row. Fake provider on (`PIB_STUDIO_FAKE_PROVIDER=1`), so no key and no fetch.
 * The fake `ctx.db` answers the cap reads with an open cap and records writes. Postgres behaviour is in gemini-write.pg.spec.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { accessCompanyScope, accessGrantScope, MEMBER_RESTRICTED } from "@partnersinbiz/pib-plugin-kit";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";

const CO = "c3600000-0000-4000-8000-000000000001";
const OWNER = "c3600000-0000-4000-8000-000000000011";
const VIEWER = "c3600000-0000-4000-8000-000000000014";
const RESTRICTED = "c3600000-0000-4000-8000-000000000015";
const AGENT = "c3600000-0000-4000-8000-000000000021";
const CLIENT = "c3600000-0000-4000-8000-0000000000ca";

beforeAll(() => {
  process.env.PIB_STUDIO_FAKE_PROVIDER = "1";
});
afterAll(() => {
  delete process.env.PIB_STUDIO_FAKE_PROVIDER;
});

async function studio() {
  const at = new Date().toISOString();
  const member = (userId: string, role: string) => ({ id: `m-${userId}`, companyId: CO, principalType: "user" as const, principalId: userId, status: "active" as const, membershipRole: role, grants: [], createdAt: at, updatedAt: at });
  const harness = createTestHarness({ manifest, config: { r2: { accountId: "acct", bucket: "pib-private", accessKeyId: "AK", secretAccessKey: { type: "secret_ref", secretId: "sec-1" } } } });
  harness.seed({ accessMembers: [member(OWNER, "owner"), member(VIEWER, "viewer"), member(RESTRICTED, "member")] });
  const writes: Array<{ sql: string; params: unknown[] }> = [];
  const db = harness.ctx.db as { namespace: string; query: (sql: string, params?: unknown[]) => Promise<unknown[]>; execute: (sql: string, params?: unknown[]) => Promise<{ rowCount: number }> };
  db.namespace = "plugin_studio_test";
  db.query = async (sql) => {
    if (/FROM \S+\.credit_limits/.test(sql)) return [{ scope_key: "company", monthly_credits: 100, updated_by: OWNER, updated_at: at }];
    if (/FROM \S+\.crm_companies WHERE company_id = \$1 AND id = \$2/.test(sql)) return [{ id: CLIENT, name: "Acme", domain: null, lifecycle: null }];
    if (/FROM \S+\.(credit_ledger|generations)/.test(sql) || /FROM public\.heartbeat_runs/.test(sql)) return [];
    throw new Error(`unexpected SQL in the fake: ${sql}`);
  };
  db.execute = async (sql, params = []) => {
    writes.push({ sql, params });
    return { rowCount: 1 };
  };
  await plugin.definition.setup(harness.ctx);
  await harness.ctx.state.set(accessCompanyScope(CO), { mode: "off", rev: 1, userIds: [], receivedAt: new Date().toISOString() });
  // He holds a full grant, so Studio's own client rule is what refuses him (as in board-clients.spec.ts).
  await harness.ctx.state.set(accessGrantScope(CO, RESTRICTED), { preset: "fullAccess", allow: [], deny: [], linkedCompanyIds: [], scopeOverrides: {} });
  const as = (userId: string, restricted = false) => ({ companyId: CO, actor: { type: "user" as const, userId, onBehalfOfUserId: userId, onBehalfOfRestricted: restricted } });
  const genWrites = () => writes.filter((w) => /generations|credit_ledger/.test(w.sql));
  return { harness, as, genWrites };
}

const refused = (code: string) => expect.objectContaining({ ok: false, refused: true, code });
const PAIRED = { task: "paired_prompts", brief: "Iced coffee for students" };

describe("gemini-write page action (AC3, AC5)", () => {
  it("an owner gets a validated json block; one synthesizing row and one 0.4 reserve are written", async () => {
    const { harness, as, genWrites } = await studio();
    const out = (await harness.performAction("gemini-write", PAIRED, as(OWNER))) as Record<string, unknown>;
    expect(out).toMatchObject({ task: "paired_prompts", creditsCharged: 0.4 });
    expect(String(out.text)).toMatch(/^```json\n/);
    const sql = genWrites().map((w) => w.sql.replace(/\s+/g, " "));
    expect(sql.filter((s) => /^INSERT INTO \S+\.generations/.test(s) && s.includes("'synthesizing'"))).toHaveLength(1);
    expect(genWrites().find((w) => /credit_ledger/.test(w.sql))?.params).toEqual(expect.arrayContaining(["reserve", 0.4]));
    expect(sql.some((s) => /SET status = 'succeeded', asset_id = NULL/.test(s))).toBe(true);
  });

  it("a script for the voiceover dialog", async () => {
    const { harness, as } = await studio();
    expect(await harness.performAction("gemini-write", { task: "script", brief: "Spring sale", seconds: 15 }, as(OWNER))).toMatchObject({ task: "script", text: "Fake Gemini answer." });
  });

  it("agents are refused by the real worker with the person-only text; nothing is written", async () => {
    const { harness, genWrites } = await studio();
    const agent = { companyId: CO, actor: { type: "agent" as const, userId: null, agentId: AGENT, runId: "run-1" } };
    expect(await harness.performAction("gemini-write", PAIRED, agent)).toEqual(expect.objectContaining({ ok: false, refused: true, code: "forbidden", message: "Agents use the studio tools, not the Studio page." }));
    expect(genWrites()).toEqual([]);
  });

  it("a viewer, a restricted member writing for a client, a long brief and a bad task are refused before any row", async () => {
    const { harness, as, genWrites } = await studio();
    expect(await harness.performAction("gemini-write", PAIRED, as(VIEWER))).toEqual(refused("forbidden"));
    expect(await harness.performAction("gemini-write", { ...PAIRED, client: `company:${CLIENT}` }, as(RESTRICTED, true))).toEqual(refused(MEMBER_RESTRICTED));
    expect(await harness.performAction("gemini-write", { ...PAIRED, brief: "b".repeat(4001) }, as(OWNER))).toEqual(refused("brief_too_long"));
    expect(await harness.performAction("gemini-write", { ...PAIRED, task: "poem" }, as(OWNER))).toEqual(refused("bad_request"));
    expect(genWrites()).toEqual([]);
    // Own work is open to him.
    expect(await harness.performAction("gemini-write", PAIRED, as(RESTRICTED, true))).toMatchObject({ task: "paired_prompts" });
  });
});

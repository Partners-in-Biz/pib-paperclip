/**
 * The migration 003 rollback (W2-05, PAR-21470 17.12 item 4) on a real Postgres, in the reverse direction: the real 0.11.1
 * code (read from git at the 0.11.1 commit) runs against the 003 schema seeded with null-email rows and breaks, then
 * `prospecting.prepare-rollback` (through the real worker and its access guard) exports and deletes those rows, and
 * the same 0.11.1 code passes.
 *
 * What 0.11.1 does on null-email rows (the documented failures):
 * - tranche snapshot (`trancheHash`): throws a TypeError (`email.toLowerCase()` on null). Campaigns cannot approve or launch.
 * - purge job (`purgeCandidates`): throws a TypeError (`tombstoneHash(null)`). The daily purge stops for every company.
 * - leads list: does not throw, but hands `email: null` to the Campaigns Leads tab, whose type says a string.
 * - `export-person-data`: does not throw, but misses the person row with no email (an incomplete DSAR answer).
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { rollbackKey, ROLLBACK_PERSON_ONLY } from "../src/rollback.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

/** The last commit of Prospecting 0.11.1 (PAR-21287, #1852). CI checks out the full history (fetch-depth 0). */
const V0111 = "5eec88ea0e5e1e77d09319fb57f72dc076d2bd59";
const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO = join(PLUGIN_ROOT, "../../..");
const NS = "plugin_prospecting_8ed884ee55";
const CO = "co-1";

const available = await embeddedAvailable();
let pg: PgHarness;
let harness: TestHarness;
// Inside the plugin (so bare imports resolve to its node_modules); `tmp-*` is git-ignored.
const oldDir = join(PLUGIN_ROOT, `tmp-v0111-${randomUUID().slice(0, 8)}`);

type OldTranche = typeof import("../src/tranche.js");
type OldRetention = typeof import("../src/retention.js");
type OldLeads = typeof import("../src/leads.js");
let old: { tranche: OldTranche; retention: OldRetention; leads: OldLeads };

/** Writes the 0.11.1 `src/` tree from git and imports the read paths from it. */
async function loadOld(): Promise<typeof old> {
  const prefix = "packages/plugins/plugin-prospecting/src/";
  const files = execFileSync("git", ["-C", REPO, "ls-tree", "-r", "--name-only", V0111, prefix], { encoding: "utf8" }).split("\n").filter(Boolean);
  for (const file of files) {
    const target = join(oldDir, "src", file.slice(prefix.length));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, execFileSync("git", ["-C", REPO, "show", `${V0111}:${file}`]));
  }
  const version = execFileSync("git", ["-C", REPO, "show", `${V0111}:${prefix}namespace.ts`], { encoding: "utf8" });
  expect(version).toContain('PLUGIN_VERSION = "0.11.1"');
  const load = async <T>(name: string) => (await import(/* @vite-ignore */ pathToFileURL(join(oldDir, "src", name)).href)) as T;
  return { tranche: await load<OldTranche>("tranche.ts"), retention: await load<OldRetention>("retention.ts"), leads: await load<OldLeads>("leads.ts") };
}

beforeAll(async () => {
  if (!available) return;
  pg = await startPg();
  old = await loadOld();
  harness = createTestHarness({ manifest });
  (harness.ctx as unknown as { db: unknown }).db = pg.ctx.db;
  await plugin.definition.setup(harness.ctx as PluginContext);
}, 180_000);
afterAll(async () => {
  rmSync(oldDir, { recursive: true, force: true });
  if (available) await pg?.stop();
});

const icpId = "icp-1";
async function seedDatabase() {
  await pg.client.query(`INSERT INTO ${NS}.icps (id, company_id, name, created_by, markets) VALUES ($1, $2, 'Pilot', 'u', '["GB"]'::jsonb)`, [icpId, CO]);
  await pg.client.query(`INSERT INTO ${NS}.source_runs (id, company_id, icp_id, adapter, status) VALUES ('run-native', $1, $2, 'native:site', 'done'), ('run-csv', $1, $2, 'csv', 'done')`, [CO, icpId]);
  const insert = (id: string, email: string | null, name: string, status: string, runId: string | null, createdAt = "now()") => pg.client.query(
    `INSERT INTO ${NS}.candidates (id, company_id, icp_id, run_id, person_name, email, org_domain, country, entity_type, basis_proposed, status, excluded_reason, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'smile.test', 'GB', 'company', 'legitimate_interest', $7, $8, ${createdAt})`,
    [id, CO, icpId, runId, name, email, status, status === "excluded" ? "unfiltered" : null],
  );
  await insert("c-mail", "ann@smile.test", "Ann Smith", "accepted", "run-csv");
  await insert("c-scored", "dee@smile.test", "Dee", "scored", "run-native");
  await insert("n-accepted", null, "Bob Jones", "accepted", "run-native");
  await insert("n-scored", null, "Ann Smith", "scored", "run-native");
  await insert("n-old", null, "Cy Lee", "excluded", "run-native", "now() - interval '40 days'");
  // The same 003 rows, in another company: a rollback in co-1 never touches them.
  await pg.client.query(`INSERT INTO ${NS}.icps (id, company_id, name, created_by) VALUES ('icp-2', 'co-2', 'Other', 'u')`);
  await pg.client.query(`INSERT INTO ${NS}.candidates (id, company_id, icp_id, person_name, email, org_domain) VALUES ('other-n', 'co-2', 'icp-2', 'Eve', NULL, 'smile.test')`);
}

const asUser = { companyId: CO, actor: { type: "user" as const, userId: "owner-1" } };
const asAgent = { companyId: CO, actor: { type: "agent" as const, agentId: "agent-1", userId: null } };
type Answer = { ok: boolean; error?: string; candidates?: Array<{ id: string }>; runs?: Array<{ id: string }>; confirmKey?: string | null; deleted?: { candidates: number; runs: number } | null; more?: boolean };
const action = (params: Record<string, unknown>, ctx: unknown = asUser) => harness.performAction("prospecting.prepare-rollback", params, ctx as never) as Promise<Answer>;
const ids = async (sql: string) => ((await pg.client.query(sql)).rows as Array<{ id: string }>).map((r) => r.id).sort();

describe.skipIf(!available)("prepare-rollback, reverse direction against the real 0.11.1 code", () => {
  it("0.11.1 breaks on null-email rows, prepare-rollback exports then deletes them, and 0.11.1 then passes", async () => {
    await seedDatabase();
    const ctx = pg.ctx as never;

    // 1. The documented failures of 0.11.1 on the seeded 003 database.
    await expect(old.tranche.trancheSnapshot(ctx, CO, icpId)).rejects.toThrow(TypeError);
    await expect(old.retention.purgeCandidates(ctx, { companyId: CO })).rejects.toThrow(TypeError);
    const leads = await old.leads.listLeads(ctx, CO, { icpId, status: "scored" });
    expect(leads.leads.map((l) => l.email)).toContain(null);
    const dsar = await old.retention.exportPersonData(ctx, CO, { email: "ann@smile.test" });
    // Ann Smith also has a pool row with no email (n-scored): 0.11.1 cannot find it.
    expect((dsar.data.candidates as Array<{ id: string }>).map((c) => c.id)).toEqual(["c-mail"]);

    // 2. Refused for an agent, before any read or write.
    expect(await action({}, asAgent)).toEqual({ ok: false, error: ROLLBACK_PERSON_ONLY });

    // 3. Export first: nothing changes, the caller gets the rows and a key.
    const exported = await action({});
    expect(exported.ok).toBe(true);
    expect(exported.candidates!.map((c) => c.id).sort()).toEqual(["n-accepted", "n-old", "n-scored"]);
    expect(exported.runs!.map((r) => r.id)).toEqual(["run-native"]);
    expect(exported.candidates![0]).toHaveProperty("person_name");
    expect(exported).toMatchObject({ deleted: null, more: false, confirmKey: rollbackKey({ candidates: exported.candidates!, runs: exported.runs! }) });
    expect(await ids(`SELECT id FROM ${NS}.candidates WHERE email IS NULL`)).toEqual(["n-accepted", "n-old", "n-scored", "other-n"]);

    // 4. A wrong key (or a changed batch) deletes nothing.
    expect(await action({ confirmKey: "0".repeat(64) })).toMatchObject({ ok: false, error: expect.stringMatching(/changed since your export/) });
    expect(await ids(`SELECT id FROM ${NS}.candidates WHERE email IS NULL`)).toHaveLength(4);

    // 5. Confirm: exactly the exported rows go; this company only; the candidate from the native run keeps its row.
    expect(await action({ confirmKey: exported.confirmKey })).toMatchObject({ ok: true, deleted: { candidates: 3, runs: 1 }, more: false });
    expect(await ids(`SELECT id FROM ${NS}.candidates WHERE email IS NULL`)).toEqual(["other-n"]);
    expect(await ids(`SELECT id FROM ${NS}.source_runs`)).toEqual(["run-csv"]);
    expect((await pg.client.query(`SELECT run_id FROM ${NS}.candidates WHERE id = 'c-scored'`)).rows).toEqual([{ run_id: null }]);
    expect(await action({})).toMatchObject({ ok: true, candidates: [], runs: [], confirmKey: null, more: false });

    // 6. The same 0.11.1 read paths now pass.
    const snapshot = (await old.tranche.trancheSnapshot(ctx, CO, icpId))!;
    expect(snapshot.tranche.count).toBe(1);
    await expect(old.retention.purgeCandidates(ctx, { companyId: CO })).resolves.toMatchObject({ dryRun: false });
    expect((await old.leads.listLeads(ctx, CO, { icpId, status: "scored" })).leads.map((l) => l.email)).toEqual(["dee@smile.test"]);
    expect((await old.retention.exportPersonData(ctx, CO, { email: "ann@smile.test" })).counts.candidates).toBe(1);
  });
});

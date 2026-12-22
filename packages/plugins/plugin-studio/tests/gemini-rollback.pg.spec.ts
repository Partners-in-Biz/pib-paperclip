/**
 * `scripts/rollback-gemini.sql` on a real Postgres (PAR-16129, plan PAR-16114 T1 AC8, Risks "Rollback").
 * The script runs through the real `psql` when it is installed (variable, guard and transaction exactly as the
 * runbook runs it); otherwise its SQL runs with the schema filled in, and the psql-only test is skipped.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, PLUGIN_ROOT, startPg, type Pg } from "./helpers/pg.js";

const SCRIPT = join(PLUGIN_ROOT, "scripts", "rollback-gemini.sql");
const CO = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PERIOD = "2026-12";

const available = await embeddedAvailable();
const hasPsql = spawnSync("psql", ["--version"]).status === 0;
let pg: Pg;

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});

function psqlEnv(): NodeJS.ProcessEnv {
  const c = pg.client as unknown as { host: string; port: number; user: string; password: string; database: string };
  return { ...process.env, PGHOST: c.host, PGPORT: String(c.port), PGUSER: c.user, PGPASSWORD: c.password, PGDATABASE: c.database };
}

/** Runs the committed script as the runbook does. Returns psql's output ("" for the fallback). */
async function runScript(): Promise<string> {
  if (hasPsql) return execFileSync("psql", ["-X", "-v", `schema=${NAMESPACE}`, "-f", SCRIPT], { env: psqlEnv(), encoding: "utf8" });
  const sql = readFileSync(SCRIPT, "utf8")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("\\"))
    .join("\n")
    .replaceAll(':"schema"', NAMESPACE);
  await pg.client.query(sql);
  return "";
}

const ids = {
  queuedReserve: "g-queued-reserve",
  queuedNoReserve: "g-queued-no-reserve",
  submitting: "g-submitting",
  submitted: "g-submitted",
  storing: "g-storing",
  synthesizing: "g-synthesizing",
  succeededText: "g-succeeded-text",
  succeededMedia: "g-succeeded-media",
  failedGemini: "g-failed",
  higgsfieldOpen: "h-queued",
};

async function seedRow(id: string, provider: string, status: string, extra: { company?: string; asset?: string | null; outputUrl?: string | null; jobId?: string | null; errorCode?: string | null } = {}) {
  await pg.client.query(
    `INSERT INTO ${NAMESPACE}.generations (id, group_id, company_id, provider, model, prompt, period, estimated_credits, status, asset_id, output_url, provider_job_id, error_code, updated_at)
     VALUES ($1, $1, $2, $3, 'm', 'p', $4, 1, $5, $6, $7, $8, $9, '2026-12-01T00:00:00Z')`,
    [id, extra.company ?? CO, provider, PERIOD, status, extra.asset ?? null, extra.outputUrl ?? null, extra.jobId ?? null, extra.errorCode ?? null],
  );
}
async function seedLedger(id: string, kind: string, credits: number, company = CO) {
  await pg.client.query(`INSERT INTO ${NAMESPACE}.credit_ledger (generation_id, kind, company_id, client_kind, client_ref, period, credits) VALUES ($1, $2, $3, 'company', 'company:c1', $4, $5)`, [id, kind, company, PERIOD, credits]);
}

async function seed() {
  await seedRow(ids.queuedReserve, "gemini", "queued");
  await seedLedger(ids.queuedReserve, "reserve", 2.5);
  await seedRow(ids.queuedNoReserve, "gemini", "queued", { company: OTHER });
  await seedRow(ids.submitting, "gemini", "submitting");
  await seedLedger(ids.submitting, "reserve", 1);
  await seedRow(ids.submitted, "gemini", "submitted", { outputUrl: "gemini:interaction/x", jobId: "x" });
  await seedLedger(ids.submitted, "reserve", 1.5);
  await seedRow(ids.storing, "gemini", "storing", { company: OTHER });
  await seedLedger(ids.storing, "reserve", 0.75, OTHER);
  await seedRow(ids.synthesizing, "gemini", "synthesizing");
  await seedLedger(ids.synthesizing, "reserve", 0.4);
  await seedRow(ids.succeededText, "gemini", "succeeded", { asset: null });
  await seedLedger(ids.succeededText, "reserve", 0.4);
  await seedLedger(ids.succeededText, "adjust", 0.05);
  await seedRow(ids.succeededMedia, "gemini", "succeeded", { asset: "asset-1", outputUrl: "gemini:interaction/y", jobId: "y" });
  await seedLedger(ids.succeededMedia, "reserve", 0.5376);
  await seedRow(ids.failedGemini, "gemini", "failed", { errorCode: "unknown_submission" });
  await seedLedger(ids.failedGemini, "reserve", 2);
  await seedRow(ids.higgsfieldOpen, "higgsfield", "queued");
  await seedLedger(ids.higgsfieldOpen, "reserve", 3);
}

type GenRow = { id: string; status: string; error_code: string | null; error_message: string | null; asset_id: string | null; output_url: string | null; finished_at: string | null; updated_at: string };
type LedgerRow = { generation_id: string; kind: string; company_id: string; client_kind: string | null; client_ref: string | null; period: string; credits: number };

async function snapshot() {
  const gens = (await pg.client.query(`SELECT id, status, error_code, error_message, asset_id, output_url, finished_at::text, updated_at::text FROM ${NAMESPACE}.generations ORDER BY id`)).rows as GenRow[];
  const ledger = ((await pg.client.query(`SELECT generation_id, kind, company_id, client_kind, client_ref, period, credits FROM ${NAMESPACE}.credit_ledger ORDER BY generation_id, kind`)).rows as LedgerRow[]).map((l) => ({ ...l, credits: Number(l.credits) }));
  return { gens: Object.fromEntries(gens.map((g) => [g.id, g])), ledger };
}
const ledgerOf = (ledger: LedgerRow[], id: string) => ledger.filter((l) => l.generation_id === id).map((l) => [l.kind, l.credits]);
async function geminiSum(): Promise<number> {
  const res = await pg.client.query(`SELECT COALESCE(SUM(l.credits), 0) AS s FROM ${NAMESPACE}.credit_ledger l JOIN ${NAMESPACE}.generations g ON g.id = l.generation_id WHERE g.provider = 'gemini'`);
  return Number((res.rows[0] as { s: string }).s);
}

describe.skipIf(!available)(`rollback-gemini.sql (${hasPsql ? "real psql" : "SQL only, psql missing"})`, () => {
  beforeEach(async () => {
    await pg.reset();
  });

  it("fails open Gemini rows, refunds only never-sent reserves, leaves the rest, and is a no-op the second time", async () => {
    await seed();
    const before = await snapshot();
    expect(await geminiSum()).toBe(9.1376);

    await runScript();
    const after = await snapshot();

    // queued with a reserve: failed, one refund of minus the reserve, same company and client.
    expect(after.gens[ids.queuedReserve]).toMatchObject({ status: "failed", error_code: "rolled_back", error_message: expect.stringContaining("returned") });
    expect(after.gens[ids.queuedReserve]!.finished_at).not.toBeNull();
    expect(ledgerOf(after.ledger, ids.queuedReserve)).toEqual([["refund", -2.5], ["reserve", 2.5]]);
    expect(after.ledger.find((l) => l.generation_id === ids.queuedReserve && l.kind === "refund")).toMatchObject({ company_id: CO, client_kind: "company", client_ref: "company:c1", period: PERIOD });
    // queued without a reserve: failed, no ledger row.
    expect(after.gens[ids.queuedNoReserve]).toMatchObject({ status: "failed", error_code: "rolled_back" });
    expect(ledgerOf(after.ledger, ids.queuedNoReserve)).toEqual([]);
    // In flight (may have been charged): failed, reserve kept, no new ledger row.
    for (const id of [ids.submitting, ids.submitted, ids.storing, ids.synthesizing]) {
      expect(after.gens[id]).toMatchObject({ status: "failed", error_code: "rolled_back", error_message: expect.stringContaining("may have been charged") });
      expect(ledgerOf(after.ledger, id)).toEqual(ledgerOf(before.ledger, id));
      expect(ledgerOf(after.ledger, id).map(([kind]) => kind)).toEqual(["reserve"]);
    }
    expect(after.gens[ids.submitted]!.output_url).toBe("gemini:interaction/x");
    // Settled Gemini rows and the Higgsfield row: untouched, row and ledger.
    for (const id of [ids.succeededText, ids.succeededMedia, ids.failedGemini, ids.higgsfieldOpen]) {
      expect(after.gens[id]).toEqual(before.gens[id]);
      expect(ledgerOf(after.ledger, id)).toEqual(ledgerOf(before.ledger, id));
    }
    expect(after.gens[ids.succeededText]).toMatchObject({ status: "succeeded", asset_id: null });
    expect(after.gens[ids.higgsfieldOpen]).toMatchObject({ status: "queued", error_code: null });
    // Ledger: exactly one new row, and the Gemini sum drops by the one refunded reserve.
    expect(after.ledger).toHaveLength(before.ledger.length + 1);
    expect(await geminiSum()).toBe(6.6376);

    await runScript();
    expect(await snapshot()).toEqual(after);
    expect(await geminiSum()).toBe(6.6376);
  });

  it.skipIf(!hasPsql)("psql without -v schema stops at the guard and changes nothing", async () => {
    await seed();
    const before = await snapshot();
    const out = spawnSync("psql", ["-X", "-f", SCRIPT], { env: psqlEnv(), encoding: "utf8" });
    expect(`${out.stdout}${out.stderr}`).toContain("Set the schema");
    expect(await snapshot()).toEqual(before);
  });
});

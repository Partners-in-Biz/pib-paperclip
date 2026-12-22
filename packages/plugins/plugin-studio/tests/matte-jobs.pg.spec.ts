/** Matte job carrier (PAR-10126 D5b T11) against real Postgres: insert, caps, claim, guarded writes, recovery, failure policy, cancel. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { currentPeriod } from "../src/ledger.js";
import type { RunResult } from "../src/video-edit/ffmpeg.js";
import {
  cancelMatte,
  claimMatte,
  claimNextMatte,
  failMatte,
  failureFromRun,
  FINE_NOT_SET_UP,
  heartbeatMatte,
  recoverMattes,
  requestMatte,
  succeedMatte,
  TOO_LONG,
} from "../src/video-edit/matte-jobs.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

// MODNet sits outside the repo (PAR-15819): whether it is in place is the test's choice.
const fine = vi.hoisted(() => ({ on: false }));
vi.mock("../src/providers/registry.js", async (orig) => ({ ...(await orig<typeof import("../src/providers/registry.js")>()), fineModelReady: () => fine.on }));

const CO = "11111111-1111-4111-8111-111111111111";
const CO2 = "22222222-2222-4222-8222-222222222222";
const VIDEO = "video-1";
const SOUND = "sound-1";
const available = await embeddedAvailable();
let pg: Pg;
let proc: string;

beforeAll(async () => {
  if (available) pg = await startPg();
  proc = mkdtempSync(join(tmpdir(), "matte-proc-"));
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
  if (proc) rmSync(proc, { recursive: true, force: true });
});

const run = (over: Partial<RunResult>): RunResult => ({ outcome: "nonzero", exitCode: null, signal: null, stderrTail: "", stdout: "", durationMs: 1, ...over });

describe("failureFromRun", () => {
  it("names timeout and rlimit as too long, maps runner exits, and passes ok", () => {
    expect(failureFromRun(run({ outcome: "ok", exitCode: 0 }))).toBeNull();
    expect(failureFromRun(run({ outcome: "timeout" }))).toMatchObject({ code: "timeout", message: TOO_LONG });
    expect(failureFromRun(run({ outcome: "rlimit" }))).toMatchObject({ code: "rlimit", message: TOO_LONG });
    expect(failureFromRun(run({ exitCode: 4 }))).toMatchObject({ code: "model_missing" });
    expect(failureFromRun(run({ exitCode: 6 }))).toMatchObject({ code: "bad_input" });
    expect(failureFromRun(run({ exitCode: 9 }))).toMatchObject({ code: "runner_failed" });
  });
});

describe.skipIf(!available)("matte jobs against real Postgres", () => {
  const T = (name: string) => `${pg.db.namespace}.${name}`;
  let settings: Record<string, unknown> = {};
  const ctx = { db: undefined as unknown, config: { get: async () => settings }, logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } } as unknown as PluginContext;
  type GenRow = Record<string, unknown> & { status: string; params: Record<string, unknown> & { run?: unknown } };
  const rows = async (sql: string, params: unknown[] = []) => (await pg.db.query(sql, params)) as GenRow[];
  const row = async (id: string) => (await rows(`SELECT * FROM ${T("generations")} WHERE id = $1`, [id]))[0]!;
  const stale = (id: string) => pg.client.query(`UPDATE ${T("generations")} SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [id]);

  async function edit(id: string, company = CO, client: { kind: string; ref: string; name: string } | null = null) {
    const doc = {
      tracks: [
        { id: "v", kind: "video", clips: [{ id: "c1", assetId: VIDEO, version: 1, start: 0, in: 2, out: 6 }] },
        { id: "a", kind: "audio", clips: [{ id: "s1", assetId: SOUND, version: 1, start: 0, in: 0, out: 3 }] },
      ],
    };
    await pg.client.query(
      `INSERT INTO ${T("video_edits")} (id, company_id, client_kind, client_ref, client_name, project_id, title, doc) VALUES ($1, $2, $3, $4, $5, $6, 'Spring ad', $7)`,
      [id, company, client?.kind ?? null, client?.ref ?? null, client?.name ?? null, client ? "project-acme" : null, JSON.stringify(doc)],
    );
    return id;
  }

  beforeEach(async () => {
    settings = {};
    fine.on = false;
    await pg.reset();
    (ctx as { db: unknown }).db = pg.db;
    for (const company of [CO, CO2]) {
      for (const [id, kind, name] of [[VIDEO, "video", "Talking head"], [SOUND, "audio", "Jingle"]]) {
        await pg.client.query(`INSERT INTO ${T("assets")} (id, company_id, name, kind, status, source) VALUES ($1, $2, $3, $4, 'draft', 'upload') ON CONFLICT DO NOTHING`, [company === CO ? id : `${id}-b`, company, name, kind]);
      }
    }
    await edit("e1");
  });

  const ask = (runId: string | null, editId = "e1", company = CO) => requestMatte(ctx, company, { editId, clipId: "c1" }, { agentId: "agent-1", runId, issueId: "issue-1" });

  it("inserts one local 0-credit matte_queued row with the edit's scope and the actor, and no ledger row", async () => {
    await edit("e-acme", CO, { kind: "company", ref: "acme", name: "Acme Ltd" });
    const out = await requestMatte(ctx, CO, { editId: "e-acme", clipId: "c1" }, { agentId: "agent-1", runId: "run-1", issueId: "issue-1", userId: "user-1" });
    expect(out.status).toBe("matte_queued");
    const r = await row(out.generationId);
    expect(r).toMatchObject({
      group_id: out.generationId, company_id: CO, client_kind: "company", client_ref: "acme", client_name: "Acme Ltd", project_id: "project-acme",
      issue_id: "issue-1", agent_id: "agent-1", run_id: "run-1", user_id: "user-1", provider: "local", model: "local-fast",
      prompt: "Background removal of Talking head", status: "matte_queued", period: currentPeriod(), asset_id: null,
    });
    expect(Number(r.estimated_credits)).toBe(0);
    expect(r.params).toMatchObject({ job: "matte", engine: "local-fast", editId: "e-acme", clipId: "c1", assetId: VIDEO, version: 1, in: 2, out: 6 });
    expect(await rows(`SELECT * FROM ${T("credit_ledger")}`)).toEqual([]);
  });

  it("picks the engine: the job's provider, then the company setting, then local-fast; local-fine only when MODNet is in place", async () => {
    const fineJob = () => requestMatte(ctx, CO, { editId: "e1", clipId: "c1", provider: "local-fine" }, { runId: "run-f" });
    await expect(fineJob()).rejects.toMatchObject({ code: "not_configured", message: FINE_NOT_SET_UP });
    expect(await rows(`SELECT id FROM ${T("generations")}`)).toEqual([]);
    fine.on = true;
    const a = await row((await fineJob()).generationId);
    expect(a).toMatchObject({ provider: "local", model: "local-fine", params: expect.objectContaining({ engine: "local-fine" }) });
    settings = { providers: { matting: "local-fine" } };
    expect((await row((await ask("run-s")).generationId)).model).toBe("local-fine");
    const fast = await requestMatte(ctx, CO, { editId: "e1", clipId: "c1", provider: "local-fast" }, { runId: "run-o" });
    expect((await row(fast.generationId)).params).toMatchObject({ engine: "local-fast" });
    await expect(requestMatte(ctx, CO, { editId: "e1", clipId: "c1", provider: "chroma" }, {})).rejects.toMatchObject({ code: "bad_request" });
  });

  it("refuses a sound clip and a clip that is not in the edit", async () => {
    await expect(requestMatte(ctx, CO, { editId: "e1", clipId: "s1" }, {})).rejects.toMatchObject({ code: "bad_request" });
    await expect(requestMatte(ctx, CO, { editId: "e1", clipId: "nope" }, {})).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses the 2nd open job of one run and the 4th of one company, not another company's", async () => {
    await ask("run-1");
    await expect(ask("run-1")).rejects.toMatchObject({ code: "busy" });
    await ask("run-2");
    await ask(null);
    await expect(ask("run-4")).rejects.toMatchObject({ code: "busy" });
    await edit("e2", CO2);
    await pg.client.query(`UPDATE ${T("video_edits")} SET doc = jsonb_set(jsonb_set(doc, '{tracks,0,clips,0,assetId}', '"video-1-b"'), '{tracks,1,clips,0,assetId}', '"sound-1-b"') WHERE id = 'e2'`);
    await ask("run-9", "e2", CO2);
    expect(await rows(`SELECT company_id, count(*)::int AS n FROM ${T("generations")} GROUP BY company_id ORDER BY company_id`)).toEqual([{ company_id: CO, n: 3 }, { company_id: CO2, n: 1 }]);
    // A finished job frees its place.
    const job = (await claimNextMatte(ctx))!;
    await succeedMatte(ctx, job.id, job.token, "cut-1");
    await ask("run-4");
  });

  it("claims by CAS: a second claim of the same row updates nothing and keeps the first token", async () => {
    const { generationId } = await ask("run-1");
    const first = await claimMatte(ctx, generationId);
    expect(first).toMatchObject({ id: generationId, companyId: CO, attempts: 1 });
    expect(await claimMatte(ctx, generationId)).toBeNull();
    const r = await row(generationId);
    expect(r.status).toBe("matte_running");
    expect(r.params.run).toEqual({ token: first!.token, pid: null, workdir: null });
  });

  it("takes companies in turn: the company claimed longest ago (or never) goes first", async () => {
    const a1 = (await ask("r1")).generationId;
    const a2 = (await ask("r2")).generationId;
    await edit("e2", CO2);
    await pg.client.query(`UPDATE ${T("video_edits")} SET doc = jsonb_set(doc, '{tracks,0,clips,0,assetId}', '"video-1-b"') WHERE id = 'e2'`);
    const b1 = (await ask("r3", "e2", CO2)).generationId;
    const order = [];
    for (let i = 0; i < 3; i += 1) order.push((await claimNextMatte(ctx))!.id);
    expect(order).toEqual([a1, b1, a2]);
    expect(await claimNextMatte(ctx)).toBeNull();
  });

  it("guards heartbeat, succeed and fail with the token: after recovery and a new claim the old token writes nothing", async () => {
    const { generationId: id } = await ask("run-1");
    const old = (await claimMatte(ctx, id))!;
    expect(await heartbeatMatte(ctx, id, old.token, { pid: 4100, workdir: "/var/tmp/matte-old" })).toBe(true);
    expect((await row(id)).params.run).toEqual({ token: old.token, pid: 4100, workdir: "/var/tmp/matte-old" });
    expect(await heartbeatMatte(ctx, id, "not-the-token")).toBe(false);
    await stale(id);
    expect(await recoverMattes(ctx, { procRoot: proc, killImpl: vi.fn() })).toMatchObject({ requeued: 1, failed: 0 });
    expect(await row(id)).toMatchObject({ status: "matte_queued", error_code: "lost_job" });
    const next = (await claimMatte(ctx, id))!;
    expect(next.token).not.toBe(old.token);
    expect(await heartbeatMatte(ctx, id, old.token)).toBe(false);
    expect(await succeedMatte(ctx, id, old.token, "cut-old")).toBe(false);
    expect(await failMatte(ctx, id, old.token, new Error("x"))).toBe(false);
    expect(await row(id)).toMatchObject({ status: "matte_running", asset_id: null });
    expect(await heartbeatMatte(ctx, id, next.token)).toBe(true);
    expect(await succeedMatte(ctx, id, next.token, "cut-1")).toBe(true);
    const done = await row(id);
    expect(done).toMatchObject({ status: "succeeded", asset_id: "cut-1" });
    expect(Number(done.actual_credits)).toBe(0);
    expect(done.finished_at).not.toBeNull();
  });

  it("kills a stale row's group only when its cmdline names the work folder, skips fresh and own rows", async () => {
    const ids: string[] = [];
    for (const [r, pid] of [["r1", 4242], ["r2", 4343]] as const) {
      const { generationId } = await ask(r);
      const job = (await claimMatte(ctx, generationId))!;
      await heartbeatMatte(ctx, generationId, job.token, { pid, workdir: `/var/tmp/studio/matte-${r}` });
      ids.push(generationId);
    }
    mkdirSync(join(proc, "4242"), { recursive: true });
    writeFileSync(join(proc, "4242", "cmdline"), ["node", "/srv/dist/ml/runner.mjs", "matte", "--in", "/var/tmp/studio/matte-r1/in.mp4", ""].join("\0"));
    mkdirSync(join(proc, "4343"), { recursive: true });
    writeFileSync(join(proc, "4343", "cmdline"), ["postgres", "/var/lib/other", ""].join("\0")); // the pid was reused
    const kill = vi.fn();
    expect(await recoverMattes(ctx, { procRoot: proc, killImpl: kill })).toMatchObject({ requeued: 0 }); // fresh: not stale yet
    for (const id of ids) await stale(id);
    expect(await recoverMattes(ctx, { procRoot: proc, killImpl: kill, running: [ids[1]!] })).toMatchObject({ requeued: 1, killed: 1 });
    expect(kill.mock.calls).toEqual([[-4242, "SIGKILL"]]);
    expect((await row(ids[1]!)).status).toBe("matte_running"); // this worker runs it
    expect(await recoverMattes(ctx, { procRoot: proc, killImpl: kill })).toMatchObject({ requeued: 1, killed: 0 });
    expect(kill).toHaveBeenCalledTimes(1);
    expect((await row(ids[1]!)).status).toBe("matte_queued");
  });

  it("fails the row on the second loss", async () => {
    const { generationId: id } = await ask("run-1");
    await claimMatte(ctx, id);
    await stale(id);
    await recoverMattes(ctx, { procRoot: proc });
    expect((await claimMatte(ctx, id))!.attempts).toBe(2);
    await stale(id);
    expect(await recoverMattes(ctx, { procRoot: proc })).toMatchObject({ requeued: 0, failed: 1 });
    expect(await row(id)).toMatchObject({ status: "failed", error_code: "lost_job" });
    expect(await claimNextMatte(ctx)).toBeNull();
  });

  it("fails a timeout at once, without a requeue", async () => {
    const { generationId: id } = await ask("run-1");
    const job = (await claimMatte(ctx, id))!;
    expect(await failMatte(ctx, id, job.token, failureFromRun(run({ outcome: "timeout" })))).toBe(true);
    expect(await row(id)).toMatchObject({ status: "failed", error_code: "timeout", error_message: TOO_LONG, attempts: 1 });
    await stale(id);
    expect(await recoverMattes(ctx, { procRoot: proc })).toEqual({ requeued: 0, failed: 0, killed: 0 });
    expect(await claimNextMatte(ctx)).toBeNull();
  });

  it("cancels a queued row (never claimed) and a running row (its next heartbeat is false), only in its own company", async () => {
    const q = (await ask("r1")).generationId;
    const r = (await ask("r2")).generationId;
    expect(await cancelMatte(ctx, CO2, q)).toEqual({ cancelled: false, wasRunning: false });
    expect(await cancelMatte(ctx, CO, q)).toEqual({ cancelled: true, wasRunning: false });
    expect(await claimMatte(ctx, q)).toBeNull();
    const job = (await claimMatte(ctx, r))!;
    expect(await cancelMatte(ctx, CO, r)).toEqual({ cancelled: true, wasRunning: true });
    expect(await heartbeatMatte(ctx, r, job.token)).toBe(false);
    expect(await succeedMatte(ctx, r, job.token, "cut-1")).toBe(false);
    expect(await cancelMatte(ctx, CO, r)).toEqual({ cancelled: false, wasRunning: false });
    expect((await rows(`SELECT status, asset_id FROM ${T("generations")} ORDER BY id`)).map((x) => x.status)).toEqual(["cancelled", "cancelled"]);
  });
});

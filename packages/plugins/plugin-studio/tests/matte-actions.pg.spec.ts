/**
 * Background removal actions and tool (PAR-10126 D5b T13): `video-edit-remove-background`, use cut-out, change
 * background (composite only, no runner), cancel, and the two-scope rules (client A's job is out of reach from client
 * B's project, B's edit and a restricted person). Fake processes, plus one real ffmpeg recompose that CI skips
 * (no ffmpeg there, PAR-10141); its output is pasted from the VPS.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { rememberClientProjects } from "@partnersinbiz/pib-plugin-kit";
import { recordStoredAsset } from "../src/assets.js";
import { generationStatus } from "../src/generation.js";
import { Semaphore } from "../src/ml/slots.js";
import { assertOpenToPerson, assertReachable } from "../src/scope.js";
import { assetKey } from "../src/storage.js";
import { STUDIO_TOOLS } from "../src/tools.js";
import { applyOpsAction, cancelMatteAction, changeBackgroundAction, useCutOutAction, type MatteReach } from "../src/video-edit/actions.js";
import type { RunHandle, RunResult } from "../src/video-edit/ffmpeg.js";
import { createMatteExecutor, derivedAssetId, type MatteDeps } from "../src/video-edit/matte-compose.js";
import { createMatteTicker } from "../src/video-edit/matte-tick.js";
import { runVideoEditTool } from "../src/video-edit/tools.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const ACME = { kind: "company", id: "acme" } as const;
const GLOBEX = { kind: "company", id: "globex" } as const;
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
const available = await embeddedAvailable();
const hasFfmpeg = !process.env.CI && existsSync("/usr/bin/prlimit") && spawnSync("ffmpeg", ["-version"]).status === 0;
const tmp = mkdtempSync(join(tmpdir(), "studio-matte-actions-"));
let pg: Pg;

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
  rmSync(tmp, { recursive: true, force: true });
});

const ok = (): RunResult => ({ outcome: "ok", exitCode: 0, signal: null, stderrTail: "", stdout: "", durationMs: 1 });
const handle = (argv: string[]): RunHandle => ({ pgid: 4242, argv, done: Promise.resolve(ok()), cancel: () => undefined });

describe("video-edit-remove-background tool declaration", () => {
  it("says the agent polls studio-generation-status and gets a clip on a colour or picture, not a transparent layer", () => {
    const tool = STUDIO_TOOLS.find((t) => t.name === "video-edit-remove-background")!;
    expect(tool.description).toContain("studio-generation-status");
    expect(tool.description).toContain("not a transparent layer");
    expect(tool.description).toMatch(/colour or (a )?picture/);
    expect((tool.parametersSchema as { required: string[] }).required).toEqual(["editId", "clipId"]);
  });
});

describe.skipIf(!available)("background removal actions against real Postgres", () => {
  const T = (name: string) => `${pg.db.namespace}.${name}`;
  const state = new Map<string, unknown>();
  const ctx = {
    db: undefined as unknown,
    logger,
    state: {
      get: async (k: { stateKey: string; scopeId?: string }) => state.get(`${k.scopeId}:${k.stateKey}`) ?? null,
      set: async (k: { stateKey: string; scopeId?: string }, v: unknown) => void state.set(`${k.scopeId}:${k.stateKey}`, v),
    },
  } as unknown as PluginContext;
  type Row = Record<string, unknown> & { params: Record<string, unknown> };
  const gen = async (id: string) => ((await pg.db.query(`SELECT * FROM ${T("generations")} WHERE id = $1`, [id])) as Row[])[0]!;
  const edit = async (id: string) => ((await pg.db.query(`SELECT revision, doc FROM ${T("video_edits")} WHERE id = $1`, [id])) as Array<{ revision: number; doc: { tracks: Array<{ clips: Array<Record<string, unknown>> }> } }>)[0]!;
  const fromProject = (projectId: string): MatteReach => (scope) => assertReachable(ctx, CO, scope, projectId);
  const agent = (projectId: string | null) => ({ companyId: CO, agentId: "agent-1", runId: `run-${projectId}` });

  async function addAsset(id: string, mime: string, client: { kind: string; id: string } | null = null) {
    await pg.db.execute(`INSERT INTO ${T("assets")} (id, company_id, client_kind, client_ref, name, kind, source) VALUES ($1, $2, $3, $4, $5, $6, 'upload')`, [id, CO, client?.kind ?? null, client?.id ?? null, `${id} file`, mime.split("/")[0]]);
    await pg.db.execute(`INSERT INTO ${T("asset_versions")} (asset_id, version, company_id, r2_key, mime, bytes, sha256) VALUES ($1, 1, $2, $3, $4, 10, 'x')`, [id, CO, assetKey(CO, client as never, id, 1, "bin"), mime]);
  }
  async function addEdit(id: string, assetId: string, client: { kind: string; id: string } | null) {
    const doc = { tracks: [{ id: "v", kind: "video", clips: [{ id: "c1", assetId, version: 1, start: 0, in: 2, out: 6 }] }] };
    await pg.db.execute(`INSERT INTO ${T("video_edits")} (id, company_id, client_kind, client_ref, title, doc) VALUES ($1, $2, $3, $4, 'Spring ad', $5)`, [id, CO, client?.kind ?? null, client?.id ?? null, JSON.stringify(doc)]);
  }

  beforeEach(async () => {
    await pg.reset();
    state.clear();
    (ctx as { db: unknown }).db = pg.db;
    const now = new Date().toISOString();
    for (const [id, name] of [["acme", "Acme Ltd"], ["globex", "Globex Inc"]] as const) {
      await pg.db.execute(`INSERT INTO ${T("crm_companies")} (id, company_id, name, updated_at) VALUES ($1, $2, $3, $4)`, [id, CO, name, now]);
    }
    await rememberClientProjects(ctx, CO, { clientKind: "company", clientRef: "acme", projects: [{ projectId: "project-acme", kind: null }], updatedAt: now });
    await rememberClientProjects(ctx, CO, { clientKind: "company", clientRef: "globex", projects: [{ projectId: "project-globex", kind: null }], updatedAt: now });
    await addAsset("video-acme", "video/mp4", ACME);
    await addAsset("video-globex", "video/mp4", GLOBEX);
    await addAsset("pic-acme", "image/png", ACME);
    await addAsset("pic-globex", "image/png", GLOBEX);
    await addEdit("e-acme", "video-acme", ACME);
    await addEdit("e-globex", "video-globex", GLOBEX);
  });

  /** Fakes for every process and file step; the store records real asset rows (no bucket). */
  function fakes() {
    const calls = { runner: [] as string[][], run: [] as string[][], download: [] as string[], stored: [] as string[] };
    const deps: MatteDeps = {
      workdir: async (_id, _bytes, fn) => fn(mkdtempSync(join(tmp, "w-"))),
      download: async (_ctx, _co, key, dir, name) => {
        calls.download.push(key);
        writeFileSync(join(dir, name), "file");
        return { path: join(dir, name), bytes: 4 };
      },
      startRunner: async (args) => {
        calls.runner.push(args);
        writeFileSync(args[args.indexOf("--out") + 1]!, "matte");
        return handle(args);
      },
      probe: async () => ({ durationSec: 4, width: 640, height: 720, fps: 30, videoCodec: "h264", audioCodec: null, hasVideo: true, hasAudio: false, formatName: "mp4", sizeBytes: 5 }),
      run: (args) => {
        calls.run.push(args);
        writeFileSync(args[args.length - 1]!.replace(/^file:/, ""), "cutout");
        return handle(args);
      },
      store: async (c, input) => {
        calls.stored.push(input.id!);
        const { bytes, ...rest } = input;
        await recordStoredAsset(c, { ...rest, id: input.id!, key: assetKey(CO, input.scope, input.id!, 1, "mp4"), size: bytes.length, sha256: "x" });
        return input.id!;
      },
    };
    return { deps, calls };
  }

  async function settle(deps: MatteDeps, expected: string) {
    const ticker = createMatteTicker(ctx, { executor: createMatteExecutor(deps), slot: new Semaphore(1) });
    expect((await ticker.tick()).claimed).toBe(expected);
    await ticker.settled();
  }

  /** Client A's finished job: acme's clip on acme's edit, through the tool from acme's project. */
  async function acmeCutOut() {
    const { deps, calls } = fakes();
    const out = (await runVideoEditTool(ctx, "video-edit-remove-background", { editId: "e-acme", clipId: "c1", background: "#0000FF" }, agent("project-acme"), { projectId: "project-acme" })) as { generationId: string; status: string };
    expect(out.status).toBe("matte_queued");
    await settle(deps, out.generationId);
    expect(await gen(out.generationId)).toMatchObject({ status: "succeeded", asset_id: out.generationId, client_ref: "acme", estimated_credits: "0" });
    calls.runner.length = 0;
    calls.run.length = 0;
    calls.download.length = 0;
    return out.generationId;
  }

  it("the tool queues a 0-credit row and returns the generation id; an unknown provider is refused before any row", async () => {
    const out = (await runVideoEditTool(ctx, "video-edit-remove-background", { editId: "e-acme", clipId: "c1", provider: "local-fast" }, agent("project-acme"), { projectId: "project-acme", issueId: "issue-1" })) as Record<string, unknown>;
    expect(out).toMatchObject({ generationId: expect.any(String), status: "matte_queued" });
    expect(String(out.next)).toContain("studio-generation-status");
    expect(await gen(out.generationId as string)).toMatchObject({ provider: "local", status: "matte_queued", run_id: "run-project-acme", issue_id: "issue-1", agent_id: "agent-1" });
    await expect(runVideoEditTool(ctx, "video-edit-remove-background", { editId: "e-globex", clipId: "c1", provider: "fal-veed" }, agent(null), { projectId: null })).rejects.toThrow(/Unknown provider/);
    expect(await pg.db.query(`SELECT id FROM ${T("generations")}`)).toHaveLength(1);
  });

  it("use cut-out sends one setProps {assetId, version, in: 0, out: out-in}; a stale revision gets the conflict error", async () => {
    const id = await acmeCutOut();
    await expect(useCutOutAction(ctx, CO, { editId: "e-acme", clipId: "c1", generationId: id, baseRevision: 2 }, { userId: "u1" })).rejects.toMatchObject({ code: "edit_conflict" });
    expect((await edit("e-acme")).revision).toBe(1);
    const saved = await useCutOutAction(ctx, CO, { editId: "e-acme", clipId: "c1", generationId: id, baseRevision: 1 }, { userId: "u1" });
    expect(saved.revision).toBe(2);
    const after = await edit("e-acme");
    expect(after.revision).toBe(2);
    expect(after.doc.tracks[0]!.clips[0]).toMatchObject({ id: "c1", assetId: id, version: 1, in: 0, out: 4, start: 0 });
    await expect(useCutOutAction(ctx, CO, { editId: "e-acme", clipId: "c1", generationId: id, baseRevision: 1 }, { userId: "u1" })).rejects.toMatchObject({ code: "edit_conflict" });
  });

  it("change background reruns the composite only: no runner, the stored matte is downloaded, a new cut-out asset", async () => {
    const id = await acmeCutOut();
    const { deps, calls } = fakes();
    const matteId = derivedAssetId(id, "matte");
    expect(await changeBackgroundAction(ctx, CO, { generationId: id, background: "#112233" }, {})).toEqual({ generationId: id, status: "matte_queued" });
    expect((await gen(id)).params).toMatchObject({ background: "#112233", recompose: 1, matteAssetId: matteId });
    await settle(deps, id);
    expect(calls.runner).toEqual([]);
    expect(calls.run).toHaveLength(1);
    expect(calls.run[0]![calls.run[0]!.indexOf("-filter_complex") + 1]).toContain("color=0x112233");
    expect(calls.download).toEqual([assetKey(CO, ACME, matteId, 1, "mp4")]);
    const second = derivedAssetId(id, "cutout-1");
    expect(calls.stored).toEqual([second]);
    expect(await gen(id)).toMatchObject({ status: "succeeded", asset_id: second, attempts: 1 });
    // The first cut-out stays as it was for edits that use it; use cut-out now takes the new one.
    expect(await pg.db.query(`SELECT id FROM ${T("assets")} WHERE id IN ($1, $2) ORDER BY id`, [id, second])).toHaveLength(2);
    await useCutOutAction(ctx, CO, { editId: "e-acme", clipId: "c1", generationId: id, baseRevision: 1 }, {});
    expect((await edit("e-acme")).doc.tracks[0]!.clips[0]).toMatchObject({ assetId: second });
  });

  it("change background checks the background first and refuses a job with no stored matte", async () => {
    const id = await acmeCutOut();
    for (const background of ["red,movie=/etc/passwd", "-i", "video-acme", "pic-globex", undefined]) {
      await expect(changeBackgroundAction(ctx, CO, { generationId: id, background }, {})).rejects.toMatchObject({ code: "bad_request" });
    }
    expect(await gen(id)).toMatchObject({ status: "succeeded" });
    await changeBackgroundAction(ctx, CO, { generationId: id, background: "pic-acme" }, {});
    // Open again: a second change waits.
    await expect(changeBackgroundAction(ctx, CO, { generationId: id, background: "#000000" }, {})).rejects.toMatchObject({ code: "not_ready" });
    const fresh = (await runVideoEditTool(ctx, "video-edit-remove-background", { editId: "e-globex", clipId: "c1" }, agent("project-globex"), { projectId: "project-globex" })) as { generationId: string };
    await cancelMatteAction(ctx, CO, { generationId: fresh.generationId });
    await expect(changeBackgroundAction(ctx, CO, { generationId: fresh.generationId, background: "#000000" }, {})).rejects.toMatchObject({ code: "not_ready" });
  });

  it("cancel stops a queued job; an unknown or non-matte id is unknown_generation", async () => {
    const out = (await runVideoEditTool(ctx, "video-edit-remove-background", { editId: "e-acme", clipId: "c1" }, agent("project-acme"), { projectId: "project-acme" })) as { generationId: string };
    expect(await cancelMatteAction(ctx, CO, { generationId: out.generationId })).toEqual({ generationId: out.generationId, cancelled: true, wasRunning: false });
    expect(await gen(out.generationId)).toMatchObject({ status: "cancelled" });
    await expect(cancelMatteAction(ctx, CO, { generationId: "nope" })).rejects.toMatchObject({ code: "unknown_generation" });
  });

  it.skipIf(!hasFfmpeg)("real ffmpeg: change background recomposes the stored matte over red, with no runner", async () => {
    const id = await acmeCutOut();
    const dir = mkdtempSync(join(tmp, "real-"));
    const matte = join(dir, "stacked.mp4");
    // Top: grey picture; bottom: white square (person) in the middle of black.
    const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=320x240:d=1:r=10", "-f", "lavfi", "-i", "color=c=black:s=320x240:d=1:r=10",
      "-filter_complex", "[1:v]drawbox=x=110:y=70:w=100:h=100:color=white:t=fill[m];[0:v][m]vstack=inputs=2,format=yuv420p[v]", "-map", "[v]", "-c:v", "libx264", "-crf", "1", matte]);
    expect(made.status, made.stderr?.toString()).toBe(0);
    const { deps, calls } = fakes();
    let cutout = "";
    const real: MatteDeps = {
      ...deps,
      download: async (_c, _co, key, d, name) => {
        calls.download.push(key);
        copyFileSync(matte, join(d, name));
        return { path: join(d, name), bytes: 1 };
      },
      store: async (c, input) => {
        cutout = join(dir, "cutout.mp4");
        writeFileSync(cutout, input.bytes);
        return deps.store!(c, input);
      },
    };
    delete real.run;
    delete real.probe;
    await changeBackgroundAction(ctx, CO, { generationId: id, background: "#FF0000" }, {});
    await settle(real, id);
    expect(calls.runner).toEqual([]);
    expect(await gen(id)).toMatchObject({ status: "succeeded", asset_id: derivedAssetId(id, "cutout-1") });
    const pixel = (x: number, y: number) =>
      [...spawnSync("ffmpeg", ["-v", "error", "-i", cutout, "-vf", `select=eq(n\\,0),crop=2:2:${x}:${y},format=rgb24`, "-frames:v", "1", "-f", "rawvideo", "pipe:1"]).stdout].slice(0, 3);
    const corner = pixel(4, 4);
    const middle = pixel(160, 120);
    process.stderr.write(`real recompose: runner calls ${calls.runner.length}, corner rgb ${corner.join(",")}, middle rgb ${middle.join(",")}\n`);
    expect(corner[0]).toBeGreaterThan(200);
    expect(corner[1]).toBeLessThan(40);
    expect(Math.abs(middle[0]! - middle[1]!)).toBeLessThan(20); // grey person, not red
  }, 60_000);

  describe("two scopes: client A (acme) and client B (globex)", () => {
    it("studio-generation-status on A's matte row from B's project is refused", async () => {
      const id = await acmeCutOut();
      await expect(generationStatus(ctx, CO, { generationId: id }, "project-globex")).rejects.toMatchObject({ code: "wrong_client" });
      expect((await generationStatus(ctx, CO, { generationId: id }, "project-acme")).generations[0]).toMatchObject({ id, status: "succeeded" });
    });

    it("B cannot start a removal on A's edit, nor use, recompose or cancel A's job; nothing is written", async () => {
      const id = await acmeCutOut();
      const B = fromProject("project-globex");
      await expect(runVideoEditTool(ctx, "video-edit-remove-background", { editId: "e-acme", clipId: "c1" }, agent("project-globex"), { projectId: "project-globex" })).rejects.toMatchObject({ code: "wrong_client" });
      await expect(useCutOutAction(ctx, CO, { editId: "e-acme", clipId: "c1", generationId: id, baseRevision: 1 }, {}, B)).rejects.toMatchObject({ code: "wrong_client" });
      await expect(changeBackgroundAction(ctx, CO, { generationId: id, background: "#112233" }, {}, B)).rejects.toMatchObject({ code: "wrong_client" });
      await expect(cancelMatteAction(ctx, CO, { generationId: id }, B)).rejects.toMatchObject({ code: "wrong_client" });
      // A person who may not see client work is refused the same way.
      const person: MatteReach = (scope) => assertOpenToPerson(scope, "restricted");
      await expect(changeBackgroundAction(ctx, CO, { generationId: id, background: "#112233" }, {}, person)).rejects.toMatchObject({ code: "MEMBER_RESTRICTED" });
      await expect(cancelMatteAction(ctx, CO, { generationId: id }, person)).rejects.toMatchObject({ code: "MEMBER_RESTRICTED" });
      expect(await gen(id)).toMatchObject({ status: "succeeded", asset_id: id });
      expect((await gen(id)).params.background).toBe("#0000FF");
      expect((await edit("e-acme")).revision).toBe(1);
      expect(await pg.db.query(`SELECT id FROM ${T("generations")}`)).toHaveLength(1);
    });

    it("A's cut-out is refused in B's edit, by use cut-out and by a plain setProps", async () => {
      const id = await acmeCutOut();
      await expect(useCutOutAction(ctx, CO, { editId: "e-globex", clipId: "c1", generationId: id, baseRevision: 1 }, {})).rejects.toMatchObject({ code: "wrong_client" });
      await expect(applyOpsAction(ctx, CO, { editId: "e-globex", baseRevision: 1, ops: [{ op: "setProps", clipId: "c1", props: { assetId: id, version: 1, in: 0, out: 4 } }] }, {})).rejects.toThrow(/another client/);
      expect((await edit("e-globex")).revision).toBe(1);
    });
  });
});

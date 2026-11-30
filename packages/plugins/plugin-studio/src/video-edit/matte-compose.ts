/**
 * Matte execution (PAR-10126 D5b T12): the executor the matte tick runs for one claimed job.
 *
 *  1. The background is checked again (`resolveBackground`) before any argv exists, and the source version is read in
 *     the row's own scope.
 *  2. Runner `matte` through `slots.ts` for the clip's in-to-out range (600 s; `local-fine` 1200 s with `--model`, the
 *     MODNet file outside the repo, external-models.ts), in a render work folder. Its pid and
 *     folder go on the row (recovery kills the group only when `/proc/<pid>/cmdline` names that folder).
 *  3. The runner's colour-over-matte MP4 is stored with `storeAsset` (`sourceRef` `matte:<assetId>@<version>#<jobId>`; one per job, the unique source index allows a second cut-out of a clip), set to
 *     `archived` (out of the library, still accepted by `assertAssets` for a recompose) and noted on the row.
 *  4. A second contained ffmpeg lays the cut-out over the colour or picture: the cut-out MP4 asset, whose id is the
 *     job id (as a render's), so a requeued job writes the same rows.
 * Any file at or over 200 MB fails the job with a clear message. The executor only throws; the tick writes the row.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { sameClient, scopeOfRow, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import { storeAsset, type StoreInput } from "../assets.js";
import { StudioConfig } from "../config.js";
import { num, table } from "../db.js";
import { externalModelPath, MODNET } from "../ml/external-models.js";
import { startRunner, type StartRunnerOptions } from "../ml/slots.js";
import { assertOwnKey, extFor, MAX_ASSET_BYTES } from "../storage.js";
import { runContained, type RunHandle, type RunOptions, type RunResult } from "./ffmpeg.js";
import { failureFromRun, MatteFailure, resolveBackground, setMatteAsset, type Background, type ClaimedMatte } from "./matte-jobs.js";
import type { MatteControl, MatteExecutor } from "./matte-tick.js";
import { probeMedia, type ProbeResult } from "./probe.js";
import { downloadObjectToWorkdir, withRenderWorkdir } from "./workdir.js";

export const MATTE_TIMEOUT_SEC = 600;
/** MODNet: about 60-70 s per video minute (PAR-15819), so 180 s of clip is ~3.5 min; ffmpeg.ts's cap leaves room for a busy host. */
export const FINE_TIMEOUT_SEC = 1200;

/** The runner's engine flags: `local-fine` also names its model file. */
export function engineArgs(engine: string, modelPath: () => string = () => externalModelPath(MODNET)): string[] {
  return engine === "local-fine" ? ["--engine", engine, "--model", modelPath()] : ["--engine", engine];
}
export const COMPOSE_TIMEOUT_SEC = 600;
export const MATTE_FILE = "matte.mp4";
export const CUTOUT_FILE = "cutout.mp4";
const MP4 = "video/mp4";
export const TOO_LARGE = `The cut-out came out at ${MAX_ASSET_BYTES / 1024 / 1024} MB or more, over Studio's file limit. Try a shorter part of the clip.`;

export interface MatteDeps {
  startRunner?: (args: string[], opts: StartRunnerOptions) => Promise<RunHandle>;
  run?: (args: string[], opts: RunOptions) => RunHandle;
  probe?: (file: string, opts: Omit<RunOptions, "tool" | "captureStdout">) => Promise<ProbeResult>;
  download?: (ctx: PluginContext, companyId: string, key: string, dir: string, name: string) => Promise<{ path: string; bytes: number }>;
  store?: (ctx: PluginContext, input: StoreInput) => Promise<string>;
  workdir?: <T>(id: string, inputBytes: number, fn: (dir: string) => Promise<T>) => Promise<T>;
}

const defaults: Required<MatteDeps> = {
  startRunner,
  run: runContained,
  probe: probeMedia,
  download: async (ctx, companyId, key, dir, name) => downloadObjectToWorkdir(await new StudioConfig(ctx, companyId).bucket(), companyId, key, dir, name),
  store: (ctx, input) => storeAsset(ctx, new StudioConfig(ctx, input.companyId), input),
  workdir: withRenderWorkdir,
};

/** Seconds as the runner reads them (`^\d+(\.\d+)?$`). */
const secs = (n: number) => Math.max(0, n).toFixed(3);

/** A stable asset id per job and role, so a requeued job overwrites the same key and rows. */
export function derivedAssetId(jobId: string, role: string): string {
  const h = createHash("sha256").update(`${role}:${jobId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * ffmpeg args: the top half of the stacked matte file over the background, keyed by the grey bottom half. Only checked
 * values reach the filtergraph: the hex of a `#RRGGBB` colour and probed integers.
 */
export function composeArgs(matte: string, background: { kind: "colour"; hex: string } | { kind: "image"; path: string }, size: { width: number; height: number }, out: string): string[] {
  const { width: w, height: h } = size;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 2 || h < 2) throw new MatteFailure("bad_input", "Studio could not read the cut-out's size.");
  if (background.kind === "colour" && !/^#[0-9A-Fa-f]{6}$/.test(background.hex)) throw new MatteFailure("bad_request", "background colour is not #RRGGBB.");
  const bg =
    background.kind === "colour"
      ? `[c]crop=${w}:${h}:0:0,drawbox=x=0:y=0:w=iw:h=ih:color=0x${background.hex.slice(1)}:t=fill[bg]`
      : `[c]crop=${w}:${h}:0:0[base];[1:v]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1[pic];[base][pic]overlay=0:0:eof_action=repeat[bg]`;
  return [
    "-y", "-i", `file:${matte}`, ...(background.kind === "image" ? ["-i", `file:${background.path}`] : []),
    "-filter_complex",
    `[0:v]split=3[a][b][c];[a]crop=${w}:${h}:0:0[fg];[b]crop=${w}:${h}:0:${h},format=gray[m];[fg][m]alphamerge[cut];${bg};[bg][cut]overlay=0:0:format=auto,format=yuv420p[v]`,
    "-map", "[v]", "-map", "0:a?", "-c:a", "copy",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", "8M", "-bufsize", "16M", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", `file:${out}`,
  ];
}

/** Fails at 200 MB or more: the FSIZE limit cuts a file off right there, so a full-size file is a cut-off one. */
async function assertSize(path: string): Promise<number> {
  const size = (await stat(path).catch(() => null))?.size ?? 0;
  if (size >= MAX_ASSET_BYTES) throw new MatteFailure("too_large", TOO_LARGE);
  return size;
}

/** Runs one contained process, cancelled with `signal`; `onStart` records its group for recovery (false = stop). */
async function runStep(handle: RunHandle, signal: AbortSignal | undefined, onStart?: (pgid: number) => Promise<boolean>): Promise<RunResult> {
  const stop = () => handle.cancel();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    if (signal?.aborted || (onStart && !(await onStart(handle.pgid)))) handle.cancel();
    return await handle.done;
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

export interface ComposeInput {
  companyId: string;
  dir: string;
  mattePath: string;
  background: Background;
  signal?: AbortSignal;
  onStart?: (pgid: number) => Promise<boolean>;
}

/** The cut-out over `background` in `dir`; returns its path. Shared with a later recompose (change background). */
export async function composeCutOut(ctx: PluginContext, input: ComposeInput, deps: MatteDeps = {}): Promise<string> {
  const d = { ...defaults, ...deps };
  const probe = await d.probe(input.mattePath, { cwd: input.dir });
  const size = { width: probe.width ?? 0, height: Math.floor((probe.height ?? 0) / 2) };
  const bg = input.background.kind === "colour" ? input.background : { kind: "image" as const, path: (await d.download(ctx, input.companyId, input.background.key, input.dir, `background.${extFor(input.background.mime)}`)).path };
  const out = join(input.dir, CUTOUT_FILE);
  const args = composeArgs(input.mattePath, bg, size, out);
  const result = await runStep(d.run(args, { cwd: input.dir, timeoutSec: COMPOSE_TIMEOUT_SEC, killAfterSec: 10 }), input.signal, input.onStart);
  await assertSize(out);
  if (result.outcome !== "ok") throw failureFromRun(result) ?? new MatteFailure("compose_failed", "The cut-out step failed.");
  return out;
}

interface JobRow {
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  project_id: string | null;
  issue_id: string | null;
  agent_id: string | null;
  user_id: string | null;
  name: string | null;
}

/** The executor the matte tick runs (worker.ts). */
export function createMatteExecutor(deps: MatteDeps = {}): MatteExecutor {
  const d = { ...defaults, ...deps };
  return async (ctx: PluginContext, job: ClaimedMatte, control: MatteControl) => {
    const p = job.params;
    const checkpoint = () => {
      if (control.signal.aborted) throw new MatteFailure("cancelled", "The background removal was stopped.");
    };
    const [row] = await ctx.db.query<JobRow>(`SELECT client_kind, client_ref, client_name, project_id, issue_id, agent_id, user_id, name FROM ${table(ctx, "generations")} WHERE id = $1 AND company_id = $2`, [job.id, job.companyId]);
    if (!row) throw new MatteFailure("lost_job", "The background removal row is gone.");
    const scope: ClientScope = scopeOfRow(row);
    const background = await resolveBackground(ctx, job.companyId, scope, p.background);
    // A stored matte (a background change, or a job requeued after its matte was saved) is composed again without the
    // runner; else the clip's source version is cut out.
    const stored = p.matteAssetId;
    const [src] = await ctx.db.query<{ name: string; kind: string; client_kind: string | null; client_ref: string | null; r2_key: string; bytes: unknown }>(
      `SELECT a.name, a.kind, a.client_kind, a.client_ref, v.r2_key, v.bytes FROM ${table(ctx, "assets")} a
       JOIN ${table(ctx, "asset_versions")} v ON v.asset_id = a.id AND v.company_id = a.company_id
       WHERE a.company_id = $1 AND a.id = $2 AND v.version = ${stored ? "a.current_version" : "$3"}`,
      stored ? [job.companyId, stored] : [job.companyId, p.assetId, p.version],
    );
    if (!src || src.kind !== "video" || !sameClient(scopeOfRow(src), scope)) {
      throw new MatteFailure("bad_input", stored ? `The stored matte ${stored} is gone; remove the background again.` : `The clip's video ${p.assetId} version ${p.version} is not in this edit's library.`);
    }
    assertOwnKey(job.companyId, src.r2_key);
    const meta = { companyId: job.companyId, scope, clientName: row.client_name, projectId: row.project_id, issueId: row.issue_id, agentId: row.agent_id, userId: row.user_id, mime: MP4 };

    return d.workdir(`matte-${job.id}`.slice(0, 64), num(src.bytes), async (dir) => {
      const started = (pgid: number) => control.started({ pid: pgid, workdir: dir });
      let mattePath = join(dir, MATTE_FILE);
      let matteAssetId: string;
      if (stored) {
        mattePath = (await d.download(ctx, job.companyId, src.r2_key, dir, MATTE_FILE)).path;
        matteAssetId = stored;
      } else {
        const source = await d.download(ctx, job.companyId, src.r2_key, dir, "source.bin");
        checkpoint();
        const runner = await d.startRunner(["matte", ...engineArgs(p.engine), "--in", source.path, "--from", secs(p.in), "--to", secs(p.out), "--out", mattePath], { cwd: dir, timeoutSec: p.engine === "local-fine" ? FINE_TIMEOUT_SEC : MATTE_TIMEOUT_SEC, captureStdout: true, signal: control.signal });
        const result = await runStep(runner, control.signal, started);
        await assertSize(mattePath);
        const failed = failureFromRun(result);
        if (failed) throw failed;
        checkpoint();

        matteAssetId = derivedAssetId(job.id, "matte");
        const matteBytes = new Uint8Array(await readFile(mattePath)) as Uint8Array<ArrayBuffer>;
        await d.store(ctx, { ...meta, id: matteAssetId, name: `${src.name} (matte)`.slice(0, 200), source: "edit", sourceRef: `matte:${p.assetId}@${p.version}#${job.id}`, bytes: matteBytes });
        await ctx.db.execute(`UPDATE ${table(ctx, "assets")} SET status = 'archived', updated_at = now() WHERE id = $1 AND company_id = $2`, [matteAssetId, job.companyId]);
        if (!(await setMatteAsset(ctx, job.id, job.token, matteAssetId))) throw new MatteFailure("cancelled", "The background removal was stopped.");
      }
      checkpoint();

      const cutPath = await composeCutOut(ctx, { companyId: job.companyId, dir, mattePath, background, signal: control.signal, onStart: started }, d);
      checkpoint();
      const bytes = new Uint8Array(await readFile(cutPath)) as Uint8Array<ArrayBuffer>;
      // Change n is its own asset (own id and source ref): edits that use an earlier cut-out keep it as it was.
      const id = p.recompose ? derivedAssetId(job.id, `cutout-${p.recompose}`) : job.id;
      const assetId = await d.store(ctx, { ...meta, id, name: (row.name ?? `${src.name} (cut-out)`).slice(0, 200), source: "generated", sourceRef: `cutout:${matteAssetId}${p.recompose ? `#${p.recompose}` : ""}`, generationId: job.id, bytes });
      return { assetId };
    });
  };
}

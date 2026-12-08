/**
 * The matte job carrier (PAR-10126 D5b, T11): a background removal is one `generations` row with provider `local`,
 * status `matte_queued` -> `matte_running` -> `succeeded` / `failed` / `cancelled`, 0 credits and no ledger row.
 * `processQueue` (generation.ts) never picks these statuses and `sweepSynthesizing` never touches them; the matte tick
 * (T17) drives them through this module only.
 *
 *  - Brake: at most 3 open rows per company and 1 per agent run (`busy`), so free jobs cannot pile up.
 *  - Claim: a CAS from `matte_queued` writing a new `params.run.token`; companies take turns (oldest last claim first).
 *  - Every later write (heartbeat, succeed, fail) is one UPDATE guarded by status `matte_running` and the token. False =
 *    the claim is gone (cancelled or recovered): the runner aborts and kills its process group.
 *  - Recovery: a `matte_running` row with no heartbeat for 60 s that this worker does not run has its group killed only
 *    when `/proc/<pid>/cmdline` names the row's work folder, then is requeued once (`lost_job`); the second loss fails it.
 *  - Failure policy: every executor failure (model missing, bad input, runner exit, output too large, timeout, rlimit)
 *    fails the row at once; only worker death requeues.
 * `ctx.db` has no transactions; the in-worker company lock serialises the cap check and the insert.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { sameClient, scopeOfRow, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import { StudioConfig } from "../config.js";
import { num, table } from "../db.js";
import { errorText, StudioError } from "../errors.js";
import { currentPeriod, withCompanyLock } from "../ledger.js";
import { EXIT } from "../ml/errors.js";
import { fineModelReady, resolveProvider } from "../providers/registry.js";
import { assertOwnKey, kindFor } from "../storage.js";
import { killIfOurs, type RunResult } from "./ffmpeg.js";
import { getVideoEdit } from "./store.js";
import type { EditDoc, MediaClip } from "./timeline.js";

/** The default engine; `local-fine` (MODNet, PAR-15819) is chosen per job (`provider`) or as the company setting. */
export const MATTE_ENGINE = "local-fast";
export const MATTE_PER_COMPANY = 3;
export const MATTE_PER_RUN = 1;
export const MATTE_HEARTBEAT_MS = 15_000;
export const MATTE_STALE_AFTER_SEC = 60;
/** Counted at claim: the first worker death requeues, the second fails the row. */
export const MATTE_MAX_ATTEMPTS = 2;
export const TOO_LONG = "Took too long; try a shorter part of the clip.";
/** Longest source range one job cuts out (the runner's measured budget, breakdown rev 2 section 2 item 3). */
export const MATTE_MAX_SEC = 180;
export const FINE_NOT_SET_UP = "Fine cut-out is not set up on this server yet (its model file is missing). Use Fast for now; support can install it.";
/** A cut-out with no `background` lands on this green, which D3c's chroma key can lift in the edit. */
export const DEFAULT_BACKGROUND = "#00FF00";
const HEX = /^#[0-9a-fA-F]{6}$/;
const ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const OPEN = "status IN ('matte_queued', 'matte_running')";
const MATTE = "provider = 'local' AND params->>'job' = 'matte'";
const GUARD = "WHERE id = $1 AND status = 'matte_running' AND params->'run'->>'token' = $2";

export interface MatteActor {
  userId?: string | null;
  agentId?: string | null;
  runId?: string | null;
  issueId?: string | null;
}

export interface MatteParams {
  job: "matte";
  engine: string;
  editId: string;
  clipId: string;
  assetId: string;
  version: number;
  in: number;
  out: number;
  /** `#RRGGBB` or a picture asset id in the edit's scope; checked by `resolveBackground` at insert and again before use. */
  background?: string;
  /** The archived matte asset, written once the runner's output is stored; a recompose reuses it. */
  matteAssetId?: string;
  /** Background changes so far (T13): change n composes from `matteAssetId` again into cut-out asset `cutout-n`. */
  recompose?: number;
  run?: { token: string; pid: number | null; workdir: string | null };
}

/** A checked background: a colour, or one picture version of this company and scope. */
export type Background = { kind: "colour"; hex: string } | { kind: "image"; assetId: string; version: number; key: string; mime: string; bytes: number };

/**
 * Checks `background` before anything uses it: `#RRGGBB`, or the id of a picture (`kindFor` image) whose scope equals
 * the edit's. Anything else is `bad_request`, so no filtergraph or argv ever holds caller text. Another client's
 * picture reads as missing.
 */
export async function resolveBackground(ctx: PluginContext, companyId: string, scope: ClientScope, value: unknown): Promise<Background> {
  if (value === undefined || value === null || value === "") return { kind: "colour", hex: DEFAULT_BACKGROUND };
  const v = typeof value === "string" ? value : "";
  if (HEX.test(v)) return { kind: "colour", hex: v.toUpperCase() };
  const usage = "background is a colour like #1A2B3C or the id of a picture in this edit's library.";
  if (!ASSET_ID.test(v)) bad(usage);
  const [row] = await ctx.db.query<{ client_kind: string | null; client_ref: string | null; version: unknown; r2_key: string; mime: string; bytes: unknown }>(
    `SELECT a.client_kind, a.client_ref, v.version, v.r2_key, v.mime, v.bytes FROM ${table(ctx, "assets")} a
     JOIN ${table(ctx, "asset_versions")} v ON v.asset_id = a.id AND v.company_id = a.company_id AND v.version = a.current_version
     WHERE a.company_id = $1 AND a.id = $2`,
    [companyId, v],
  );
  if (!row || !sameClient(scopeOfRow(row), scope)) return bad(`${usage} ${v} is not one.`);
  if (kindFor(row.mime) !== "image") bad(`background ${v} is not a picture; pick a picture or a colour.`);
  assertOwnKey(companyId, row.r2_key);
  return { kind: "image", assetId: v, version: num(row.version), key: row.r2_key, mime: row.mime, bytes: num(row.bytes) };
}

/** What a row keeps of a checked background. */
export const backgroundRef = (b: Background): string => (b.kind === "colour" ? b.hex : b.assetId);

export interface ClaimedMatte {
  id: string;
  companyId: string;
  token: string;
  attempts: number;
  params: MatteParams;
}

interface Row {
  id: string;
  company_id: string;
  attempts: number | string;
  params: MatteParams | string;
}

const parse = (p: Row["params"]): MatteParams => (typeof p === "string" ? JSON.parse(p) : p);
const bad = (message: string, code = "bad_request"): never => {
  throw new StudioError(message, code);
};

function videoClip(doc: EditDoc, clipId: string): MediaClip {
  for (const t of doc.tracks) {
    for (const c of t.clips as Array<{ id: string; assetId?: string }>) {
      if (c.id !== clipId) continue;
      if ((t.kind === "video" || t.kind === "overlay") && c.assetId) return c as MediaClip;
      bad(`Clip ${clipId} is ${t.kind === "overlay" ? "a sticker" : `on a ${t.kind} track`}; pick a video clip.`);
    }
  }
  return bad(`Clip ${clipId} is not in this video edit.`, "not_found");
}

/** Queues a background removal of clip `clipId` of edit `editId`. Returns the generation id the agent polls. */
export async function requestMatte(ctx: PluginContext, companyId: string, params: { editId?: unknown; clipId?: unknown; background?: unknown; provider?: unknown }, actor: MatteActor) {
  const clipId = String(params.clipId ?? "").trim();
  if (!clipId) bad("clipId is required: the video clip to cut out.");
  // Order: this job's `provider`, then the company setting, then local-fast. A broken settings read falls back to the default.
  const engine = resolveProvider("matting", params.provider, await new StudioConfig(ctx, companyId).providerDefault("matting").catch(() => undefined)).key;
  // local-fast ships in dist/ml/models (checked at build); MODNet is placed per host, so it is checked here.
  if (engine === "local-fine" && !fineModelReady()) bad(FINE_NOT_SET_UP, "not_configured");
  const edit = await getVideoEdit(ctx, companyId, String(params.editId ?? "").trim());
  const clip = videoClip(edit.doc, clipId);
  const [asset] = await ctx.db.query<{ name: string; kind: string }>(`SELECT name, kind FROM ${table(ctx, "assets")} WHERE id = $1 AND company_id = $2`, [clip.assetId, companyId]);
  if (!asset) bad(`The clip's file ${clip.assetId} is not in this company's library.`, "unknown_asset");
  if (asset!.kind !== "video") bad("Only a video clip can be cut out.");
  if (clip.out - clip.in > MATTE_MAX_SEC) bad(`Cut out at most ${MATTE_MAX_SEC} s at a time; split the clip first.`);
  const scope = scopeOfRow({ client_kind: edit.client ? String(edit.client.kind) : null, client_ref: edit.client?.id ?? null });
  const background = backgroundRef(await resolveBackground(ctx, companyId, scope, params.background));
  const t = table(ctx, "generations");
  const id = randomUUID();
  const job: MatteParams = { job: "matte", engine, editId: edit.id, clipId, assetId: clip.assetId, version: clip.version, in: clip.in, out: clip.out, background };
  await withCompanyLock(companyId, async () => {
    await assertMatteRoom(ctx, companyId, actor.runId);
    await ctx.db.execute(
      `INSERT INTO ${t} (id, group_id, company_id, client_kind, client_ref, client_name, project_id, issue_id, agent_id, run_id, user_id, provider, model, prompt, params, name, status, period, estimated_credits)
       VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'local', $11, $12, $13::jsonb, $14, 'matte_queued', $15, 0)`,
      [id, companyId, edit.client?.kind ?? null, edit.client?.id ?? null, edit.client?.name ?? null, edit.projectId, actor.issueId ?? null, actor.agentId ?? null, actor.runId ?? null, actor.userId ?? null, engine, `Background removal of ${asset!.name}`.slice(0, 500), JSON.stringify(job), `${asset!.name} (cut-out)`.slice(0, 200), currentPeriod()],
    );
  });
  return { generationId: id, status: "matte_queued" as const };
}

/** The brake (call inside the company lock): `busy` at 3 open jobs in the company or 1 for this run. */
async function assertMatteRoom(ctx: PluginContext, companyId: string, runId: string | null | undefined): Promise<void> {
  const [open] = await ctx.db.query<{ company: unknown; run: unknown }>(
    `SELECT count(*) AS company, count(*) FILTER (WHERE run_id = $2) AS run FROM ${table(ctx, "generations")} WHERE company_id = $1 AND ${OPEN}`,
    [companyId, runId ?? ""],
  );
  if (num(open?.company) >= MATTE_PER_COMPANY) bad(`Studio is already cutting out ${MATTE_PER_COMPANY} clips for this company. Try again when one is done.`, "busy");
  if (runId && num(open?.run) >= MATTE_PER_RUN) bad("This run already has a background removal going. Wait for it (studio-generation-status) before starting another.", "busy");
}

export interface MatteJob {
  id: string;
  status: string;
  /** The cut-out to use, once one is stored (it stays while a background change runs). */
  assetId: string | null;
  scope: ClientScope;
  params: MatteParams;
}

/** One background removal of this company. Any other id (another company's, or not a matte job) is `unknown_generation`. */
export async function getMatteJob(ctx: PluginContext, companyId: string, id: unknown): Promise<MatteJob> {
  const gid = String(id ?? "").trim();
  if (!gid) bad("generationId is required: the background removal to work on.");
  const [row] = await ctx.db.query<{ id: string; status: string; asset_id: string | null; client_kind: string | null; client_ref: string | null; params: MatteParams | string }>(
    `SELECT id, status, asset_id, client_kind, client_ref, params FROM ${table(ctx, "generations")} WHERE company_id = $1 AND id = $2 AND ${MATTE}`,
    [companyId, gid],
  );
  if (!row) return bad(`Background removal ${gid} was not found in this company.`, "unknown_generation");
  return { id: row.id, status: row.status, assetId: row.asset_id, scope: scopeOfRow(row), params: parse(row.params) };
}

/**
 * Queues a finished (or failed, or stopped) job again with another, already checked background: the executor sees
 * `matteAssetId` and composes from the stored matte, without the runner. Same brake as a new job; `attempts` restarts.
 */
export async function recomposeMatte(ctx: PluginContext, companyId: string, id: string, background: string, actor: MatteActor) {
  await withCompanyLock(companyId, async () => {
    await assertMatteRoom(ctx, companyId, actor.runId);
    const { rowCount } = await ctx.db.execute(
      `UPDATE ${table(ctx, "generations")} SET status = 'matte_queued', attempts = 0, error_code = NULL, error_message = NULL, finished_at = NULL, updated_at = now(),
         params = (params - 'run') || jsonb_build_object('background', $3::text, 'recompose', COALESCE((params->>'recompose')::int, 0) + 1)
       WHERE id = $1 AND company_id = $2 AND ${MATTE} AND status IN ('succeeded', 'failed', 'cancelled') AND params->>'matteAssetId' IS NOT NULL`,
      [id, companyId, background],
    );
    if (rowCount !== 1) bad("This background removal has no finished cut-out to change yet. Wait until it is done.", "not_ready");
  });
  return { generationId: id, status: "matte_queued" as const };
}

/** The queued row whose company was claimed longest ago (never first), then the oldest row; null when none is queued. */
export async function pickNextMatte(ctx: PluginContext): Promise<string | null> {
  const t = table(ctx, "generations");
  const rows = await ctx.db.query<{ id: string }>(
    `SELECT q.id FROM ${t} q LEFT JOIN (SELECT company_id, max(submitted_at) AS last FROM ${t} WHERE ${MATTE} GROUP BY company_id) l ON l.company_id = q.company_id
     WHERE q.status = 'matte_queued' ORDER BY l.last NULLS FIRST, q.created_at, q.id LIMIT 1`,
  );
  return rows[0]?.id ?? null;
}

/** CAS `matte_queued` -> `matte_running` under a new token. Null = someone else claimed it, or it was cancelled. */
export async function claimMatte(ctx: PluginContext, id: string): Promise<ClaimedMatte | null> {
  const t = table(ctx, "generations");
  const token = randomUUID();
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${t} SET status = 'matte_running', attempts = attempts + 1, submitted_at = now(), updated_at = now(),
       params = jsonb_set(params, '{run}', jsonb_build_object('token', $2::text, 'pid', NULL::int, 'workdir', NULL::text))
     WHERE id = $1 AND status = 'matte_queued'`,
    [id, token],
  );
  if (rowCount !== 1) return null;
  const [row] = await ctx.db.query<Row>(`SELECT id, company_id, attempts, params FROM ${t} WHERE id = $1 AND params->'run'->>'token' = $2`, [id, token]);
  return row ? { id: row.id, companyId: row.company_id, token, attempts: num(row.attempts), params: parse(row.params) } : null;
}

export async function claimNextMatte(ctx: PluginContext): Promise<ClaimedMatte | null> {
  const id = await pickNextMatte(ctx);
  return id ? claimMatte(ctx, id) : null;
}

/** Proves the runner is alive; records pid (= pgid) and work folder for recovery. False = stop and kill the group. */
export async function heartbeatMatte(ctx: PluginContext, id: string, token: string, patch: { pid?: number; workdir?: string } = {}): Promise<boolean> {
  if (patch.pid !== undefined && (!Number.isInteger(patch.pid) || patch.pid <= 1)) bad("A runner pid is a whole number above 1.");
  const run = { ...(patch.pid !== undefined ? { pid: patch.pid } : {}), ...(patch.workdir !== undefined ? { workdir: patch.workdir } : {}) };
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${table(ctx, "generations")} SET updated_at = now(), params = jsonb_set(params, '{run}', (params->'run') || $3::jsonb) ${GUARD}`,
    [id, token, JSON.stringify(run)],
  );
  return rowCount === 1;
}

/** Ends a claimed job with its cut-out asset. False = the claim was gone; nothing was written. */
export async function succeedMatte(ctx: PluginContext, id: string, token: string, assetId: string): Promise<boolean> {
  if (!assetId) bad("A finished background removal needs its asset.");
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${table(ctx, "generations")} SET status = 'succeeded', asset_id = $3, actual_credits = 0, error_code = NULL, error_message = NULL, finished_at = now(), updated_at = now() ${GUARD}`,
    [id, token, assetId],
  );
  return rowCount === 1;
}

/** Records the stored matte on a claimed job. False = the claim was gone; nothing was written. */
export async function setMatteAsset(ctx: PluginContext, id: string, token: string, matteAssetId: string): Promise<boolean> {
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${table(ctx, "generations")} SET updated_at = now(), params = params || jsonb_build_object('matteAssetId', $3::text) ${GUARD}`,
    [id, token, matteAssetId],
  );
  return rowCount === 1;
}

/** A failure the executor or runner hands back; `code` is what the agent sees. */
export class MatteFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "MatteFailure";
  }
}

const BY_EXIT: Record<number, [string, string]> = {
  [EXIT.runtime_missing]: ["model_missing", "The cut-out model is not installed on this server."],
  [EXIT.model_missing]: ["model_missing", "The cut-out model is not installed on this server."],
  [EXIT.model_bad]: ["model_missing", "The cut-out model on this server is damaged."],
  [EXIT.bad_input]: ["bad_input", "Studio could not read this clip's video."],
  [EXIT.decode_failed]: ["bad_input", "Studio could not read this clip's video."],
};

/** The failure for a finished runner process, or null when it ran fine. */
export function failureFromRun(result: RunResult): MatteFailure | null {
  if (result.outcome === "ok") return null;
  if (result.outcome === "timeout" || result.outcome === "rlimit" || result.outcome === "stalled") return new MatteFailure(result.outcome === "stalled" ? "timeout" : result.outcome, TOO_LONG);
  if (result.outcome === "cancelled") return new MatteFailure("cancelled", "The background removal was stopped.");
  const [code, message] = BY_EXIT[result.exitCode ?? -1] ?? ["runner_failed", `The cut-out step failed (exit ${result.exitCode ?? result.signal ?? "unknown"}).`];
  return new MatteFailure(code, message);
}

export const MATTE_UNEXPECTED = "The cut-out failed. Try again; if it keeps failing, tell support.";

/** Known failures keep their plain message; anything else (DB errors with SQL and params) goes to the log only. */
export function classifyMatteError(error: unknown, logger?: Pick<PluginContext["logger"], "warn">): { code: string; message: string } {
  if (error instanceof MatteFailure || error instanceof StudioError) return { code: error.code, message: error.message };
  logger?.warn("Studio cut-out failed unexpectedly", { error: errorText(error) });
  return { code: "unexpected", message: MATTE_UNEXPECTED };
}

/** Fails a claimed job at once (no requeue: only worker death requeues). False = the claim was gone; nothing was written. */
export async function failMatte(ctx: PluginContext, id: string, token: string, error: unknown): Promise<boolean> {
  const f = classifyMatteError(error, ctx.logger);
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${table(ctx, "generations")} SET status = 'failed', error_code = $3, error_message = $4, finished_at = now(), updated_at = now() ${GUARD}`,
    [id, token, f.code.slice(0, 100), f.message.slice(0, 500)],
  );
  return rowCount === 1;
}

/** Cancels a queued or running job of this company by CAS. A running one's next guarded heartbeat returns false. */
export async function cancelMatte(ctx: PluginContext, companyId: string, id: string): Promise<{ cancelled: boolean; wasRunning: boolean }> {
  const t = table(ctx, "generations");
  for (const from of ["matte_queued", "matte_running"] as const) {
    const { rowCount } = await ctx.db.execute(
      `UPDATE ${t} SET status = 'cancelled', error_code = 'cancelled', error_message = 'Stopped.', finished_at = now(), updated_at = now() WHERE id = $1 AND company_id = $2 AND status = $3`,
      [String(id ?? ""), companyId, from],
    );
    if (rowCount === 1) return { cancelled: true, wasRunning: from === "matte_running" };
  }
  return { cancelled: false, wasRunning: false };
}

export interface RecoverOptions {
  /** Ids this worker runs now: alive here, so a slow heartbeat is not a dead worker. */
  running?: Iterable<string>;
  staleAfterSec?: number;
  procRoot?: string;
  killImpl?: (pid: number, signal: NodeJS.Signals) => void;
}

/** Recovers `matte_running` rows whose worker died: kill the group if it is still ours, then requeue once or fail. */
export async function recoverMattes(ctx: PluginContext, opts: RecoverOptions = {}): Promise<{ requeued: number; failed: number; killed: number }> {
  const t = table(ctx, "generations");
  const mine = new Set(opts.running ?? []);
  const rows = await ctx.db.query<Row>(
    `SELECT id, company_id, attempts, params FROM ${t} WHERE status = 'matte_running' AND updated_at < now() - make_interval(secs => $1) ORDER BY updated_at, id`,
    [Math.max(1, Math.floor(opts.staleAfterSec ?? MATTE_STALE_AFTER_SEC))],
  );
  const out = { requeued: 0, failed: 0, killed: 0 };
  for (const row of rows) {
    const run = parse(row.params).run;
    if (mine.has(row.id) || !run?.token) continue;
    if (run.pid && run.workdir && (await killIfOurs(num(run.pid), run.workdir, { procRoot: opts.procRoot, killImpl: opts.killImpl }))) out.killed += 1;
    if (num(row.attempts) < MATTE_MAX_ATTEMPTS) {
      const { rowCount } = await ctx.db.execute(
        `UPDATE ${t} SET status = 'matte_queued', params = params - 'run', error_code = 'lost_job', error_message = 'The worker stopped; queued again.', updated_at = now() ${GUARD}`,
        [row.id, run.token],
      );
      out.requeued += rowCount;
    } else if (await failMatte(ctx, row.id, run.token, new MatteFailure("lost_job", "Studio stopped twice while cutting out this clip. Try again."))) {
      out.failed += 1;
    }
    ctx.logger.warn("Studio matte job recovered", { generationId: row.id, attempts: num(row.attempts) });
  }
  return out;
}

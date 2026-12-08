/**
 * The matte tick and the host CPU gate (PAR-10126 D5b T17, breakdown rev 2 section 2 items 3 and 11).
 *
 * One background removal or one render runs at a time on this host:
 *  - Matte side: the tick takes `matteSlot` synchronously, before any await, then asks the database whether a render
 *    is active or queued, and gives the slot back if it may not claim. So a render tick that starts between this
 *    check and the matte claim sees the slot held and does not claim.
 *  - Render side: `renderClaimAllowed` is the render runner's `claimAllowed`: no claim while the slot is held or a
 *    `matte_running` row has a fresh heartbeat (an orphan from a dead worker blocks only until recovery).
 *  - Starvation policy: renders are user-waited exports and win. A matte job claims only when no render is active and
 *    either none is queued or its row has waited over 10 min; that override fires once per queued render, so a render
 *    waits at most one matte job and a matte job at most one render.
 * Known limit (accepted, PAR-10259): the render side checks then claims in two awaits, so a 10-min override landing in
 * that gap can run one render beside one matte job once. Each claim is its own CAS; no row is written twice.
 *
 * The tick only looks and starts: the executor runs on as a promise, so the `process-queue` job returns at once.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { table } from "../db.js";
import { errorText } from "../errors.js";
import { Semaphore } from "../ml/slots.js";
import { claimMatte, failMatte, heartbeatMatte, MATTE_HEARTBEAT_MS, MATTE_STALE_AFTER_SEC, pickNextMatte, recoverMattes, succeedMatte, type ClaimedMatte } from "./matte-jobs.js";

/** A matte row that has waited this long claims once even with a render queued. */
export const MATTE_OVERRIDE_AFTER_SEC = 600;

export interface MatteControl {
  /** Aborted when the claim is gone (cancel or recovery): kill the runner's group. */
  signal: AbortSignal;
  /** The runner started: records its pid (= pgid) and work folder for recovery. False = the claim is gone. */
  started(run: { pid: number; workdir: string }): Promise<boolean>;
}

/** T12 supplies the real one (runner, matte asset, cut-out composite). Resolves with the cut-out asset or throws. */
export type MatteExecutor = (ctx: PluginContext, job: ClaimedMatte, control: MatteControl) => Promise<{ assetId: string }>;

export interface MatteTickOptions {
  /** Without one the tick only recovers stale rows and never claims. */
  executor?: MatteExecutor;
  heartbeatMs?: number;
  /** Tests only: a fresh slot instead of the worker's one. */
  slot?: Semaphore;
}

/** The in-worker matte slot: held from the matte check to the end of the job. */
export const matteSlot = new Semaphore(1);

async function freshMatteRunning(ctx: PluginContext): Promise<boolean> {
  const rows = await ctx.db.query(
    `SELECT 1 FROM ${table(ctx, "generations")} WHERE status = 'matte_running' AND updated_at > now() - make_interval(secs => $1) LIMIT 1`,
    [MATTE_STALE_AFTER_SEC],
  );
  return rows.length > 0;
}

/** The render runner's `claimAllowed`: false while a matte job runs here or anywhere with a fresh heartbeat. */
export function renderClaimAllowed(ctx: PluginContext, slot: Semaphore = matteSlot): () => Promise<boolean> {
  return async () => slot.active === 0 && !(await freshMatteRunning(ctx));
}

export function createMatteTicker(ctx: PluginContext, opts: MatteTickOptions = {}) {
  const slot = opts.slot ?? matteSlot;
  const active = new Map<string, Promise<void>>();
  /** The queued render the last 10-min override jumped; the next override waits until that render has left the queue. */
  let jumped: string | null = null;

  async function mayClaim(id: string): Promise<boolean> {
    const [row] = await ctx.db.query<{ active: string | number; queued: string | null; waited: boolean | null }>(
      `SELECT (SELECT count(*) FROM ${table(ctx, "video_renders")} WHERE status IN ('rendering', 'uploading')) AS active,
              (SELECT id FROM ${table(ctx, "video_renders")} WHERE status = 'queued' ORDER BY created_at, id LIMIT 1) AS queued,
              (SELECT created_at < now() - make_interval(secs => $2) FROM ${table(ctx, "generations")} WHERE id = $1) AS waited`,
      [id, MATTE_OVERRIDE_AFTER_SEC],
    );
    if (!row || Number(row.active) > 0) return false;
    if (!row.queued) return true;
    if (!row.waited || row.queued === jumped) return false;
    jumped = row.queued;
    return true;
  }

  function start(job: ClaimedMatte, executor: MatteExecutor, release: () => void) {
    const abort = new AbortController();
    const beat = async (run?: { pid: number; workdir: string }) => {
      const ok = await heartbeatMatte(ctx, job.id, job.token, run);
      if (!ok) abort.abort(new Error("The background removal was cancelled or taken over."));
      return ok;
    };
    const timer = setInterval(() => void beat().catch((e) => ctx.logger.warn("Studio matte heartbeat failed", { generationId: job.id, error: errorText(e) })), opts.heartbeatMs ?? MATTE_HEARTBEAT_MS);
    const done = (async () => {
      try {
        const out = await executor(ctx, job, { signal: abort.signal, started: (run) => beat(run) });
        if (!abort.signal.aborted) await succeedMatte(ctx, job.id, job.token, out.assetId);
      } catch (error) {
        if (!abort.signal.aborted) await failMatte(ctx, job.id, job.token, error);
      } finally {
        clearInterval(timer);
        active.delete(job.id);
        release();
      }
    })().catch((e) => ctx.logger.warn("Studio matte end not saved", { generationId: job.id, error: errorText(e) }));
    active.set(job.id, done);
  }

  /** Recovers, then claims and starts at most one job. Never awaits the executor. */
  async function tick(): Promise<{ recovered: number; claimed: string | null }> {
    let recovered = 0;
    try {
      const r = await recoverMattes(ctx, { running: active.keys() });
      recovered = r.requeued + r.failed;
    } catch (e) {
      ctx.logger.warn("Studio matte recovery failed", { error: errorText(e) });
    }
    if (!opts.executor) return { recovered, claimed: null };
    const release = slot.tryAcquire(); // synchronous: held before the first await below
    if (!release) return { recovered, claimed: null };
    let job: ClaimedMatte | null = null;
    try {
      const id = await pickNextMatte(ctx);
      if (id && (await mayClaim(id))) job = await claimMatte(ctx, id);
    } catch (e) {
      ctx.logger.warn("Studio matte claim failed", { error: errorText(e) });
    }
    if (!job) {
      release();
      return { recovered, claimed: null };
    }
    start(job, opts.executor, release);
    return { recovered, claimed: job.id };
  }

  return {
    tick,
    running: () => [...active.keys()],
    /** Tests: waits for every started job to end. */
    async settled() {
      while (active.size) await Promise.all(active.values());
    },
  };
}

/** The `process-queue` job: generations, then the matte tick in its own try/catch, then share pages, always. */
export async function processQueueJob(steps: { processQueue: () => Promise<unknown>; matteTick: () => Promise<unknown>; publishShares: () => Promise<unknown>; logger: PluginContext["logger"] }) {
  try {
    await steps.processQueue();
  } finally {
    try {
      await steps.matteTick();
    } catch (error) {
      steps.logger.warn("Studio matte tick failed", { error: errorText(error) });
    }
    await steps.publishShares();
  }
}

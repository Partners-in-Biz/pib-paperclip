/** Matte tick, host CPU gate and starvation policy (PAR-10126 D5b T17) against real Postgres. */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { currentPeriod } from "../src/ledger.js";
import { Semaphore } from "../src/ml/slots.js";
import { createMatteTicker, processQueueJob, renderClaimAllowed, type MatteExecutor } from "../src/video-edit/matte-tick.js";
import { enqueueRender } from "../src/video-edit/render-queue.js";
import { createRenderRunner } from "../src/video-edit/runner.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const DOC = { schemaVersion: 1, project: { size: "9:16", fps: 30 }, tracks: [] };
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined };
const available = await embeddedAvailable();
let pg: Pg;

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});

/** An executor that runs until `finish()` is called. */
function heldExecutor() {
  let finish!: () => void;
  const until = new Promise<void>((r) => (finish = r));
  const calls: string[] = [];
  const executor: MatteExecutor = async (_ctx, job) => {
    calls.push(job.id);
    await until;
    return { assetId: `cut-${job.id}` };
  };
  return { executor, calls, finish };
}

describe("processQueueJob", () => {
  it("runs the matte tick in its own try/catch before share pages, even when the queue throws", async () => {
    const order: string[] = [];
    const warn = vi.fn();
    const step = (name: string, fail = false) => async () => {
      order.push(name);
      if (fail) throw new Error(name);
    };
    await processQueueJob({ processQueue: step("queue"), matteTick: step("matte", true), publishShares: step("shares"), logger: { ...logger, warn } });
    expect(order).toEqual(["queue", "matte", "shares"]);
    expect(warn).toHaveBeenCalledWith("Studio matte tick failed", expect.anything());
    order.length = 0;
    await expect(processQueueJob({ processQueue: step("queue", true), matteTick: step("matte"), publishShares: step("shares"), logger })).rejects.toThrow("queue");
    expect(order).toEqual(["queue", "matte", "shares"]);
  });
});

describe.skipIf(!available)("matte tick and CPU gate against real Postgres", () => {
  const ctx = { db: undefined as unknown, logger } as unknown as PluginContext;
  const T = (name: string) => `${pg.db.namespace}.${name}`;
  let slot: Semaphore;
  /** Renders claimed in a test run until the test ends. */
  let endRenders: () => void;
  let rendersDone: Promise<void>;

  beforeEach(async () => {
    await pg.reset();
    (ctx as { db: unknown }).db = pg.db;
    slot = new Semaphore(1);
    rendersDone = new Promise((r) => (endRenders = r));
  });
  afterEach(() => endRenders());

  async function matteRow(waitedMin = 0): Promise<string> {
    const id = randomUUID();
    const params = { job: "matte", engine: "local-fast", editId: "e1", clipId: "c1", assetId: "v1", version: 1, in: 0, out: 4 };
    await pg.client.query(
      `INSERT INTO ${T("generations")} (id, group_id, company_id, provider, model, prompt, params, name, status, period, estimated_credits, created_at)
       VALUES ($1, $1, $2, 'local', 'local-fast', 'Background removal of clip', $3::jsonb, 'clip (cut-out)', 'matte_queued', $4, 0, now() - make_interval(mins => $5))`,
      [id, CO, JSON.stringify(params), currentPeriod(), waitedMin],
    );
    return id;
  }
  const status = async (id: string) => (await pg.db.query(`SELECT status, asset_id FROM ${T("generations")} WHERE id = $1`, [id]))[0];
  const render = (editId = "edit-1") => enqueueRender(ctx, { companyId: CO, editId, editRevision: 1, doc: DOC, preset: "9:16" });
  const renders = (claimAllowed = renderClaimAllowed(ctx, slot)) => createRenderRunner(ctx, { executor: async () => rendersDone.then(() => ({ assetId: "out" })), claimAllowed });

  it("the process-queue job resolves while the executor is still running", async () => {
    const id = await matteRow();
    const held = heldExecutor();
    const ticker = createMatteTicker(ctx, { executor: held.executor, slot });
    const job = processQueueJob({ processQueue: async () => undefined, matteTick: () => ticker.tick(), publishShares: async () => undefined, logger });
    await expect(Promise.race([job.then(() => "resolved"), new Promise((r) => setTimeout(() => r("hung"), 2000))])).resolves.toBe("resolved");
    expect(held.calls).toEqual([id]);
    expect((await status(id)).status).toBe("matte_running");
    held.finish();
    await ticker.settled();
    expect(await status(id)).toMatchObject({ status: "succeeded", asset_id: `cut-${id}` });
    expect(slot.active).toBe(0);
  });

  it("a render tick started between the matte check and the matte claim does not claim", async () => {
    const id = await matteRow();
    let pause!: () => void;
    let paused!: () => void;
    const atClaim = new Promise<void>((r) => (paused = r));
    const go = new Promise<void>((r) => (pause = r));
    const db = {
      namespace: pg.db.namespace,
      query: (sql: string, p?: unknown[]) => pg.db.query(sql, p),
      execute: async (sql: string, p?: unknown[]) => {
        if (/SET status = 'matte_running'/.test(sql)) {
          paused();
          await go;
        }
        return pg.db.execute(sql, p);
      },
    };
    const gated = { db, logger } as unknown as PluginContext;
    const held = heldExecutor();
    const ticker = createMatteTicker(gated, { executor: held.executor, slot });
    const tick = ticker.tick();
    await atClaim; // the check said yes (no render then); the claim has not run yet
    expect(slot.active).toBe(1); // taken before the check, still held
    const r = await render();
    const t = await renders().tick();
    expect(t).toMatchObject({ claimed: null });
    pause();
    expect((await tick).claimed).toBe(id);
    expect((await renders().tick()).claimed).toBeNull(); // the running matte row also blocks
    held.finish();
    await ticker.settled();
    expect((await renders().tick()).claimed).toBe(r.id);
  });

  it("a queued render wins over a fresh matte row", async () => {
    const id = await matteRow(1);
    const r = await render();
    const held = heldExecutor();
    const ticker = createMatteTicker(ctx, { executor: held.executor, slot });
    expect(await ticker.tick()).toMatchObject({ claimed: null });
    expect(slot.active).toBe(0);
    expect((await renders().tick()).claimed).toBe(r.id);
    expect(await ticker.tick()).toMatchObject({ claimed: null }); // a render is active
    expect((await status(id)).status).toBe("matte_queued");
  });

  it("a matte row that waited over 10 min wins once, then the render goes", async () => {
    const a = await matteRow(11);
    const b = await matteRow(12);
    const r = await render();
    const first = heldExecutor();
    const ticker = createMatteTicker(ctx, { executor: first.executor, slot });
    expect((await ticker.tick()).claimed).toBe(b); // oldest first
    first.finish();
    await ticker.settled();
    expect(await ticker.tick()).toMatchObject({ claimed: null }); // a is also old, but the same render is still waiting
    expect((await status(a)).status).toBe("matte_queued");
    expect((await renders().tick()).claimed).toBe(r.id);
  });

  it("without an executor the tick only recovers and never holds the slot", async () => {
    await matteRow();
    expect(await createMatteTicker(ctx, { slot }).tick()).toEqual({ recovered: 0, claimed: null });
    expect(slot.active).toBe(0);
  });
});

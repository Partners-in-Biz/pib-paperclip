/**
 * The shipped wiring of the daily purge (W1-24 review): every manifest job has a handler in the worker, and firing the
 * job by its key through the plugin test harness purges a 31-day row and leaves its hash.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { PURGE_JOB_KEY } from "../src/jobs.js";
import { tombstoneHash } from "../src/erase.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
let pg: PgHarness;
beforeAll(async () => { if (available) pg = await startPg(); }, 120_000);
afterAll(async () => { if (available) await pg?.stop(); });

describe.skipIf(!available)("purge job wiring", () => {
  it("every manifest job has a handler, and the job purges a 31-day row and keeps its hash", async () => {
    const harness = createTestHarness({ manifest });
    (harness.ctx as unknown as { db: unknown }).db = pg.ctx.db;
    await plugin.definition.setup(harness.ctx);
    expect(manifest.jobs?.map((j) => j.jobKey)).toContain(PURGE_JOB_KEY);
    const icp = randomUUID();
    await pg.client.query(`INSERT INTO ${NAMESPACE}.icps (id, company_id, name, created_by) VALUES ($1, 'co-1', 'I', 'test')`, [icp]);
    for (const [email, days] of [["old@old.test", 31], ["young@young.test", 5]] as const) {
      await pg.client.query(
        `INSERT INTO ${NAMESPACE}.candidates (id, company_id, icp_id, email, status, created_at) VALUES ($1, 'co-1', $2, $3, 'new', now() - ($4 || ' days')::interval)`,
        [randomUUID(), icp, email, String(days)],
      );
    }
    for (const job of manifest.jobs ?? []) await harness.runJob(job.jobKey);
    const left = (await pg.client.query(`SELECT email FROM ${NAMESPACE}.candidates`)).rows;
    expect(left).toEqual([{ email: "young@young.test" }]);
    const tombs = (await pg.client.query(`SELECT hash, reason FROM ${NAMESPACE}.tombstones`)).rows;
    expect(tombs).toEqual([{ hash: tombstoneHash("old@old.test"), reason: "purged" }]);
  });
});

/**
 * PAR-15786: every sprint `verification` writer merges one key in SQL (setVerificationKey), so a writer working from a
 * stale read cannot drop another writer's key. Runs on embedded Postgres with all migrations.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as db from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { createEnv } from "../src/service/common.js";
import { setVerifyFailure } from "../src/service/wordpress.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();

describe.skipIf(!available)("verification key merge on Postgres", () => {
  let pg: PgHarness;
  const verification = async () =>
    ((await pg.client.query(`SELECT verification FROM ${NAMESPACE}.sprints WHERE id = 'sp-1'`)).rows[0] as { verification: Record<string, unknown> }).verification;

  beforeAll(async () => {
    pg = await startPg();
    await pg.client.query(`INSERT INTO ${NAMESPACE}.sprints (id, company_id, name, site_url, site_name, start_date) VALUES ('sp-1', 'co-1', 'Acme', 'https://acme.co.za', 'Acme', '2026-11-01')`);
  }, 60_000);
  afterAll(async () => pg?.stop());
  beforeEach(async () => {
    await pg.client.query(`UPDATE ${NAMESPACE}.sprints SET verification = '{}'::jsonb WHERE id = 'sp-1'`);
  });

  it("two writers on different keys from stale reads keep both keys", async () => {
    const staleA = await db.getSprint(pg.ctx.db, "co-1", "sp-1");
    const staleB = await db.getSprint(pg.ctx.db, "co-1", "sp-1");
    expect(staleA?.verification).toEqual({});
    expect(staleB?.verification).toEqual({});
    expect(await db.setVerificationKey(pg.ctx.db, "co-1", "sp-1", "google", { token: "t" })).toBe(1);
    expect(await db.setVerificationKey(pg.ctx.db, "co-1", "sp-1", "bing", { verified: true })).toBe(1);
    expect(await verification()).toEqual({ google: { token: "t" }, bing: { verified: true } });
  });

  it("onlyIfUnset returns 0 and changes nothing once liveAt is set", async () => {
    expect(await db.setVerificationKey(pg.ctx.db, "co-1", "sp-1", "launch", { note: "a" }, { onlyIfUnset: "liveAt" })).toBe(1);
    expect(await db.setVerificationKey(pg.ctx.db, "co-1", "sp-1", "launch", { liveAt: "2026-11-02" })).toBe(1);
    expect(await db.setVerificationKey(pg.ctx.db, "co-1", "sp-1", "launch", { note: "b" }, { onlyIfUnset: "liveAt" })).toBe(0);
    expect(await verification()).toEqual({ launch: { liveAt: "2026-11-02" } });
  });

  it("a google write after a launch write keeps launch", async () => {
    await db.setVerificationKey(pg.ctx.db, "co-1", "sp-1", "launch", { liveAt: "2026-11-02" });
    await db.setVerificationKey(pg.ctx.db, "co-1", "sp-1", "google", { verifiedAt: "2026-11-03" });
    expect(await verification()).toEqual({ launch: { liveAt: "2026-11-02" }, google: { verifiedAt: "2026-11-03" } });
  });

  it("a shipped writer (setVerifyFailure) from a stale read keeps a key written after the read", async () => {
    const env = createEnv(pg.ctx);
    const stale = (await db.getSprint(pg.ctx.db, "co-1", "sp-1"))!;
    await db.setVerificationKey(pg.ctx.db, "co-1", "sp-1", "launch", { liveAt: "2026-11-02" });
    await setVerifyFailure(env, stale, "google", "boom");
    const v = await verification();
    expect(v.launch).toEqual({ liveAt: "2026-11-02" });
    expect((v.wpVerifyFailures as Record<string, { error: string }>).google.error).toBe("boom");
  });

  it("updateSprint refuses a verification key", async () => {
    await expect(db.updateSprint(pg.ctx.db, "co-1", "sp-1", { verification: {} })).rejects.toThrow(/setVerificationKey/);
  });
});

/**
 * PAR-15787: the site-live gate's SQL on embedded Postgres with all migrations: the selector the daily re-check works through
 * (gate-held sprints only, never a person's pause), the compare-and-set hold, and the field merge a person's "the site is live" uses.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as db from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();

describe.skipIf(!available)("site-live gate SQL on Postgres", () => {
  let pg: PgHarness;
  const row = async (id: string) =>
    (await pg.client.query(`SELECT status, paused_reason, verification FROM ${NAMESPACE}.sprints WHERE id = $1`, [id])).rows[0] as { status: string; paused_reason: string | null; verification: Record<string, Record<string, unknown>> };
  const insert = (id: string, status: string, verification: Record<string, unknown>, seeded = true) =>
    pg.client.query(
      `INSERT INTO ${NAMESPACE}.sprints (id, company_id, name, site_url, site_name, start_date, status, verification, seeded_at) VALUES ($1, 'co-1', $1, 'https://acme.co.za', $1, '2026-11-01', $2, $3::jsonb, $4)`,
      [id, status, JSON.stringify(verification), seeded ? "2026-11-01T00:00:00Z" : null],
    );

  beforeAll(async () => {
    pg = await startPg();
  }, 60_000);
  afterAll(async () => pg?.stop());
  beforeEach(async () => {
    await pg.client.query(`DELETE FROM ${NAMESPACE}.sprints`);
  });

  it("the waiting selector returns gate-held sprints only: not a person's pause, a running sprint or an unseeded one", async () => {
    await insert("held", "paused", { launch: { verdict: "waiting", pausedByGate: true }, google: { token: "t" } });
    await insert("person", "paused", { launch: { verdict: "waiting", pausedByGate: false } });
    await insert("plain-paused", "paused", {});
    await insert("running", "active", { launch: { verdict: "waiting", pausedByGate: true } });
    await insert("unseeded", "paused", { launch: { pausedByGate: true } }, false);
    expect((await db.listGateHeldSprints(pg.ctx.db)).map((s) => s.id)).toEqual(["held"]);
    // The daily job's own selector never picks a held sprint (it is paused).
    expect((await db.listRunnableSprints(pg.ctx.db)).map((s) => s.id)).toEqual(["running"]);
  });

  it("the hold is compare-and-set on the status read and on liveAt", async () => {
    await insert("sp-1", "active", { google: { token: "t" } });
    // The status changed under the check (a person paused it): nothing is held.
    expect(await db.holdSprintForLaunch(pg.ctx.db, "co-1", "sp-1", "pre_launch", "Waiting for launch: x", { verdict: "waiting", pausedByGate: true })).toBe(0);
    expect((await row("sp-1")).status).toBe("active");
    // A person marked it live meanwhile: nothing is held.
    await db.mergeLaunchFields(pg.ctx.db, "co-1", "sp-1", { liveAt: "2026-11-30T08:00:00Z" });
    expect(await db.holdSprintForLaunch(pg.ctx.db, "co-1", "sp-1", "active", "Waiting for launch: x", { verdict: "waiting", pausedByGate: true })).toBe(0);
    expect((await row("sp-1")).status).toBe("active");
    // Otherwise status, reason and the launch record move together; other keys stay.
    await insert("sp-2", "active", { google: { token: "t" } });
    expect(await db.holdSprintForLaunch(pg.ctx.db, "co-1", "sp-2", "active", "Waiting for launch: coming soon", { verdict: "waiting", pausedByGate: true })).toBe(1);
    const held = await row("sp-2");
    expect(held).toMatchObject({ status: "paused", paused_reason: "Waiting for launch: coming soon" });
    expect(held.verification).toEqual({ google: { token: "t" }, launch: { verdict: "waiting", pausedByGate: true } });
    expect((await db.listGateHeldSprints(pg.ctx.db)).map((s) => s.id)).toEqual(["sp-2"]);
  });

  it("mergeLaunchFields keeps the launch fields it does not name, and the check's onlyIfUnset write loses to it", async () => {
    await insert("sp-1", "paused", { launch: { verdict: "waiting", pausedByGate: true, waitingSince: "2026-11-01T08:00:00Z" }, bing: { verified: true } });
    expect(await db.mergeLaunchFields(pg.ctx.db, "co-1", "sp-1", { liveAt: "2026-11-30T08:00:00Z", override: { by: "user-peet" } })).toBe(1);
    expect((await row("sp-1")).verification).toEqual({
      bing: { verified: true },
      launch: { verdict: "waiting", pausedByGate: true, waitingSince: "2026-11-01T08:00:00Z", liveAt: "2026-11-30T08:00:00Z", override: { by: "user-peet" } },
    });
    expect(await db.setVerificationKey(pg.ctx.db, "co-1", "sp-1", "launch", { verdict: "waiting" }, { onlyIfUnset: "liveAt" })).toBe(0);
    expect((await row("sp-1")).verification.launch!.liveAt).toBe("2026-11-30T08:00:00Z");
  });
});

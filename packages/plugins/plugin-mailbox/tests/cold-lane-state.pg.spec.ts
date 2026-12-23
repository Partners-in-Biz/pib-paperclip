/** What the Mailbox announces about the cold lane (PAR-22271), on real Postgres. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIL_EVENTS, coldLaneIsOpen, readColdLaneState } from "@partnersinbiz/pib-plugin-kit";
import { announceColdLane, coldLaneState } from "../src/cold-lane-state.js";
import { addColdMailbox as addPaused, pauseColdMailbox, removeColdMailbox, resumeColdMailbox } from "../src/cold-lane-manage.js";
import { SqlStore } from "../src/db.js";
import { sendingDomains } from "../src/domain-health.js";
import { createEnv, type Env } from "../src/gmail/env.js";
import { CO, fakeHost, type FakeHost } from "./helpers/memory.js";
import { embeddedAvailable, startPg, type PgDb, type PgHarness } from "./helpers/pg.js";

/** A lane mailbox a person has already resumed: a new one is always paused. */
const addColdMailbox = async (...args: Parameters<typeof addPaused>) => resumeColdMailbox(args[0], args[1], args[2], (await addPaused(...args)).id);
const available = await embeddedAvailable();
const NOW = Date.parse("2026-12-22T07:00:00.000Z");

it.runIf(Boolean(process.env.CI) && process.getuid?.() !== 0)("runs its database tests under CI", () => expect(available).toBe(true));

describe.skipIf(!available)("cold lane state (real Postgres)", () => {
  let pg: PgHarness;
  let host: FakeHost;
  let env: Env;

  const envOn = async (db: PgDb, dryRun = true) => {
    const h = fakeHost();
    Object.assign(h.ctx, { db, activity: { log: vi.fn(async () => undefined) } });
    if (dryRun) await h.ctx.state.set({ scopeKind: "company", scopeId: CO, namespace: "mailbox-dry-run", stateKey: "setting" }, { dryRun: true });
    return { host: h, env: createEnv(h.ctx, new SqlStore(db), { now: () => NOW }) };
  };
  const announced = (on: FakeHost = host) => on.emitted.filter((event) => event.name === MAIL_EVENTS.coldLaneState).map((event) => readColdLaneState(event.payload)!);
  const check = (domain: string, status: "healthy" | "bad", checkedAt = new Date(NOW).toISOString()) =>
    env.store.upsertDomainCheck({
      company_id: CO, domain, status, source: "account", client_kind: null, client_ref: null, checked_at: checkedAt, first_checked_at: checkedAt, status_since: checkedAt, dmarc_none_since: null,
      result: { problems: status === "bad" ? [{ code: "spf_missing", severity: "bad", message: `${domain} has no SPF record.`, fix: "Add one." }] : [], sendReady: status === "healthy" },
    } as never);

  beforeAll(async () => {
    pg = await startPg();
  }, 180_000);
  beforeEach(async () => {
    await pg.reset();
    ({ host, env } = await envOn(pg.db));
  });
  afterAll(async () => {
    await pg?.stop();
  });

  it("a company with no lane mailbox announces nothing", async () => {
    expect(await coldLaneState(env, CO)).toBeNull();
    await announceColdLane(env, CO);
    expect(announced()).toEqual([]);
  });

  it("every change of the lane is announced: closed while new or paused, open once resumed, closed once removed", async () => {
    const box = await addColdMailbox(env, CO, "u-1", { address: "a@cold.co" });
    await pauseColdMailbox(env, CO, "u-1", box.id, "test");
    await resumeColdMailbox(env, CO, "u-1", box.id);
    await removeColdMailbox(env, CO, "u-1", box.id);
    expect(announced().map((s) => [s.open, s.transport, coldLaneIsOpen(s, NOW), s.domains.map((d) => d.domain)])).toEqual([
      [false, "mock", false, ["cold.co"]],
      [true, "mock", true, ["cold.co"]],
      [false, "mock", false, ["cold.co"]],
      [true, "mock", true, ["cold.co"]],
      [false, "mock", false, []],
    ]);
  });

  it("a live company has no transport, so its lane is never open", async () => {
    const live = await envOn(pg.db, false);
    await addColdMailbox(live.env, CO, "u-1", { address: "a@cold.co" });
    expect(announced(live.host)).toMatchObject([{ open: false, transport: null }, { open: false, transport: null }]);
  });

  it("carries the health of each lane domain: unchecked, healthy, bad and stale", async () => {
    await addColdMailbox(env, CO, "u-1", { address: "a@one.co" });
    await addColdMailbox(env, CO, "u-1", { address: "a@two.co" });
    expect((await coldLaneState(env, CO))!.domains).toMatchObject([{ domain: "one.co", status: "unknown" }, { domain: "two.co", status: "unknown" }]);
    await check("one.co", "bad");
    await check("two.co", "healthy", new Date(NOW - 30 * 86_400_000).toISOString());
    expect((await coldLaneState(env, CO))!.domains).toMatchObject([
      { domain: "one.co", status: "bad", reasons: ["one.co has no SPF record."], stale: false },
      { domain: "two.co", status: "healthy", stale: true },
    ]);
  });

  it("a lane domain is checked daily although its mailbox has no account", async () => {
    await addColdMailbox(env, CO, "u-1", { address: "a@one.co" });
    expect((await sendingDomains(env.store, CO)).map((d) => d.domain)).toContain("one.co");
  });

  it("a lane that cannot be read is announced closed", async () => {
    await addColdMailbox(env, CO, "u-1", { address: "a@one.co" });
    const broken = await envOn({ ...pg.db, query: async () => { throw new Error("lane unreadable"); } } as unknown as PgDb);
    await announceColdLane(broken.env, CO);
    expect(announced(broken.host)).toMatchObject([{ open: false, transport: null, reason: "The cold sending lane could not be read." }]);
  });

  it("an unreadable dry-run setting is announced closed", async () => {
    await addColdMailbox(env, CO, "u-1", { address: "a@one.co" });
    host.ctx.state.get = async () => { throw new Error("state unreadable"); };
    expect(await coldLaneState(env, CO)).toMatchObject({ open: false });
  });

  it("a failed emit does not fail the change that caused it", async () => {
    host.ctx.events.emit = async () => { throw new Error("bus down"); };
    await expect(addColdMailbox(env, CO, "u-1", { address: "a@one.co" })).resolves.toMatchObject({ address: "a@one.co" });
  });
});

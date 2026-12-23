/**
 * The cold lane on real Postgres (PAR-22264): reservations that arrive together, the ramp under a fake clock, the pause after hard
 * bounces, what a person may change, and that a lane mailbox is never an ordinary sender.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COLD_SPACING_MS, laneDay, listColdMailboxes, reserveColdSlot, type ColdReservation } from "../src/cold-lane.js";
import { addColdMailbox as addPaused, coldLaneView, pauseColdMailbox, pauseForHardBounces, removeColdMailbox, resumeColdMailbox, setColdCeiling } from "../src/cold-lane-manage.js";
import { loadMailboxConfig } from "../src/config.js";
import { SqlStore } from "../src/db.js";
import { defaultMailboxes } from "../src/delegations.js";
import { createEnv, type Env } from "../src/gmail/env.js";
import { syncAccount, triageRunFor } from "../src/gmail/sync.js";
import { NAMESPACE } from "../src/namespace.js";
import { pickSender } from "../src/pick-sender.js";
import { FakeGmail } from "./helpers/fake-gmail.js";
import { fakeHost } from "./helpers/memory.js";
import { embeddedAvailable, startPg, type PgDb, type PgHarness } from "./helpers/pg.js";
import { sealedTokens } from "./helpers/setup.js";

/** A lane mailbox a person has already resumed: a new one is always paused. */
const addColdMailbox = async (...args: Parameters<typeof addPaused>) => resumeColdMailbox(args[0], args[1], args[2], (await addPaused(...args)).id);
const available = await embeddedAvailable();
const CO = "co-1";
const OTHER = "co-2";
const LANE = "lane@cold.co";
const NINE = Date.parse("2026-12-22T07:00:00.000Z");
const MINUTE = 60_000;

it.runIf(Boolean(process.env.CI) && process.getuid?.() !== 0)("runs its database tests under CI", () => expect(available).toBe(true));

describe.skipIf(!available)("cold lane (real Postgres)", () => {
  let pg: PgHarness;
  let connections: PgDb[];
  let store: SqlStore;
  let env: Env;
  let log: ReturnType<typeof vi.fn>;

  const sql = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pg.client.query(text, params)).rows as T[];
  const account = async (id: string, address: string, company = CO, isDefault = false) => {
    await store.insertAccount({ id, companyId: company, provider: "gmail", address, ownerUserId: null, isDefault });
    await sql(`UPDATE ${NAMESPACE}.accounts SET status = 'connected', token_sealed = 'sealed' WHERE id = $1`, [id]);
    return (await store.getAccount(company, id))!;
  };
  const request = (key: string, mailboxId: string) => ({ companyId: CO, mailboxId, sendKey: key, enrollmentId: `enr-${key}`, campaignId: "camp-1", stepKind: "first" as const });
  const reserve = (key: string, mailboxId: string, at: number, db: PgDb = pg.db) => reserveColdSlot(db, request(key, mailboxId), () => new Date(at));
  /** One send on each of these lane days. */
  const sentOn = async (mailboxId: string, days: string[]) => {
    for (const day of days) {
      await sql(`INSERT INTO ${NAMESPACE}.cold_sends (company_id, mailbox_id, lane_day, slot, send_key, enrollment_id, campaign_id, step_kind, reserved_at) VALUES ($1, $2, $3, 1, $4, 'e', 'camp-1', 'first', $5)`, [CO, mailboxId, day, `old-${day}`, `${day}T08:00:00Z`]);
    }
  };
  const daysBefore = (at: number, ...ago: number[]) => ago.map((n) => laneDay(new Date(at - n * 86_400_000)));
  const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
  const kinds = (results: ColdReservation[]) => results.map((r) => (r.kind === "wait" ? r.reason : r.kind));

  beforeAll(async () => {
    pg = await startPg();
    connections = await Promise.all(range(0, 20).map(() => pg.connect()));
  }, 180_000);

  beforeEach(async () => {
    await pg.reset();
    store = new SqlStore(pg.db);
    const host = fakeHost();
    log = vi.fn(async () => undefined);
    Object.assign(host.ctx, { db: pg.db, activity: { log } });
    env = createEnv(host.ctx, store, { now: () => NINE });
  });

  afterAll(async () => {
    await pg?.stop();
  });

  describe("reservations", () => {
    it("20 at once against a cap of 10 give exactly 10", async () => {
      const box = await addColdMailbox(env, CO, "u-1", { address: LANE });
      // Each request has its own clock, five minutes from the next, so only the cap can stop one.
      const results = await Promise.all(connections.map((db, i) => reserve(`k${i}`, box.id, NINE + i * COLD_SPACING_MS, db)));
      expect(results.filter((r) => r.kind === "reserved")).toHaveLength(10);
      expect(kinds(results).filter((k) => k === "cap")).toHaveLength(10);
      expect((await sql<{ slot: number }>(`SELECT slot FROM ${NAMESPACE}.cold_sends ORDER BY slot`)).map((r) => r.slot)).toEqual(range(1, 10));
    });

    it("requests at the same moment on one mailbox: one gets it, the others wait five minutes; another mailbox is free", async () => {
      const box = await addColdMailbox(env, CO, "u-1", { address: LANE });
      const second = await addColdMailbox(env, CO, "u-1", { address: "two@cold.co" });
      const results = await Promise.all(connections.map((db, i) => reserve(`k${i}`, box.id, NINE, db)));
      expect(results.filter((r) => r.kind === "reserved")).toHaveLength(1);
      expect(results.filter((r) => r.kind !== "reserved")).toEqual(Array(19).fill({ kind: "wait", reason: "spacing", retryAt: new Date(NINE + COLD_SPACING_MS).toISOString() }));
      expect(await reserve("k-second", second.id, NINE)).toMatchObject({ kind: "reserved" });
      expect(await reserve("late", box.id, NINE + COLD_SPACING_MS - 1)).toMatchObject({ kind: "wait", reason: "spacing" });
      expect(await reserve("late", box.id, NINE + COLD_SPACING_MS)).toMatchObject({ kind: "reserved", slot: 2 });
    });

    it("the same send asked for many times at once holds one slot", async () => {
      const box = await addColdMailbox(env, CO, "u-1", { address: LANE });
      const results = await Promise.all(connections.map((db) => reserve("same", box.id, NINE, db)));
      expect(results.every((r) => r.kind === "reserved" && r.slot === 1)).toBe(true);
      expect(results.filter((r) => r.kind === "reserved" && !r.existing)).toHaveLength(1);
    });

    it.each([
      ["day 1", 0, 10],
      ["day 5", 4, 10],
      ["day 6", 5, 15],
      ["day 10", 9, 15],
      ["day 11", 10, 20],
      ["day 15", 14, 20],
      ["day 16", 15, 25],
      ["day 41", 40, 25],
    ])("sending %s: %i earlier days allow %i", async (_name, earlier, cap) => {
      const box = await addColdMailbox(env, CO, "u-1", { address: LANE });
      await sentOn(box.id, daysBefore(NINE, ...range(1, earlier)));
      let at = NINE;
      for (let i = 0; i < cap; i += 1, at += COLD_SPACING_MS) expect(await reserve(`k${i}`, box.id, at)).toMatchObject({ kind: "reserved", slot: i + 1 });
      // The next lane day opens at 22:05 UTC.
      expect(await reserve("over", box.id, at)).toEqual({ kind: "wait", reason: "cap", retryAt: "2026-12-22T22:05:00.000Z" });
    });

    it("14 days without a send start the ramp again; 13 do not", async () => {
      const idle = await addColdMailbox(env, CO, "u-1", { address: LANE });
      const view = async () => (await coldLaneView(env, CO, new Date(NINE))).mailboxes[0]!;
      await sentOn(idle.id, daysBefore(NINE, ...range(14, 15)));
      expect(await view()).toMatchObject({ sendingDay: 16, capToday: 25 });
      await sql(`DELETE FROM ${NAMESPACE}.cold_sends WHERE lane_day = $1`, daysBefore(NINE, 14));
      expect(await view()).toMatchObject({ sendingDay: 1, capToday: 10 });
    });

    it("a lower ceiling wins over the ramp, and counts what already went", async () => {
      const box = await addColdMailbox(env, CO, "u-1", { address: LANE, ceiling: 2 });
      expect(await reserve("a", box.id, NINE)).toMatchObject({ kind: "reserved" });
      expect(await reserve("b", box.id, NINE + COLD_SPACING_MS)).toMatchObject({ kind: "reserved" });
      expect(await reserve("c", box.id, NINE + 2 * COLD_SPACING_MS)).toMatchObject({ kind: "wait", reason: "cap" });
      await setColdCeiling(env, CO, "u-1", box.id, 3);
      expect(await reserve("c", box.id, NINE + 2 * COLD_SPACING_MS)).toMatchObject({ kind: "reserved", slot: 3 });
    });

    it("keeps the spacing across midnight: nothing is reserved in the first five minutes of a day", async () => {
      const box = await addColdMailbox(env, CO, "u-1", { address: LANE });
      const midnight = Date.parse("2026-12-22T22:00:00.000Z");
      expect(await reserve("before", box.id, midnight - 1)).toMatchObject({ kind: "reserved", laneDay: "2026-12-22" });
      expect(await reserve("after", box.id, midnight)).toEqual({ kind: "wait", reason: "day_change", retryAt: "2026-12-22T22:05:00.000Z" });
      expect(await reserve("after", box.id, midnight + COLD_SPACING_MS)).toMatchObject({ kind: "reserved", laneDay: "2026-12-23", slot: 1 });
    });

    it("refuses a paused, a removed, an unknown and another company's mailbox", async () => {
      const box = await addColdMailbox(env, CO, "u-1", { address: LANE });
      const theirs = await addColdMailbox(env, OTHER, "u-2", { address: LANE });
      await pauseColdMailbox(env, CO, "u-1", box.id, null);
      expect(await reserve("a", box.id, NINE)).toEqual({ kind: "refused", reason: "paused" });
      await removeColdMailbox(env, CO, "u-1", box.id);
      expect(await reserve("a", box.id, NINE)).toEqual({ kind: "refused", reason: "removed" });
      expect(await reserve("a", theirs.id, NINE)).toEqual({ kind: "refused", reason: "unknown_mailbox" });
      expect(await reserve("a", "nope", NINE)).toEqual({ kind: "refused", reason: "unknown_mailbox" });
    });
  });

  describe("isolation from ordinary mail", () => {
    it("a lane mailbox as the only connected account is not the default account", async () => {
      await account("acc-lane", LANE);
      await sql(`INSERT INTO ${NAMESPACE}.cold_mailboxes (id, company_id, address, account_id) VALUES ('mb-1', $1, $2, 'acc-lane')`, [CO, LANE]);
      expect(await store.defaultAccount(CO)).toBeNull();
      const own = await account("acc-own", "hello@ours.co");
      expect((await store.defaultAccount(CO))?.id).toBe(own.id);
    });

    it("cannot be made the default, and the default of before stays", async () => {
      await account("acc-own", "hello@ours.co", CO, true);
      await account("acc-lane", LANE);
      await addColdMailbox(env, CO, "u-1", { address: LANE });
      await expect(store.setDefaultAccount(CO, "acc-lane")).rejects.toThrow(/cold sending lane/);
      expect((await store.listAccounts(CO)).filter((a) => a.is_default).map((a) => a.id)).toEqual(["acc-own"]);
      await account("acc-two", "two@ours.co");
      await store.setDefaultAccount(CO, "acc-two");
      expect((await store.listAccounts(CO)).filter((a) => a.is_default).map((a) => a.id)).toEqual(["acc-two"]);
    });

    it("is refused as the sender of a normal campaign, by name and when nothing is named", async () => {
      await account("acc-lane", LANE);
      await addColdMailbox(env, CO, "u-1", { address: LANE });
      const loaded = await loadMailboxConfig(env.ctx, CO);
      const campaign = { context: { plugin: "partnersinbiz.campaigns", kind: "campaign", id: "camp-9" }, marketing: true };
      expect(await pickSender(env, loaded, CO, { ...campaign, from: LANE } as never, { send: true })).toMatchObject({ kind: "failed", problem: expect.stringMatching(/cold sending lane/) });
      expect((await pickSender(env, loaded, CO, campaign as never, { send: true })).account ?? null).toBeNull();
      // The same account outside the lane may.
      await removeColdMailbox(env, CO, "u-1", (await listColdMailboxes(pg.db, CO))[0]!.id);
      expect((await pickSender(env, loaded, CO, { ...campaign, from: LANE } as never, { send: true })).account?.id).toBe("acc-lane");
    });

    it("an address added before it is connected is never inserted as the default, and is linked on connecting", async () => {
      await addColdMailbox(env, CO, "u-1", { address: LANE });
      const row = await account("acc-lane", "Lane@Cold.co", CO, true);
      expect(row).toMatchObject({ is_default: false, cold_lane: true });
      expect(defaultMailboxes([row])).toEqual([]);
      await store.linkColdMailbox(CO, "acc-lane");
      expect(await listColdMailboxes(pg.db, CO)).toMatchObject([{ account_id: "acc-lane" }]);
    });

    it("a removed mailbox that never sent is ordinary again; one that sent cold mail stays out", async () => {
      await account("acc-lane", LANE);
      const box = await addColdMailbox(env, CO, "u-1", { address: LANE });
      await removeColdMailbox(env, CO, "u-1", box.id);
      expect((await store.defaultAccount(CO))?.id).toBe("acc-lane");
      await sentOn(box.id, ["2026-12-01"]);
      expect(await store.defaultAccount(CO)).toBeNull();
    });

    it("the same address in another company is not affected", async () => {
      await addColdMailbox(env, OTHER, "u-2", { address: LANE });
      await account("acc-mine", LANE);
      expect((await store.defaultAccount(CO))?.id).toBe("acc-mine");
    });
  });

  describe("what a person changes", () => {
    it("refuses another company's account id, the default, a client's mailbox, a send-only provider and a different address", async () => {
      await account("acc-theirs", LANE, OTHER);
      await expect(addColdMailbox(env, CO, "u-1", { address: LANE, accountId: "acc-theirs" })).rejects.toThrow(/Mailbox not found/);
      await account("acc-own", "hello@ours.co", CO, true);
      await expect(addColdMailbox(env, CO, "u-1", { address: "hello@ours.co" })).rejects.toThrow(/default mailbox/);
      await account("acc-client", "info@client.co");
      await store.setAccountClient(CO, "acc-client", { clientKind: "company", clientRef: "c-1" });
      await expect(addColdMailbox(env, CO, "u-1", { address: "info@client.co" })).rejects.toThrow(/belongs to a client/);
      for (const provider of ["resend", "ses"]) {
        await store.insertAccount({ id: `acc-${provider}`, companyId: CO, provider, address: `${provider}@ours.co`, ownerUserId: null, isDefault: false });
        await expect(addColdMailbox(env, CO, "u-1", { address: `${provider}@ours.co` })).rejects.toThrow(/send-only provider/);
      }
      await expect(addColdMailbox(env, CO, "u-1", { address: LANE, accountId: "acc-own" })).rejects.toThrow(/another address/);
      expect(await listColdMailboxes(pg.db, CO)).toEqual([]);
      expect(log).not.toHaveBeenCalled();
    });

    it("adding a removed address brings its row and its history back; adding it twice is refused", async () => {
      const box = await addColdMailbox(env, CO, "u-1", { address: LANE, ceiling: 12 });
      await expect(addColdMailbox(env, CO, "u-1", { address: LANE })).rejects.toThrow(/already a lane mailbox/);
      await sentOn(box.id, daysBefore(NINE, 1, 2));
      await removeColdMailbox(env, CO, "u-1", box.id);
      expect(await addColdMailbox(env, CO, "u-1", { address: " LANE@cold.co " })).toMatchObject({ id: box.id, status: "active", ceiling: 12 });
      expect((await coldLaneView(env, CO, new Date(NINE))).mailboxes).toMatchObject([{ id: box.id, sendingDay: 3 }]);
    });

    it("logs every change with who made it, and refuses a change that does not fit the status", async () => {
      const box = await addColdMailbox(env, CO, "u-1", { address: LANE });
      await expect(resumeColdMailbox(env, CO, "u-1", box.id)).rejects.toThrow(/not paused/);
      await pauseColdMailbox(env, CO, "u-1", box.id, "holiday");
      await expect(pauseColdMailbox(env, CO, "u-1", box.id, null)).rejects.toThrow(/paused/);
      await resumeColdMailbox(env, CO, "u-1", box.id);
      await setColdCeiling(env, CO, "u-1", box.id, 5);
      for (const bad of [0, 26, 2.5, "5", null, undefined]) await expect(setColdCeiling(env, CO, "u-1", box.id, bad)).rejects.toThrow(/1 to 25/);
      await removeColdMailbox(env, CO, "u-1", box.id);
      await expect(setColdCeiling(env, CO, "u-1", box.id, 6)).rejects.toThrow(/removed/);
      await expect(pauseColdMailbox(env, OTHER, "u-2", box.id, null)).rejects.toThrow(/not found/);
      expect(log.mock.calls.map(([entry]) => [entry.companyId, entry.entityId, entry.metadata.action, entry.metadata.by])).toEqual(["add", "resume", "pause", "resume", "ceiling", "remove"].map((action) => [CO, box.id, action, "u-1"]));
    });
  });

  describe("hard bounces", () => {
    const DAY = 86_400_000;
    /** We mailed this address, and a failure notice about it came in `ago` milliseconds before NINE. */
    const bounced = async (id: string, email: string, ago: number, over: { subject?: string } = {}) => {
      await store.recordSendFailure({ key: `send-${id}`, companyId: CO, sourcePlugin: "partnersinbiz.campaigns", accountId: "acc-lane", fromAddress: LANE, to: [{ email }], subject: "s", context: { plugin: "p", kind: "k", id }, request: {} } as never, "x", true, []);
      await sql(`UPDATE ${NAMESPACE}.send_requests SET status = 'sent', sent_at = now(), permanent = false WHERE key = $1`, [`send-${id}`]);
      await sql(`INSERT INTO ${NAMESPACE}.messages (id, company_id, account_id, subject, direction, status, received_at, bounce) VALUES ($1, $2, 'acc-lane', $3, 'inbound', 'synced', $4, $5::jsonb)`, [id, CO, over.subject ?? "Delivery Status Notification (Failure)", new Date(NINE - ago).toISOString(), JSON.stringify({ recipients: [email], rfcIds: [] })]);
    };
    const boot = async () => {
      const row = await account("acc-lane", LANE);
      const box = await addColdMailbox(env, CO, "u-1", { address: LANE });
      await sql(`UPDATE ${NAMESPACE}.cold_mailboxes SET updated_at = $1`, [new Date(NINE - 30 * DAY).toISOString()]);
      log.mockClear();
      return { row, box };
    };
    const status = async () => (await listColdMailboxes(pg.db, CO))[0]!;

    it("three in seven days pause the mailbox, log it, and stop reservations", async () => {
      const { row, box } = await boot();
      await bounced("b1", "a@x.co", 6 * DAY);
      await bounced("b2", "b@x.co", 1 * DAY);
      expect(await pauseForHardBounces(env, row, new Date(NINE))).toBe(false);
      await bounced("b3", "c@x.co", MINUTE);
      expect(await pauseForHardBounces(env, row, new Date(NINE))).toBe(true);
      expect(await status()).toMatchObject({ status: "paused", pause_reason: "3 hard bounces in 7 days" });
      expect(log).toHaveBeenCalledTimes(1);
      expect(await reserve("k", box.id, NINE)).toEqual({ kind: "refused", reason: "paused" });
      expect(await pauseForHardBounces(env, row, new Date(NINE))).toBe(false);
    });

    it("a normal sync that brings in the third bounce pauses the mailbox", async () => {
      const gmail = new FakeGmail();
      await account("acc-lane", gmail.email);
      await sql(`UPDATE ${NAMESPACE}.accounts SET token_sealed = $1`, [sealedTokens()]);
      await addColdMailbox(env, CO, "u-1", { address: gmail.email });
      await sql(`UPDATE ${NAMESPACE}.cold_mailboxes SET updated_at = now() - interval '30 days'`);
      const live = createEnv(env.ctx, store, { fetch: gmail.fetch });
      const loaded = await loadMailboxConfig(live.ctx, CO);
      const sync = async () => syncAccount(live, loaded, (await store.getAccount(CO, "acc-lane"))!, await triageRunFor(live, loaded));
      const bounce = async (n: number) => {
        await store.recordSendFailure({ key: `s${n}`, companyId: CO, sourcePlugin: "partnersinbiz.campaigns", accountId: "acc-lane", fromAddress: gmail.email, to: [{ email: `p${n}@x.co` }], subject: "s", context: { plugin: "p", kind: "k", id: `${n}` }, request: {} } as never, "x", true, []);
        await sql(`UPDATE ${NAMESPACE}.send_requests SET status = 'sent', sent_at = now(), permanent = false WHERE key = $1`, [`s${n}`]);
        gmail.addMessage({ id: `b${n}`, headers: { From: "mailer-daemon@googlemail.com", Subject: "Delivery Status Notification (Failure)", "X-Failed-Recipients": `p${n}@x.co` } });
      };
      await bounce(1);
      await bounce(2);
      await sync();
      expect(await status()).toMatchObject({ status: "active" });
      await bounce(3);
      await sync();
      expect(await status()).toMatchObject({ status: "paused", pause_reason: "3 hard bounces in 7 days" });
    });

    it("an older bounce, the same person twice and a temporary failure do not count", async () => {
      const { row } = await boot();
      await bounced("b1", "a@x.co", 8 * DAY);
      await bounced("b2", "b@x.co", 2 * DAY);
      await bounced("b3", "b@x.co", 1 * DAY);
      await bounced("b4", "c@x.co", MINUTE);
      await bounced("b5", "d@x.co", MINUTE, { subject: "Delivery Status Notification (Delay)" });
      expect(await pauseForHardBounces(env, row, new Date(NINE))).toBe(false);
      expect(await status()).toMatchObject({ status: "active" });
    });

    it("after a person resumes it, only new bounces count", async () => {
      const { row, box } = await boot();
      for (const n of [1, 2, 3]) await bounced(`b${n}`, `p${n}@x.co`, n * DAY);
      expect(await pauseForHardBounces(env, row, new Date(NINE))).toBe(true);
      await resumeColdMailbox(env, CO, "u-1", box.id);
      await sql(`UPDATE ${NAMESPACE}.cold_mailboxes SET updated_at = $1`, [new Date(NINE - MINUTE).toISOString()]);
      expect(await pauseForHardBounces(env, row, new Date(NINE))).toBe(false);
    });
  });
});

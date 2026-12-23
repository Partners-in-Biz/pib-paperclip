/**
 * The cold send path end to end on real Postgres (PAR-22268): the window, the caps under parallel requests, rotation, follow-ups on
 * their own mailbox, an uncertain send, stale checks, and that nothing but the mock outbox ever takes a cold email.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIL_EVENTS, type ColdSend, type MailSendRequested } from "@partnersinbiz/pib-plugin-kit";
import { COLD_SPACING_MS, laneDay, reserveColdSlot } from "../src/cold-lane.js";
import { addColdMailbox as addPaused, pauseColdMailbox, removeColdMailbox, resumeColdMailbox } from "../src/cold-lane-manage.js";
import { COLD_CLIENT_REFUSED, COLD_MAILBOX_REMOVED, COLD_NO_FIRST_STEP, COLD_NO_WINDOW, COLD_RETRY_REFUSED } from "../src/cold-send.js";
import { SqlStore } from "../src/db.js";
import { dryRunOutbox, forgetDryRunOutboxes } from "../src/dry-run.js";
import { createEnv, type Env } from "../src/gmail/env.js";
import { handleSendRequested, retrySend, type SendResult } from "../src/gmail/send.js";
import { replyContextFor } from "../src/gmail/triage.js";
import type { MessageRow } from "../src/gmail/types.js";
import { NAMESPACE } from "../src/namespace.js";
import { COLD_REFUSED } from "../src/pick-sender.js";
import { addEspDomain, API_KEY, espSetup, marketing, sendEvent, SES_ON, sesSetup, WEBHOOK_SECRET } from "./helpers/esp.js";
import { CO, fakeHost, type FakeHost } from "./helpers/memory.js";
import { embeddedAvailable, startPg, type PgDb, type PgHarness } from "./helpers/pg.js";

/** A lane mailbox a person has already resumed: a new one is always paused. */
const addColdMailbox = async (...args: Parameters<typeof addPaused>) => resumeColdMailbox(args[0], args[1], args[2], (await addPaused(...args)).id);
const available = await embeddedAvailable();
/** Tuesday 09:00 in Johannesburg: the window has just opened. It closes at 16:30. */
const NINE = Date.parse("2026-12-22T07:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const iso = (at: number) => new Date(at).toISOString();
const range = (count: number) => Array.from({ length: count }, (_, i) => i);

it.runIf(Boolean(process.env.CI) && process.getuid?.() !== 0)("runs its database tests under CI", () => expect(available).toBe(true));

describe.skipIf(!available)("cold send path (real Postgres)", () => {
  let pg: PgHarness;
  let connections: PgDb[];
  let host: FakeHost;
  let env: Env;
  let clock: number;

  const sql = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pg.client.query(text, params)).rows as T[];
  const count = async (table: string) => Number((await sql<{ n: string }>(`SELECT count(*) AS n FROM ${NAMESPACE}.${table}`))[0]!.n);
  const envOn = async (db: PgDb, now: () => number, dryRun = true) => {
    const h = fakeHost();
    Object.assign(h.ctx, { db, activity: { log: vi.fn(async () => undefined) } });
    if (dryRun) await h.ctx.state.set({ scopeKind: "company", scopeId: CO, namespace: "mailbox-dry-run", stateKey: "setting" }, { dryRun: true });
    return { host: h, env: createEnv(h.ctx, new SqlStore(db), { now }) };
  };
  const lane = async (...names: string[]) => {
    const boxes = [];
    for (const name of names) boxes.push(await addColdMailbox(env, CO, "u-1", { address: `${name}@cold.co` }));
    return boxes;
  };
  const cold = (enrollment: string, step: ColdSend["step"], facts: Partial<ColdSend> = {}, at = clock, overrides: Partial<MailSendRequested> = {}): MailSendRequested =>
    marketing({
      key: `campaigns:step:${enrollment}:${step === "first" ? 1 : 2}`,
      cold: true,
      // `marketing()` is a client's email; the lane only takes the company's own.
      context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: enrollment, clientKind: null, clientRef: null },
      coldSend: { timeZones: ["Africa/Johannesburg"], checkedAt: iso(at), campaignId: "camp-1", enrollmentId: enrollment, step, poolDailyCap: null, ...facts },
      ...overrides,
    });
  const send = (request: MailSendRequested, on: Env = env) => handleSendRequested(on, sendEvent(request)) as unknown as Promise<SendResult>;
  const outbox = () => dryRunOutbox(CO).sent;
  const from = (key: string) => outbox().find((s) => s.email.idempotencyKey === `${CO}:${key}`)?.email.from;
  /** The request waits: nothing is reserved, claimed or stored, and it is asked again at `retryAt`. */
  const expectWaiting = async (result: SendResult, retryAt: string, reserved = 0) => {
    expect(result).toMatchObject({ status: "failed", permanent: false, retryAt });
    expect(await count("cold_sends")).toBe(reserved);
    expect(await count("send_requests")).toBe(reserved);
    expect(await count("inbox")).toBe(reserved);
    expect(outbox()).toHaveLength(reserved);
  };

  beforeAll(async () => {
    pg = await startPg();
    connections = await Promise.all(range(20).map(() => pg.connect()));
  }, 180_000);

  beforeEach(async () => {
    await pg.reset();
    forgetDryRunOutboxes();
    clock = NINE;
    ({ host, env } = await envOn(pg.db, () => clock));
  });

  afterAll(async () => {
    await pg?.stop();
  });

  describe("refused", () => {
    it("a live company has no transport: refused for good with an active mailbox, inside the window, and nothing is reserved", async () => {
      await lane("a");
      const live = await envOn(pg.db, () => clock, false);
      const network = vi.spyOn(globalThis, "fetch");
      expect(await send(cold("e1", "first"), live.env)).toMatchObject({ status: "failed", permanent: true, error: COLD_REFUSED });
      expect(network).not.toHaveBeenCalled();
      network.mockRestore();
      expect(await count("cold_sends")).toBe(0);
      expect(outbox()).toHaveLength(0);
    });

    it("a throw while reading the lane, or the dry-run setting, refuses", async () => {
      await lane("a");
      const broken = await envOn({ ...pg.db, query: async (text: string, params?: unknown[]) => {
        if (text.includes("cold_")) throw new Error("lane unreadable");
        return pg.db.query(text, params);
      } } as PgDb, () => clock);
      expect(await send(cold("e1", "first"), broken.env)).toMatchObject({ permanent: true, error: COLD_REFUSED });
      const noSetting = await envOn(pg.db, () => clock);
      const get = noSetting.host.ctx.state.get.bind(noSetting.host.ctx.state);
      noSetting.host.ctx.state.get = async (key) => {
        if (key.namespace === "mailbox-dry-run") throw new Error("state unreadable");
        return get(key);
      };
      expect(await send(cold("e2", "first"), noSetting.env)).toMatchObject({ permanent: true, error: COLD_REFUSED });
      expect(outbox()).toHaveLength(0);
    });

    it.each([
      ["no facts at all", undefined],
      ["no enrollment id", { enrollmentId: "" }],
      ["no campaign id", { campaignId: "" }],
      ["an unreadable check time", { checkedAt: "soon" }],
      ["an unknown step", { step: "third" as never }],
      ["a cap that is not a number", { poolDailyCap: "5" as never }],
    ])("%s", async (_name, facts) => {
      await lane("a");
      const request = cold("e1", "first", facts ?? {});
      if (!facts) delete request.coldSend;
      expect(await send(request)).toMatchObject({ permanent: true, error: COLD_REFUSED });
      expect(await count("cold_sends")).toBe(0);
      expect(outbox()).toHaveLength(0);
    });

    it("zones that share no hour, and a follow-up that never had a first email", async () => {
      await lane("a");
      expect(await send(cold("e1", "first", { timeZones: [] }))).toMatchObject({ permanent: true, error: COLD_NO_WINDOW });
      expect(await send(cold("e2", "follow_up"))).toMatchObject({ permanent: true, error: COLD_NO_FIRST_STEP });
      expect(await count("cold_sends")).toBe(0);
    });

    it.each([
      ["first", {}],
      ["first", { from: "owner@acme.co" }],
      ["follow_up", {}],
    ] as const)("a client's %s step (%j): the lane is the company's own, so nothing is reserved or sent", async (step, overrides) => {
      await lane("a");
      if (step === "follow_up") {
        expect(await send(cold("e1", "first"))).toMatchObject({ status: "sent" });
        clock += DAY;
      }
      const before = outbox().length;
      const request = cold("e1", step, {}, clock, { ...overrides, context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: "e1", clientKind: "company", clientRef: "acme" } });
      expect(await send(request)).toMatchObject({ status: "failed", permanent: true, error: COLD_CLIENT_REFUSED });
      expect(await count("cold_sends")).toBe(before);
      expect(await count("cold_assignments")).toBe(before);
      expect(outbox()).toHaveLength(before);
    });

    it("a suppressed lead takes no slot", async () => {
      await lane("a");
      const blocked = vi.spyOn(env.store, "suppressionsFor").mockResolvedValue([{ email: "ann@x.co", scope: "all", sender_key: null, reason: "manual" }] as never);
      expect(await send(cold("e1", "first"))).toMatchObject({ permanent: true, suppressed: [{ email: "ann@x.co" }] });
      blocked.mockRestore();
      expect(await count("cold_sends")).toBe(0);
    });
  });

  describe.each(["gmail", "transactional", "marketing"] as const)("prefer = %s, with a provider and a default account ready to send", (prefer) => {
    describe.each(["resend", "ses"] as const)("%s", (provider) => {
      it.each([
        ["empty", 0],
        ["paused", 0],
        ["full", 1],
        ["unreadable", 0],
        ["open", 1],
      ] as const)("lane %s: never the provider, never the default account", async (state, recorded) => {
        const t = provider === "ses" ? sesSetup({ esp: { ...SES_ON.esp, prefer } }) : espSetup({ esp: { enabled: true, apiKey: API_KEY, webhookSecret: WEBHOOK_SECRET, ratePerSecond: 10, prefer } });
        await addEspDomain(t, provider === "ses" ? { provider: "ses" } : {});
        // The lane lives in the real database, everything else in the memory host.
        const memory = t.env.ctx.db;
        const isLane = (text: string) => /\.cold_(mailboxes|sends|assignments)/.test(text);
        t.env.ctx.db = {
          ...memory,
          query: async (text: string, params?: unknown[]) => {
            if (!isLane(text)) return memory.query(text, params);
            if (state === "unreadable") throw new Error("lane unreadable");
            return pg.db.query(text, params);
          },
          execute: async (text: string, params?: unknown[]) => (isLane(text) ? pg.db.execute(text, params) : memory.execute(text, params)),
        } as typeof memory;
        const on: Env = { ...t.env, now: () => clock };
        const network = vi.spyOn(globalThis, "fetch");
        const nothingLeft = () => {
          expect("provider" in t ? t.provider.sent : t.ses.sends).toHaveLength(0);
          expect(t.gmail.sent).toHaveLength(0);
          expect(t.gmail.calls).toHaveLength(0);
          expect(network).not.toHaveBeenCalled();
        };
        if (state !== "empty") {
          const box = await addColdMailbox(env, CO, "u-1", { address: "a@cold.co", ceiling: 1 });
          if (state === "paused") await pauseColdMailbox(env, CO, "u-1", box.id, "test");
          if (state === "full") {
            expect(await send(cold("e0", "first"))).toMatchObject({ status: "sent" });
            clock += HOUR;
          }
        }
        // Live: refused, whatever the lane looks like.
        expect(await send(cold("live", "first"), on)).toMatchObject({ permanent: true, error: COLD_REFUSED });
        nothingLeft();
        await t.host.ctx.state.set({ scopeKind: "company", scopeId: CO, namespace: "mailbox-dry-run", stateKey: "setting" }, { dryRun: true });
        const result = await send(cold("dry", "first"), on);
        if (state === "open") expect(result).toMatchObject({ status: "sent", provider: "mock", dryRun: true });
        else if (state === "unreadable") expect(result).toMatchObject({ permanent: true, error: COLD_REFUSED });
        else expect(result).toMatchObject({ status: "failed", permanent: false, retryAt: expect.any(String) });
        nothingLeft();
        network.mockRestore();
        expect(outbox()).toHaveLength(recorded);
      });
    });
  });

  describe("waits", () => {
    it("outside the window until it opens, then the same key goes out", async () => {
      await lane("a");
      clock = NINE - HOUR;
      await expectWaiting(await send(cold("e1", "first")), iso(NINE));
      clock = Date.parse("2026-12-25T15:00:00.000Z");
      await expectWaiting(await send(cold("e1", "first")), "2026-12-28T07:00:00.000Z");
      clock = Date.parse("2026-12-28T07:00:00.000Z");
      expect(await send(cold("e1", "first"))).toMatchObject({ status: "sent", dryRun: true });
      expect(host.emitted.filter((e) => e.name === MAIL_EVENTS.sendResult).map((e) => (e.payload as unknown as SendResult).status)).toEqual(["failed", "failed", "sent"]);
    });

    it("over the mailbox cap until the next window", async () => {
      await addColdMailbox(env, CO, "u-1", { address: "a@cold.co", ceiling: 1 });
      expect(await send(cold("e1", "first"))).toMatchObject({ status: "sent" });
      clock += HOUR;
      await expectWaiting(await send(cold("e2", "first")), "2026-12-23T07:00:00.000Z", 1);
    });

    it("over the campaign cap, while another campaign and a follow-up still go", async () => {
      await lane("a", "b", "c");
      expect(await send(cold("e1", "first", { poolDailyCap: 1 }))).toMatchObject({ status: "sent" });
      await expectWaiting(await send(cold("e2", "first", { poolDailyCap: 1 })), "2026-12-23T07:00:00.000Z", 1);
      expect(await send(cold("e3", "first", { poolDailyCap: 1, campaignId: "camp-2" }))).toMatchObject({ status: "sent" });
      clock += COLD_SPACING_MS;
      expect(await send(cold("e1", "follow_up", { poolDailyCap: 1 }))).toMatchObject({ status: "sent" });
    });

    it("five minutes between two emails of one mailbox, and into the next window when that is after closing time", async () => {
      await lane("a");
      expect(await send(cold("e1", "first"))).toMatchObject({ status: "sent" });
      await expectWaiting(await send(cold("e2", "first")), iso(NINE + COLD_SPACING_MS), 1);
      clock = Date.parse("2026-12-22T14:27:00.000Z");
      expect(await send(cold("e2", "first"))).toMatchObject({ status: "sent" });
      clock += MINUTE;
      await expectWaiting(await send(cold("e3", "first")), "2026-12-23T07:00:00.000Z", 2);
    });

    it("an empty or fully paused lane", async () => {
      await expectWaiting(await send(cold("e1", "first")), iso(NINE + HOUR));
      const [a] = await lane("a");
      await pauseColdMailbox(env, CO, "u-1", a!.id, "test");
      await expectWaiting(await send(cold("e1", "first")), iso(NINE + HOUR));
    });

    it("checks older than 15 minutes, or from the future, do not send: Campaigns is asked to check again now", async () => {
      await lane("a");
      await expectWaiting(await send(cold("e1", "first", { checkedAt: iso(NINE - 15 * MINUTE - 1) })), iso(NINE));
      await expectWaiting(await send(cold("e1", "first", { checkedAt: iso(NINE + HOUR) })), iso(NINE));
      expect(await send(cold("e1", "first", { checkedAt: iso(NINE - 15 * MINUTE) }))).toMatchObject({ status: "sent" });
    });
  });

  describe("rotation and follow-ups", () => {
    it("first steps spread over three mailboxes and follow-ups stay on theirs", async () => {
      await lane("a", "b", "c");
      for (const i of range(6)) {
        clock = NINE + Math.floor(i / 3) * COLD_SPACING_MS;
        expect(await send(cold(`e${i}`, "first"))).toMatchObject({ status: "sent" });
      }
      const firsts = range(6).map((i) => from(`campaigns:step:e${i}:1`));
      for (const name of ["a", "b", "c"]) expect(firsts.filter((f) => f === `${name}@cold.co`)).toHaveLength(2);
      expect(await count("cold_assignments")).toBe(6);
      // Follow-ups two days later, in the opposite order: each on its own mailbox, not on the emptiest one.
      for (const i of range(6)) {
        clock = NINE + 2 * DAY + i * COLD_SPACING_MS;
        expect(await send(cold(`e${5 - i}`, "follow_up"))).toMatchObject({ status: "sent" });
      }
      expect(range(6).map((i) => from(`campaigns:step:e${i}:2`))).toEqual(firsts);
    });

    it("a paused mailbox holds its follow-up, a removed one ends it; neither moves to the free mailbox", async () => {
      const [a] = await lane("a");
      expect(await send(cold("e1", "first"))).toMatchObject({ status: "sent" });
      await lane("b");
      clock += DAY;
      await pauseColdMailbox(env, CO, "u-1", a!.id, "test");
      await expectWaiting(await send(cold("e1", "follow_up")), iso(clock + HOUR), 1);
      await resumeColdMailbox(env, CO, "u-1", a!.id);
      expect(await send(cold("e1", "follow_up"))).toMatchObject({ status: "sent" });
      expect(from("campaigns:step:e1:2")).toBe("a@cold.co");
      await removeColdMailbox(env, CO, "u-1", a!.id);
      clock += DAY;
      expect(await send(cold("e1", "follow_up", {}, clock, { key: "campaigns:step:e1:3" }))).toMatchObject({ permanent: true, error: COLD_MAILBOX_REMOVED });
      expect(outbox()).toHaveLength(2);
    });

    it("a slot whose assignment was lost in a crash still fixes the mailbox", async () => {
      const [a] = await lane("a");
      expect(await send(cold("e1", "first"))).toMatchObject({ status: "sent" });
      await sql(`DELETE FROM ${NAMESPACE}.cold_assignments`);
      await lane("b");
      clock += DAY;
      expect(await send(cold("e1", "follow_up"))).toMatchObject({ status: "sent" });
      expect(from("campaigns:step:e1:2")).toBe("a@cold.co");
      expect(await sql(`SELECT mailbox_id FROM ${NAMESPACE}.cold_assignments`)).toEqual([{ mailbox_id: a!.id }]);
    });

    it("the message carries the lane mailbox as From and no Reply-To, whatever the request names", async () => {
      await lane("a");
      const result = await send(cold("e1", "first", {}, clock, { from: "peet@partnersinbiz.online", replyTo: { email: "elsewhere@x.co" } }));
      expect(result).toMatchObject({ status: "sent", replyTo: "a@cold.co" });
      expect(outbox()[0]!.email.from).toBe("a@cold.co");
      expect(outbox()[0]!.email).not.toHaveProperty("replyTo");
      expect(JSON.stringify(outbox()[0]!.email)).not.toContain("elsewhere@x.co");
    });
  });

  describe("an answer to a lane email (PAR-22270)", () => {
    const answerTo = (inReplyTo: string) => ({ in_reply_to: inReplyTo, refs: [], gmail_thread_id: null, bounce: null }) as unknown as MessageRow;

    it("is linked to its own send by In-Reply-To, on each of three mailboxes, and a repeated result still names the mailbox", async () => {
      await lane("a", "b", "c");
      for (const id of ["e1", "e2", "e3"]) {
        const result = await send(cold(id, "first"));
        const mailbox = from(`campaigns:step:${id}:1`)!;
        expect(result).toMatchObject({ status: "sent", replyTo: mailbox });
        expect(await send(cold(id, "first"))).toMatchObject({ status: "sent", replyTo: mailbox });
        // Read back from the stored row, not the receipt of the first request.
        expect(await retrySend(env, CO, `campaigns:step:${id}:1`)).toMatchObject({ status: "sent", replyTo: mailbox });
        const messageId = outbox().find((s) => s.email.idempotencyKey === `${CO}:campaigns:step:${id}:1`)!.email.headers!["Message-ID"]!;
        expect(await replyContextFor(env.store, CO, answerTo(messageId))).toMatchObject({ kind: "campaign_step", id });
      }
      expect(new Set(outbox().map((s) => s.email.from)).size).toBe(3);
      expect(await replyContextFor(env.store, CO, answerTo("<unrelated@partnersinbiz.online>"))).toBeNull();
    });
  });

  describe("an uncertain send", () => {
    it("accepted without an answer, asked again the next day: same mailbox, one message", async () => {
      await lane("a", "b");
      dryRunOutbox(CO).failNext({ kind: "retry" as never }, 1, { accepted: true });
      expect(await send(cold("e1", "first"))).toBeNull();
      expect(await count("inbox")).toBe(0);
      const mailbox = outbox()[0]!.email.from;
      clock += DAY;
      expect(await send(cold("e1", "first"))).toMatchObject({ status: "sent" });
      expect(outbox()).toHaveLength(1);
      expect(outbox()[0]!.email.from).toBe(mailbox);
      expect(await sql(`SELECT status, from_address FROM ${NAMESPACE}.send_requests`)).toEqual([{ status: "sent", from_address: mailbox }]);
      // The same key once more repeats the stored answer.
      expect(await send(cold("e1", "first"))).toMatchObject({ status: "sent" });
      expect(outbox()).toHaveLength(1);
    });

    it("never accepted, asked again the next day: the same mailbox although another is emptier", async () => {
      const [a] = await lane("a");
      dryRunOutbox(CO).failNext({ kind: "retry" as never });
      expect(await send(cold("e1", "first"))).toBeNull();
      expect(outbox()).toHaveLength(0);
      await lane("b");
      clock += DAY;
      expect(await send(cold("e1", "first"))).toMatchObject({ status: "sent" });
      expect(outbox().map((s) => s.email.from)).toEqual(["a@cold.co"]);
      expect((await sql(`SELECT mailbox_id, lane_day FROM ${NAMESPACE}.cold_sends ORDER BY lane_day`))).toEqual([{ mailbox_id: a!.id, lane_day: laneDay(new Date(NINE)) }, { mailbox_id: a!.id, lane_day: laneDay(new Date(NINE + DAY)) }]);
    });

    it("the board's Retry is refused", async () => {
      await lane("a");
      dryRunOutbox(CO).failNext({ kind: "retry" as never });
      await send(cold("e1", "first"));
      await expect(retrySend(env, CO, "campaigns:step:e1:1")).rejects.toThrow(COLD_RETRY_REFUSED);
      expect(outbox()).toHaveLength(0);
    });
  });

  describe("parallel requests, each on its own connection", () => {
    /** Each request has its own clock, five minutes from the next, so only a cap can stop one. */
    const together = async (requests: Array<(at: number) => MailSendRequested>, start = NINE) =>
      Promise.all(
        requests.map(async (make, i) => {
          const at = start + i * COLD_SPACING_MS;
          return send(make(at), (await envOn(connections[i]!, () => at)).env);
        }),
      );
    const statuses = (results: SendResult[]) => results.map((r) => (r.status === "sent" ? "sent" : r.retryAt ? "wait" : r.error));

    it("dailyCap 5 with room for 30 starts 5 leads", async () => {
      await lane("a", "b", "c");
      const results = await together(range(20).map((i) => (at) => cold(`e${i}`, "first", { poolDailyCap: 5 }, at)));
      expect(statuses(results).filter((s) => s === "sent")).toHaveLength(5);
      expect(statuses(results).filter((s) => s === "wait")).toHaveLength(15);
      expect(outbox()).toHaveLength(5);
      expect(await sql(`SELECT campaign_start FROM ${NAMESPACE}.cold_sends ORDER BY campaign_start`)).toEqual(range(5).map((i) => ({ campaign_start: i + 1 })));
    });

    it("dailyCap 5 holds when every request has its own mailbox at the same moment", async () => {
      const boxes = await lane(...range(20).map((i) => `m${i}`));
      const results = await Promise.all(
        boxes.map((box, i) =>
          reserveColdSlot(connections[i]!, { companyId: CO, mailboxId: box.id, sendKey: `k${i}`, enrollmentId: `e${i}`, campaignId: "camp-1", stepKind: "first", campaignDailyCap: 5 }, () => new Date(NINE)),
        ),
      );
      expect(results.filter((r) => r.kind === "reserved")).toHaveLength(5);
      expect(results.filter((r) => r.kind === "wait" && r.reason === "campaign_cap")).toHaveLength(15);
      const rows = await sql<{ campaign_start: number; mailbox_id: string }>(`SELECT campaign_start, mailbox_id FROM ${NAMESPACE}.cold_sends ORDER BY campaign_start`);
      expect(rows.map((r) => r.campaign_start)).toEqual([1, 2, 3, 4, 5]);
      expect(new Set(rows.map((r) => r.mailbox_id)).size).toBe(5);
    });

    const dueToday = range(6).map((i) => ({ key: `campaigns:step:old${i}:2`, enrollmentId: `old${i}` }));
    const firsts = range(10).map((i) => (at: number) => cold(`new${i}`, "first", { poolDailyCap: 50, followUpsDue: dueToday }, at));
    const followUps = range(6).map((i) => (at: number) => cold(`old${i}`, "follow_up", {}, at));
    /** Yesterday's first emails: six leads that belong to the only mailbox. */
    const sixOldLeads = async () => {
      await lane("a");
      for (const i of range(6)) {
        clock = NINE - DAY + i * COLD_SPACING_MS;
        expect(await send(cold(`old${i}`, "first"))).toMatchObject({ status: "sent" });
      }
      forgetDryRunOutboxes();
    };

    it("dailyCap 50, room for 10, 6 follow-ups due: 4 first steps and the 6 follow-ups, with the first steps first", async () => {
      await sixOldLeads();
      expect(statuses(await together(firsts)).filter((s) => s === "sent")).toHaveLength(4);
      expect(statuses(await together(followUps, NINE + 10 * COLD_SPACING_MS))).toEqual(Array(6).fill("sent"));
      expect(outbox()).toHaveLength(10);
    });

    it("the same when all sixteen arrive together", async () => {
      await sixOldLeads();
      const results = statuses(await together([...firsts, ...followUps]));
      expect(results.slice(0, 10).filter((s) => s === "sent")).toHaveLength(4);
      expect(results.slice(10)).toEqual(Array(6).fill("sent"));
      expect(outbox()).toHaveLength(10);
    });
  });
});

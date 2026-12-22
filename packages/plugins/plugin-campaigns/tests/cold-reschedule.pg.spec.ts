/**
 * S5-06 (PAR-22265): a cold step the Mailbox cannot send yet (`retryAt`) is due again then, with every check run again;
 * and no cold step ever becomes a "send by hand" issue. The whole plugin runs on a real Postgres, because the guarded
 * updates are the point. A test Mailbox answers while the request is being queued, or later.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { campaignMessageKey, campaignSenderKey } from "../src/domain.js";
import { laneDayEnd } from "../src/cold-lane.js";
import { addSuppression } from "../src/db.js";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { NAMESPACE as N } from "../src/namespace.js";
import { launchSnapshot } from "./helpers/cold-lane.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const CO = "11111111-1111-4111-8111-111111111111";
const RESULT = "plugin.partnersinbiz.mailbox.mail.send.result";
const KEY = "campaigns:step:e1:1";

type Json = Record<string, unknown>;
interface ColdFacts { step: string; checkedAt: string; followUpsDue?: Array<{ key: string }> }
interface Request extends Json { key: string; cold?: boolean; coldSend?: ColdFacts }
/** The columns these tests read, from any of the plugin's tables. */
interface Row { status: string; step_position: number; next_due_at: Date | null; sending_key: string | null; open_issue_id: string | null; meta: { why?: string; to?: string } }
type Answer = Json | null;

describe("laneDayEnd", () => {
  it("is midnight in Johannesburg", () => {
    expect(laneDayEnd(new Date("2026-12-22T21:59:59Z")).toISOString()).toBe("2026-12-22T22:00:00.000Z");
    expect(laneDayEnd(new Date("2026-12-22T22:00:00Z")).toISOString()).toBe("2026-12-23T22:00:00.000Z");
  });
});

describe.skipIf(!available)("cold steps (postgres)", () => {
  let h: PgHarness;
  let host: ReturnType<typeof createTestHarness>;
  /** Every request the Mailbox received. */
  let requests: Request[];
  /** What the Mailbox answers while the request is still being queued; null: nothing yet. */
  let mailbox: (payload: Request) => Answer;
  let issues: ReturnType<typeof vi.spyOn>;
  /** Fails the first statement that matches, before or after it ran, like a crash there. */
  let crash: { on: RegExp; when: "before" | "after" } | null;
  /** Something else that happens just before the first statement that matches. */
  let meanwhile: { on: RegExp; run: () => Promise<unknown> } | null;

  beforeAll(async () => {
    h = await startPg();
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  const q = async (sql: string, params: unknown[] = []) => (await h.client.query(sql, params)).rows as Row[];

  const later = (minutes = 60) => new Date(Date.now() + minutes * 60_000).toISOString();
  const result = (key: string, extra: Json) => ({ key, context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: key.split(":")[2] }, ...extra });
  const wait = (key: string, retryAt = later()) => result(key, { status: "failed", permanent: false, error: "Outside the cold window", retryAt });
  const sent = (key: string) => result(key, { status: "sent", messageId: `<${key}>`, threadId: "t1" });
  const answer = (payload: Json) => host.emit(RESULT as never, payload, { companyId: CO });
  const due = () => host.runJob("open-due-steps");
  const makeDue = (id = "e1") => q(`UPDATE ${N}.campaign_enrollments SET next_due_at = now() - interval '1 minute' WHERE id = $1`, [id]);
  const row = async (id = "e1") => (await q(`SELECT * FROM ${N}.campaign_enrollments WHERE id = $1`, [id]))[0]!;
  const outbox = () => q(`SELECT * FROM ${N}.outbox`);
  const events = (type: string) => q(`SELECT * FROM ${N}.campaign_step_events WHERE event_type = $1`, [type]);
  /** Eleven minutes pass, for the sweep. */
  const pass = async () => {
    await q(`UPDATE ${N}.campaign_enrollments SET updated_at = updated_at - interval '11 minutes'`);
    await q(`UPDATE ${N}.outbox SET settled_at = settled_at - interval '11 minutes'`);
  };
  const sweep = () => host.runJob("redeliver-mail");

  const addCampaign = (id: string, extra: { icp?: string | null; delivery?: string; pool?: Json | null } = {}) =>
    q(
      `INSERT INTO ${N}.campaigns (id, company_id, name, status, from_name, from_local, audience_tags, delivery, owner_agent_id, icp_id, pool_policy)
       VALUES ($1, $2, $1, 'active', 'PiB', 'hello', '{}', $3, 'agent-camp', $4, $5::jsonb)`,
      [id, CO, extra.delivery ?? "email", extra.icp === undefined ? "icp-1" : extra.icp, extra.pool ? JSON.stringify(extra.pool) : null],
    );
  const addSteps = async (campaign: string) => {
    for (const position of [1, 2]) {
      await q(`INSERT INTO ${N}.campaign_steps (id, company_id, campaign_id, position, delay_days, subject, body, variant) VALUES ($1, $2, $3, $4, 3, 'Hi', 'Hello there', 'a')`, [`${campaign}-${position}`, CO, campaign, position]);
    }
  };
  const addContact = (id: string, extra: { emails?: string[]; tags?: string[]; country?: string } = {}) =>
    q(
      `INSERT INTO ${N}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at, country, entity_type, lawful_basis)
       VALUES ($1, $2, 'Gill Bates', $3::text[], '{}', 'lead', $4::text[], '{}', now(), $5, 'company', 'legitimate_interest')`,
      [id, CO, extra.emails ?? [`${id}@firm.example`], extra.tags ?? [], extra.country ?? "GB"],
    );
  /** Per campaign, the leads its launch approval covers: everyone enrolled, at the address they have then. */
  let approved: Record<string, Record<string, string>>;
  const enroll = async (id: string, campaign: string, contact: string, position = 1, dueAt = "now() - interval '1 minute'") => {
    const [person] = (await q(`SELECT emails[1] AS email FROM ${N}.crm_contacts WHERE id = $1`, [contact])) as unknown as Array<{ email: string | null }>;
    if (person?.email) (approved[campaign] ??= {})[contact] = person.email;
    await q(`UPDATE ${N}.campaigns SET icp_snapshot = $2::jsonb WHERE id = $1 AND icp_id IS NOT NULL`, [campaign, JSON.stringify(launchSnapshot(approved[campaign] ?? {}))]);
    await q(`INSERT INTO ${N}.campaign_enrollments (id, company_id, campaign_id, contact_id, status, step_position, variant, next_due_at) VALUES ($1, $2, $3, $4, 'running', $5, 'a', ${dueAt})`, [id, CO, campaign, contact, position]);
  };
  const addSent = (id: string, campaign: string, position = 1) =>
    q(`INSERT INTO ${N}.campaign_step_events (id, company_id, campaign_id, enrollment_id, step_position, event_type, variant, meta) VALUES ($1, $2, $3, $4, $5, 'sent', 'a', '{}')`, [`ev-${id}`, CO, campaign, id, position]);

  beforeEach(async () => {
    await h.reset();
    approved = {};
    requests = [];
    mailbox = () => null;
    crash = null;
    meanwhile = null;
    host = createTestHarness({ manifest, config: { timezone: "Africa/Johannesburg", publicBaseUrl: "https://paperclip.test" } });
    host.seed({ companies: [{ id: CO, issuePrefix: "PIB", name: "PiB" } as never], agents: [{ id: "agent-camp", companyId: CO, name: "Campaigner", status: "idle" } as never] });
    const ctx = host.ctx as unknown as { db: unknown; events: { emit: (name: string, companyId: string, payload: Request) => Promise<void> } };
    ctx.db = {
      ...h.ctx.db,
      query: async (sql: string, params?: unknown[]) => {
        if (crash?.on.test(sql)) {
          crash = null;
          throw new Error("crash");
        }
        return h.ctx.db.query(sql, params);
      },
      execute: async (sql: string, params?: unknown[]) => {
        const race = meanwhile?.on.test(sql) ? meanwhile : null;
        if (race) {
          meanwhile = null;
          await race.run();
        }
        const hit = crash?.on.test(sql) ? crash : null;
        if (hit) crash = null;
        if (hit?.when === "before") throw new Error("crash");
        const res = await h.ctx.db.execute(sql, params);
        if (hit) throw new Error("crash");
        return res;
      },
    };
    await plugin.definition.setup(host.ctx);
    const emit = ctx.events.emit.bind(ctx.events);
    ctx.events.emit = async (name, companyId, payload) => {
      await emit(name, companyId, payload);
      if (name !== "mail.send.requested") return;
      requests.push(payload);
      const reply = mailbox(payload);
      if (reply) await answer(reply);
    };
    issues = vi.spyOn(host.ctx.issues, "create");
    await addCampaign("cold", { pool: { dailyCap: 5 } });
    await addSteps("cold");
    await addContact("gill");
    await enroll("e1", "cold", "gill");
  });

  it("sends the pool cap, the zones and the time of the checks with a first step", async () => {
    const before = Date.now();
    await due();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ key: KEY, cold: true, coldSend: { step: "first", poolDailyCap: 5, followUpsDue: [], timeZones: ["Europe/London"], campaignId: "cold", enrollmentId: "e1" } });
    const checked = Date.parse(requests[0]!.coldSend!.checkedAt);
    expect(checked).toBeGreaterThanOrEqual(before);
    expect(checked).toBeLessThanOrEqual(Date.now());
  });

  it("names the company's cold follow-ups due today, in flight or not, and no others", async () => {
    await addCampaign("cold-2", { icp: "icp-2" });
    await addSteps("cold-2");
    await addCampaign("plain", { icp: null });
    await addSteps("plain");
    await addContact("tagged", { tags: [" Outbound:x"] });
    for (const id of ["f1", "f2", "tomorrow", "warm", "new"]) await addContact(id);
    await enroll("f1", "cold-2", "f1", 2);
    await enroll("f2", "cold-2", "f2", 2);
    await q(`UPDATE ${N}.campaign_enrollments SET sending_key = 'campaigns:step:f2:2', next_due_at = now() - interval '2 minutes' WHERE id = 'f2'`);
    await enroll("tagged", "plain", "tagged", 2, "now() - interval '3 minutes'");
    await enroll("tomorrow", "cold-2", "tomorrow", 2, "now() + interval '2 days'");
    await enroll("warm", "plain", "warm", 2);
    await enroll("new", "cold-2", "new", 1, "now() + interval '1 second'");
    for (const [id, c] of [["f1", "cold-2"], ["f2", "cold-2"], ["tagged", "plain"], ["tomorrow", "cold-2"], ["warm", "plain"]]) await addSent(id!, c!);
    await due();
    const first = requests.find((r) => r.key === KEY)!;
    expect(first.coldSend!.followUpsDue!.map((f) => f.key).sort()).toEqual(["campaigns:step:f1:2", "campaigns:step:f2:2", "campaigns:step:tagged:2"]);
    const followUp = requests.find((r) => r.key === "campaigns:step:f1:2")!;
    expect(followUp.coldSend).toMatchObject({ step: "follow_up" });
    expect(followUp.coldSend).not.toHaveProperty("followUpsDue");
    expect(requests.find((r) => r.key === "campaigns:step:warm:2")).not.toHaveProperty("coldSend");
  });

  for (const order of ["before", "after"] as const) {
    it(`retryAt ${order} the enqueue returns: due again at that time, then sent once`, async () => {
      const at = later(90);
      if (order === "before") mailbox = (p) => wait(p.key, at);
      await due();
      if (order === "after") await answer(wait(KEY, at));
      expect(await row()).toMatchObject({ status: "running", step_position: 1, sending_key: null, open_issue_id: null });
      expect((await row()).next_due_at?.toISOString()).toBe(at);
      expect(await outbox()).toHaveLength(0);
      await due();
      expect(requests).toHaveLength(1);

      if (order === "before") mailbox = (p) => sent(p.key);
      await makeDue();
      await due();
      if (order === "after") await answer(sent(KEY));
      expect(requests).toHaveLength(2);
      expect(await row()).toMatchObject({ status: "running", step_position: 2, sending_key: null, mail_thread_id: "t1" });
      expect(await events("sent")).toHaveLength(1);
      expect(issues).not.toHaveBeenCalled();
    });
  }

  it("put off 30 times: still pending, no issue, the checks run each time; opted out meanwhile stops it", async () => {
    mailbox = (p) => wait(p.key);
    for (let i = 0; i < 30; i += 1) {
      await makeDue();
      await due();
      await sweep();
    }
    expect(requests).toHaveLength(30);
    expect(new Set(requests.map((r) => r.coldSend!.checkedAt)).size).toBeGreaterThan(25);
    expect(await row()).toMatchObject({ status: "running", step_position: 1, sending_key: null });
    expect(await events("failed")).toHaveLength(0);

    await addSuppression(host.ctx, { companyId: CO, email: "gill@firm.example", reason: "unsubscribe", scope: "marketing", source: "test", contactId: null, campaignId: null, senderKey: campaignSenderKey({ clientKind: "company", clientRef: "other" }) });
    await makeDue();
    await due();
    expect(requests).toHaveLength(30);
    expect((await row()).status).toBe("stopped");
    expect(issues).not.toHaveBeenCalled();
  });

  it("a contact who became a client while the step waited is stopped by the send-time gate", async () => {
    mailbox = (p) => wait(p.key);
    await due();
    await q(`UPDATE ${N}.crm_contacts SET lifecycle = 'customer'`);
    await makeDue();
    await due();
    expect(requests).toHaveLength(1);
    expect((await row()).status).toBe("stopped");
  });

  it("an enrollment stopped while the request was out stays stopped when retryAt arrives", async () => {
    await due();
    await q(`UPDATE ${N}.campaign_enrollments SET status = 'stopped', next_due_at = NULL`);
    await answer(wait(KEY));
    expect(await row()).toMatchObject({ status: "stopped", next_due_at: null, sending_key: null });
  });

  const CRASHES: Array<[string, RegExp, "before" | "after"]> = [
    ["the key is written, not the request", /INSERT INTO \S+\.outbox/, "before"],
    ["the request is written, not announced", /INSERT INTO \S+\.outbox/, "after"],
    ["the key is written and the reply is lost", /SET sending_key = \$2/, "after"],
    ["retryAt is not applied", /CASE WHEN status = 'running'/, "before"],
    ["the step is put off, the request not removed", /DELETE FROM \S+\.outbox/, "before"],
    ["the request is removed", /DELETE FROM \S+\.outbox/, "after"],
    ["sent is recorded, the step not moved on", /SET status = \$2, step_position/, "before"],
    ["sent is settled, not recorded", /INSERT INTO \S+\.campaign_step_events/, "before"],
  ];
  for (const [name, on, when] of CRASHES) {
    it(`crash: ${name}. Nothing lost, sent once`, async () => {
      // A Mailbox like the real one: puts the key off once, then sends it once and repeats that answer.
      const delivered: string[] = [];
      let first = true;
      mailbox = (p) => {
        if (first) {
          first = false;
          return wait(p.key);
        }
        if (!delivered.includes(p.key)) delivered.push(p.key);
        return sent(p.key);
      };
      crash = { on, when };
      for (let i = 0; i < 6 && (await row()).step_position === 1; i += 1) {
        if (!(await row()).sending_key) await makeDue();
        await due();
        await pass();
        await q(`UPDATE ${N}.outbox SET next_attempt_at = now() WHERE status = 'pending'`);
        await sweep();
      }
      expect(crash).toBeNull();
      expect(delivered).toEqual([KEY]);
      expect(await row()).toMatchObject({ status: "running", step_position: 2, sending_key: null });
      expect(await events("sent")).toHaveLength(1);
      expect(issues).not.toHaveBeenCalled();
    });
  }

  it("a request left from an attempt that was put off is replaced: the next one carries today's checks", async () => {
    mailbox = (p) => wait(p.key);
    crash = { on: /DELETE FROM \S+\.outbox/, when: "before" };
    await due();
    expect(await outbox()).toHaveLength(1);
    mailbox = () => null;
    await makeDue();
    await due();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.coldSend!.checkedAt > requests[0]!.coldSend!.checkedAt).toBe(true);
    expect(await outbox()).toHaveLength(1);
    expect((await row()).sending_key).toBe(KEY);
  });

  it("the sweep leaves a fresh key, a key with a request, and an SMS key alone", async () => {
    await q(`UPDATE ${N}.campaign_enrollments SET sending_key = $1`, [KEY]);
    await sweep();
    expect((await row()).sending_key).toBe(KEY);
    const messageKey = campaignMessageKey("e1", 1);
    await q(`UPDATE ${N}.campaign_enrollments SET sending_key = $1`, [messageKey]);
    await pass();
    await sweep();
    expect((await row()).sending_key).toBe(messageKey);
    await q(`UPDATE ${N}.campaign_enrollments SET sending_key = NULL`);
    await due();
    await pass();
    await sweep();
    expect((await row()).sending_key).toBe(KEY);
  });

  it("the sweep goes on after a step that fails", async () => {
    await addContact("second");
    await enroll("e2", "cold", "second");
    for (const id of ["e1", "e2"]) {
      const key = `campaigns:step:${id}:1`;
      await q(`UPDATE ${N}.campaign_enrollments SET sending_key = $2 WHERE id = $1`, [id, key]);
      await q(
        `INSERT INTO ${N}.outbox (key, company_id, event, payload, status, attempts, next_attempt_at, settled_at, result)
         VALUES ($1, $2, 'mail.send.requested', '{"cold": true}', 'done', 1, now(), now() - interval '11 minutes', $3::jsonb)`,
        [key, CO, JSON.stringify(sent(key))],
      );
    }
    crash = { on: /INSERT INTO \S+\.campaign_step_events/, when: "before" };
    await sweep();
    expect(crash).toBeNull();
    expect([(await row("e1")).step_position, (await row("e2")).step_position]).toEqual([1, 2]);
    await sweep();
    expect((await row("e1")).step_position).toBe(2);
  });

  const READS: Array<[string, RegExp]> = [
    ["follow-ups due", /SELECT e\.id, e\.step_position\s+FROM/],
    ["country", /SELECT country FROM/],
    ["earlier sends", /SELECT id FROM \S+\.campaign_step_events WHERE enrollment_id = \$1 AND event_type = 'sent'/],
  ];
  for (const [name, on] of READS) {
    it(`a failed read of the ${name}: nothing is requested, and the step goes out on the next run`, async () => {
      crash = { on, when: "before" };
      await due();
      expect(crash).toBeNull();
      expect(requests).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
      expect(await row()).toMatchObject({ status: "running", step_position: 1, sending_key: null, open_issue_id: null });
      await due();
      expect(requests).toHaveLength(1);
    });
  }

  const RACES: Array<[string, string, Partial<Row>]> = [
    ["stopped", "status = 'stopped', next_due_at = NULL", { status: "stopped", sending_key: null }],
    ["claimed by another run", "sending_key = 'campaigns:step:e1:1'", { sending_key: KEY }],
    ["given an issue", "open_issue_id = 'issue-9'", { open_issue_id: "issue-9", sending_key: null }],
    ["moved to the next step", "step_position = 2", { step_position: 2, sending_key: null }],
  ];
  for (const [name, set, after] of RACES) {
    it(`${name} between the read and the claim: nothing is requested`, async () => {
      meanwhile = { on: /SET sending_key = \$2/, run: () => q(`UPDATE ${N}.campaign_enrollments SET ${set} WHERE id = 'e1'`) };
      await due();
      expect(meanwhile).toBeNull();
      expect(requests).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
      expect(await row()).toMatchObject(after);
    });
  }

  it("a late sent, after the request was removed: moves on, no second email", async () => {
    mailbox = (p) => wait(p.key);
    await due();
    expect(await outbox()).toHaveLength(0);
    await answer(sent(KEY));
    await answer(sent(KEY));
    expect(await row()).toMatchObject({ status: "running", step_position: 2, sending_key: null });
    expect(await events("sent")).toHaveLength(1);
    expect((await events("sent"))[0]!.meta).toMatchObject({ to: "gill@firm.example" });
    await due();
    expect(requests).toHaveLength(1);
  });

  it("a late sent for another company, or for a step it already passed, changes nothing", async () => {
    mailbox = (p) => wait(p.key);
    await due();
    await host.emit(RESULT as never, sent(KEY), { companyId: "22222222-2222-4222-8222-222222222222" });
    expect((await row()).step_position).toBe(1);
    await q(`UPDATE ${N}.campaign_enrollments SET step_position = 2`);
    await answer(sent(KEY));
    expect((await row()).step_position).toBe(2);
    expect(await events("sent")).toHaveLength(0);
  });

  describe("never a send-by-hand issue", () => {
    const stopped = async (why: RegExp) => {
      expect(issues).not.toHaveBeenCalled();
      expect(await row()).toMatchObject({ status: "stopped", next_due_at: null, sending_key: null, open_issue_id: null });
      const failed = await events("failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]!.meta.why).toMatch(why);
    };
    /** The same path on an ordinary campaign still opens one. */
    const plain = async (delivery = "email") => {
      await q(`UPDATE ${N}.campaigns SET icp_id = NULL, delivery = $1`, [delivery]);
    };
    const handed = async () => {
      expect(issues).toHaveBeenCalledTimes(1);
      expect((await row()).status).toBe("running");
      expect((await row()).open_issue_id).toBeTruthy();
      expect(await events("failed")).toHaveLength(0);
    };
    const paths: Array<[string, RegExp, () => Promise<void>]> = [
      ["a permanent failure", /Refused/, async () => {
        await due();
        await answer(result(KEY, { status: "failed", permanent: true, error: "Refused" }));
      }],
      ["attempts used up", /No answer/, async () => {
        await due();
        await q(`UPDATE ${N}.outbox SET attempts = 20, next_attempt_at = now()`);
        await sweep();
      }],
      ["a stored failure with no result", /Send failed/, async () => {
        await q(`INSERT INTO ${N}.outbox (key, company_id, event, payload, status, attempts, next_attempt_at) VALUES ($1, $2, 'mail.send.requested', '{}', 'failed', 20, now())`, [KEY, CO]);
        await due();
      }],
      ["no email address", /no email address/, async () => {
        await q(`UPDATE ${N}.crm_contacts SET emails = '{}'`);
        await due();
      }],
    ];
    for (const [name, why, run] of paths) {
      it(`${name}: a cold step stops with the reason`, async () => {
        await run();
        await stopped(why);
      });
      it(`${name}: an ordinary step is handed to a person, as before`, async () => {
        await plain();
        await run();
        await handed();
      });
    }

    it("issue delivery: a cold step stops, an outbound contact's too", async () => {
      await q(`UPDATE ${N}.campaigns SET delivery = 'issue'`);
      await due();
      await stopped(/never sent by hand/);
    });
    it("issue delivery: a contact tagged outbound on an ordinary campaign stops", async () => {
      await plain("issue");
      await q(`UPDATE ${N}.crm_contacts SET tags = ARRAY['outbound:x']`);
      await due();
      await stopped(/never sent by hand/);
    });
    it("issue delivery: an ordinary step still opens its issue", async () => {
      await plain("issue");
      await due();
      await handed();
    });
    it("a request made cold stays cold when the contact has left the CRM", async () => {
      await due();
      expect(requests[0]!.cold).toBe(true);
      await plain();
      await q(`DELETE FROM ${N}.crm_contacts`);
      await answer(result(KEY, { status: "failed", permanent: true, error: "Refused" }));
      await stopped(/Refused/);
    });
  });

  describe("the contact has left the CRM", () => {
    const outbound = async () => {
      await q(`UPDATE ${N}.campaigns SET icp_id = NULL`);
      await q(`UPDATE ${N}.crm_contacts SET tags = ARRAY['outbound:x']`);
    };
    const leave = () => q(`UPDATE ${N}.crm_contacts SET deleted = true`);
    const stopped = async (why: RegExp) => {
      expect(issues).not.toHaveBeenCalled();
      expect(await row()).toMatchObject({ status: "stopped", next_due_at: null, sending_key: null, open_issue_id: null });
      expect((await events("failed")).map((event) => event.meta.why)).toEqual([expect.stringMatching(why)]);
    };

    it("after a step was put off: it stops, no issue", async () => {
      mailbox = (p) => wait(p.key);
      await due();
      expect(requests).toHaveLength(1);
      await outbound();
      await leave();
      await makeDue();
      await due();
      expect(requests).toHaveLength(1);
      await stopped(/no longer in the CRM/);
    });
    it("on issue delivery: it stops, no issue", async () => {
      await outbound();
      await q(`UPDATE ${N}.campaigns SET delivery = 'issue'`);
      await leave();
      await due();
      await stopped(/no longer in the CRM/);
    });
    it("attempts used up on a cold request: it stops, no issue", async () => {
      await due();
      await outbound();
      await leave();
      await q(`UPDATE ${N}.outbox SET attempts = 20, next_attempt_at = now()`);
      await sweep();
      await stopped(/No answer/);
    });
    it("a late sent for the step that was put off still moves it on", async () => {
      mailbox = (p) => wait(p.key);
      await due();
      await outbound();
      await leave();
      await answer(sent(KEY));
      expect(await row()).toMatchObject({ status: "running", step_position: 2 });
      expect(await events("sent")).toHaveLength(1);
    });
    it("attempts used up on an ordinary request: still handed to a person", async () => {
      await q(`UPDATE ${N}.campaigns SET icp_id = NULL`);
      await due();
      await leave();
      await q(`UPDATE ${N}.outbox SET attempts = 20, next_attempt_at = now()`);
      await sweep();
      expect(issues).toHaveBeenCalledTimes(1);
      expect((await row()).status).toBe("running");
    });
    for (const delivery of ["email", "issue"]) {
      it(`a list member who is gone, ${delivery} delivery: still handed to a person`, async () => {
        await q(`UPDATE ${N}.campaigns SET icp_id = NULL, delivery = $1`, [delivery]);
        await q(`UPDATE ${N}.campaign_enrollments SET contact_id = 'member:m1'`);
        await due();
        expect(issues).toHaveBeenCalledTimes(1);
        expect((await row()).status).toBe("running");
      });
    }
  });

  it("an ordinary send ignores retryAt, as before", async () => {
    await q(`UPDATE ${N}.campaigns SET icp_id = NULL`);
    await due();
    await answer(wait(KEY));
    expect((await row()).sending_key).toBe(KEY);
    expect(await outbox()).toHaveLength(1);
  });
});

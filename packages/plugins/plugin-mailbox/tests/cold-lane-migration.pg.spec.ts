/**
 * Migration 016 on real Postgres (PAR-22263): applied over a database that holds 0.19.1 rows, the existing account code (unchanged from
 * 0.19.1) keeps working, also when lane rows exist (a rollback), and the keys and CHECKs hold the limits of the cold lane.
 */
import { readdirSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SqlStore } from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";
import { splitSqlStatements, validateMigrationStatement } from "./helpers/sql-guard.js";

const available = await embeddedAvailable();
const migrationsDir = new URL("../migrations/", import.meta.url);
const MIGRATION = "016_cold_lane.sql";
const before = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql") && f < MIGRATION).sort();
const CO = "co-1";
const OTHER = "co-2";
const DAY = "2026-12-22";

describe.skipIf(!available)("migration 016: cold lane tables (real Postgres)", () => {
  let pg: PgHarness;
  const sql = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pg.client.query(text, params)).rows as T[];
  const mailbox = (id: string, over: { company?: string; address?: string; account?: string | null; status?: string; ceiling?: number } = {}) =>
    sql(`INSERT INTO ${NAMESPACE}.cold_mailboxes (id, company_id, address, account_id, status, ceiling) VALUES ($1, $2, $3, $4, $5, $6)`, [id, over.company ?? CO, over.address ?? `${id}@lane.co`, over.account ?? null, over.status ?? "active", over.ceiling ?? 25]);
  const assign = (enrollment: string, mailboxId: string, company = CO) =>
    sql(`INSERT INTO ${NAMESPACE}.cold_assignments (company_id, enrollment_id, mailbox_id) VALUES ($1, $2, $3)`, [company, enrollment, mailboxId]);
  const send = (key: string, slot: number, over: { company?: string; mailbox?: string; day?: string; kind?: string } = {}) =>
    sql(`INSERT INTO ${NAMESPACE}.cold_sends (company_id, mailbox_id, lane_day, slot, send_key, enrollment_id, campaign_id, step_kind) VALUES ($1, $2, $3, $4, $5, 'enr-1', 'camp-1', $6)`, [over.company ?? CO, over.mailbox ?? "mb-1", over.day ?? DAY, slot, key, over.kind ?? "first"]);
  const account = (id: string) => new SqlStore(pg.db).insertAccount({ id, companyId: CO, provider: "gmail", address: `${id}@ours.co`, ownerUserId: null, isDefault: false });

  beforeAll(async () => {
    pg = await startPg({ migrations: before });
    // Raw SQL, as the code before 016 wrote it: the store of today also reads the lane tables.
    await sql(`INSERT INTO ${NAMESPACE}.accounts (id, company_id, provider, address) VALUES ('acc-old', $1, 'gmail', 'acc-old@ours.co')`, [CO]);
    const migration = readFileSync(new URL(MIGRATION, migrationsDir), "utf8");
    for (const statement of splitSqlStatements(migration)) {
      validateMigrationStatement(statement, NAMESPACE);
      await pg.client.query(statement);
    }
    // Before any reset: the row written before 016 is still there.
    expect(await new SqlStore(pg.db).getAccount(CO, "acc-old")).toMatchObject({ id: "acc-old", address: "acc-old@ours.co" });
  }, 180_000);

  beforeEach(async () => {
    await pg.reset();
    await mailbox("mb-1");
    await mailbox("mb-2");
  });

  afterAll(async () => {
    await pg?.stop();
  });

  it("a lane mailbox needs no account, and starts active with a ceiling of 25", async () => {
    await sql(`INSERT INTO ${NAMESPACE}.cold_mailboxes (id, company_id, address) VALUES ('mb-min', $1, 'min@lane.co')`, [CO]);
    expect((await sql(`SELECT account_id, status, ceiling, pause_reason FROM ${NAMESPACE}.cold_mailboxes WHERE id = 'mb-min'`))[0]).toEqual({ account_id: null, status: "active", ceiling: 25, pause_reason: null });
  });

  it("the 0.19.1 account removal still works for an account on the lane, and keeps the lane rows", async () => {
    await account("acc-lane");
    await mailbox("mb-acc", { account: "acc-lane" });
    await assign("enr-1", "mb-acc");
    await send("k1", 1, { mailbox: "mb-acc" });
    // 0.19.1 did not know the password table of migration 018 yet.
    const store = new SqlStore({ ...pg.db, execute: async (text: string, params?: unknown[]) => (text.includes("lane_credentials") ? { rowCount: 0 } : pg.db.execute(text, params)) } as unknown as typeof pg.db);
    await store.deleteAccount(CO, "acc-lane");
    expect(await store.getAccount(CO, "acc-lane")).toBeNull();
    expect(await sql(`SELECT account_id FROM ${NAMESPACE}.cold_mailboxes WHERE id = 'mb-acc'`)).toEqual([{ account_id: null }]);
    expect(await sql(`SELECT send_key FROM ${NAMESPACE}.cold_sends`)).toEqual([{ send_key: "k1" }]);
  });

  it("one lane mailbox per address in a company and per account, also after it was removed, so its cap cannot be doubled", async () => {
    await account("acc-1");
    await mailbox("mb-a", { address: "a@lane.co", account: "acc-1", status: "removed" });
    await expect(mailbox("mb-b", { address: "a@lane.co" })).rejects.toThrow(/cold_mailboxes_company_address/);
    await expect(mailbox("mb-b", { address: "A@lane.co" })).rejects.toThrow(/cold_mailboxes_address/);
    await expect(mailbox("mb-b", { account: "acc-1" })).rejects.toThrow(/cold_mailboxes_account/);
    await mailbox("mb-other", { company: OTHER, address: "a@lane.co" });
  });

  it("refuses an unknown status and a ceiling outside 1 to 25", async () => {
    await expect(mailbox("mb-x", { status: "open" })).rejects.toThrow(/cold_mailboxes_status/);
    for (const ceiling of [0, 26]) await expect(mailbox("mb-x", { ceiling })).rejects.toThrow(/cold_mailboxes_ceiling/);
  });

  it("an enrollment has one mailbox, and a mailbox with an assignment cannot be deleted", async () => {
    await assign("enr-1", "mb-1");
    await expect(assign("enr-1", "mb-2")).rejects.toThrow(/cold_assignments_pkey/);
    await expect(sql(`DELETE FROM ${NAMESPACE}.cold_mailboxes WHERE id = 'mb-1'`)).rejects.toThrow(/cold_assignments_mailbox/);
  });

  it("a slot is taken once per mailbox and day, and a key takes one slot a day", async () => {
    await send("k1", 1);
    await expect(send("k2", 1)).rejects.toThrow(/cold_sends_pkey/);
    await expect(send("k1", 2)).rejects.toThrow(/cold_sends_key_day/);
    await expect(send("k1", 1, { mailbox: "mb-2" })).rejects.toThrow(/cold_sends_key_day/);
    await send("k2", 1, { mailbox: "mb-2" });
    await send("k3", 2, { kind: "follow_up" });
    await send("k1", 1, { day: "2026-12-23" });
  });

  it("refuses a slot outside 1 to 25, a bad day and an unknown step kind", async () => {
    for (const slot of [0, 26]) await expect(send("k", slot)).rejects.toThrow(/cold_sends_slot/);
    await expect(send("k", 1, { day: "22-12-2026" })).rejects.toThrow(/cold_sends_day/);
    await expect(send("k", 1, { kind: "third" })).rejects.toThrow(/cold_sends_step/);
  });

  it("an assignment or a send cannot point to a mailbox of another company", async () => {
    await expect(assign("enr-9", "mb-1", OTHER)).rejects.toThrow(/cold_assignments_mailbox/);
    await expect(send("k", 1, { company: OTHER })).rejects.toThrow(/cold_sends_mailbox/);
  });
});

/**
 * Migration 018 on real Postgres (PAR-22543): applied over a database that holds 0.24.0 rows. The account, sync and send code, unchanged
 * from 0.24.0, keeps working on the new schema (a rollback), and the keys and CHECKs of the lane connection hold.
 */
import { readdirSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SqlStore } from "../src/db.js";
import type { SendRecordInput } from "../src/gmail/types.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";
import { splitSqlStatements, validateMigrationStatement } from "./helpers/sql-guard.js";

const available = await embeddedAvailable();
const migrationsDir = new URL("../migrations/", import.meta.url);
const MIGRATION = "018_lane_connection.sql";
const before = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql") && f < MIGRATION).sort();
const CO = "co-1";
const OTHER = "co-2";
const MAX_UID = 4294967295;

const context = { plugin: "test", kind: "test", id: "1" };
const to = [{ email: "lead@example.test" }];
const sendInput = (key: string): SendRecordInput => ({ key, companyId: CO, sourcePlugin: "test", accountId: "acc-1", fromAddress: "acc-1@lane.co", to, subject: "Hi", context, request: { key, to, subject: "Hi", text: "Hi", context } });

describe.skipIf(!available)("migration 018: lane connection (real Postgres)", () => {
  let pg: PgHarness;
  let store: SqlStore;
  const sql = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pg.client.query(text, params)).rows as T[];
  const account = (id: string, provider = "smtp") => store.insertAccount({ id, companyId: CO, provider, address: `${id}@lane.co`, ownerUserId: null, isDefault: false });
  const credentials = (over: Record<string, unknown> = {}) => {
    const row = { company_id: CO, account_id: "acc-1", smtp_host: "smtp.lane.test", imap_host: "imap.lane.test", username: "acc-1@lane.co", secret_sealed: "sealed", ...over };
    const keys = Object.keys(row);
    return sql(`INSERT INTO ${NAMESPACE}.lane_credentials (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
  };
  const cursor = (folder: string, validity: number, uid: number, over: { company?: string; account?: string } = {}) =>
    sql(`INSERT INTO ${NAMESPACE}.lane_cursors (company_id, account_id, folder, uid_validity, last_uid) VALUES ($1, $2, $3, $4, $5)`, [over.company ?? CO, over.account ?? "acc-1", folder, validity, uid]);
  const message = (id: string, over: { account?: string; key?: string | null; gmail?: string | null } = {}) =>
    sql(`INSERT INTO ${NAMESPACE}.messages (id, company_id, account_id, subject, direction, status, provider_message_key, gmail_message_id) VALUES ($1, $2, $3, 'Hi', 'inbound', 'synced', $4, $5)`, [id, CO, over.account ?? "acc-1", over.key ?? null, over.gmail ?? null]);

  beforeAll(async () => {
    pg = await startPg({ migrations: before });
    store = new SqlStore(pg.db);
    await account("acc-old", "gmail");
    await sql(`INSERT INTO ${NAMESPACE}.messages (id, company_id, account_id, subject, direction, status, gmail_message_id) VALUES ('msg-old', $1, 'acc-old', 'Hi', 'inbound', 'synced', 'g-old'), ('draft-old', $1, 'acc-old', 'Hi', 'outbound', 'draft', NULL)`, [CO]);
    await store.claimSend({ ...sendInput("k-old"), accountId: "acc-old" }, false);
    for (const statement of splitSqlStatements(readFileSync(new URL(MIGRATION, migrationsDir), "utf8"))) {
      validateMigrationStatement(statement, NAMESPACE);
      await pg.client.query(statement);
    }
    // Before any reset: the rows written before 018 are still there, with the new columns empty.
    expect(await store.getAccount(CO, "acc-old")).toMatchObject({ id: "acc-old", address: "acc-old@lane.co" });
    expect(await sql(`SELECT id, gmail_message_id, provider_message_key FROM ${NAMESPACE}.messages ORDER BY id`)).toEqual([
      { id: "draft-old", gmail_message_id: null, provider_message_key: null },
      { id: "msg-old", gmail_message_id: "g-old", provider_message_key: null },
    ]);
    expect(await sql(`SELECT status, handed_over_at FROM ${NAMESPACE}.send_requests`)).toEqual([{ status: "sending", handed_over_at: null }]);
  }, 180_000);

  beforeEach(async () => {
    await pg.reset();
    await account("acc-1");
    await account("acc-2");
  });

  afterAll(async () => {
    await pg?.stop();
  });

  it("the 0.24.0 account removal also removes the password and the cursors, for that account only", async () => {
    await credentials();
    await credentials({ account_id: "acc-2" });
    await cursor("INBOX", 7, 12);
    await cursor("INBOX", 7, 12, { account: "acc-2" });
    await message("m1", { key: "k1" });
    await store.deleteAccount(CO, "acc-1");
    expect(await store.getAccount(CO, "acc-1")).toBeNull();
    for (const table of ["lane_credentials", "lane_cursors"]) expect(await sql(`SELECT account_id FROM ${NAMESPACE}.${table}`)).toEqual([{ account_id: "acc-2" }]);
  });

  it("a lane account with credentials has no token, so the 0.24.0 Gmail sync leaves it alone", async () => {
    await credentials();
    await sql(`UPDATE ${NAMESPACE}.accounts SET status = 'connected' WHERE id = 'acc-1'`);
    expect((await store.getAccount(CO, "acc-1"))?.token_sealed).toBeNull();
    expect(await store.listSyncAccounts()).toEqual([]);
  });

  it("the 0.24.0 send claim works, and a claim starts without a hand-over", async () => {
    expect(await store.claimSend(sendInput("k1"), false)).toBe(true);
    expect(await store.claimSend(sendInput("k1"), false)).toBe(false);
    expect(await sql(`SELECT handed_over_at FROM ${NAMESPACE}.send_requests`)).toEqual([{ handed_over_at: null }]);
    await sql(`UPDATE ${NAMESPACE}.send_requests SET handed_over_at = now() WHERE key = 'k1'`);
    expect(await store.getSend(CO, "k1")).toMatchObject({ key: "k1", status: "sending" });
  });

  it("credentials start on ports 587 and 993 with no login stop, one row per account, and refuse other ports and empty values", async () => {
    await credentials();
    expect(await sql(`SELECT smtp_port, imap_port, login_stopped_at, login_stop_reason FROM ${NAMESPACE}.lane_credentials`)).toEqual([{ smtp_port: 587, imap_port: 993, login_stopped_at: null, login_stop_reason: null }]);
    await expect(credentials()).rejects.toThrow(/lane_credentials_pkey/);
    for (const over of [{ smtp_port: 465 }, { smtp_port: 25 }, { imap_port: 143 }]) await expect(credentials({ account_id: "acc-2", ...over })).rejects.toThrow(/lane_credentials_ports/);
    for (const field of ["smtp_host", "imap_host", "username", "secret_sealed"]) await expect(credentials({ account_id: "acc-2", [field]: "" })).rejects.toThrow(/lane_credentials_filled/);
    // A disconnect may clear the password and keep the settings.
    await credentials({ account_id: "acc-2", secret_sealed: null });
  });

  it("a login stop has a time and a reason, or neither", async () => {
    const stopped = new Date("2026-12-23T08:00:00Z");
    await expect(credentials({ login_stopped_at: stopped })).rejects.toThrow(/lane_credentials_login_stop/);
    await expect(credentials({ login_stop_reason: "Login refused" })).rejects.toThrow(/lane_credentials_login_stop/);
    await expect(credentials({ login_stopped_at: stopped, login_stop_reason: "" })).rejects.toThrow(/lane_credentials_login_stop/);
    await credentials({ login_stopped_at: stopped, login_stop_reason: "Login refused" });
  });

  it("credentials and cursors cannot point to an account of another company or to no account", async () => {
    await expect(credentials({ company_id: OTHER })).rejects.toThrow(/lane_credentials_account/);
    await expect(credentials({ account_id: "none" })).rejects.toThrow(/lane_credentials_account/);
    await expect(cursor("INBOX", 1, 1, { company: OTHER })).rejects.toThrow(/lane_cursors_account/);
    await expect(cursor("INBOX", 1, 1, { account: "none" })).rejects.toThrow(/lane_cursors_account/);
  });

  it("one cursor per account and folder, over the full range of an IMAP UID", async () => {
    await cursor("INBOX", MAX_UID, MAX_UID);
    await cursor("Junk", 1, 0);
    await cursor("INBOX", 1, 0, { account: "acc-2" });
    await expect(cursor("INBOX", 2, 0)).rejects.toThrow(/lane_cursors_pkey/);
    await expect(cursor("", 1, 0)).rejects.toThrow(/lane_cursors_folder/);
    for (const [validity, uid] of [[0, 0], [MAX_UID + 1, 0], [1, -1], [1, MAX_UID + 1]] as const) await expect(cursor("Other", validity, uid)).rejects.toThrow(/lane_cursors_uids/);
  });

  it("a provider message key is stored once per account, is never empty, and never sits beside a Gmail id", async () => {
    await message("m1", { key: "k1" });
    await expect(message("m2", { key: "k1" })).rejects.toThrow(/messages_account_provider_key/);
    await message("m3", { key: "k1", account: "acc-2" });
    await expect(message("m4", { key: "" })).rejects.toThrow(/messages_provider_key/);
    await expect(message("m5", { key: "k5", gmail: "g5" })).rejects.toThrow(/messages_provider_key/);
    // Drafts have neither, Gmail mail only its Gmail id: any number of each, as before.
    await message("m6");
    await message("m7");
    await message("m8", { gmail: "g8" });
    await message("m9", { gmail: "g9" });
  });
});

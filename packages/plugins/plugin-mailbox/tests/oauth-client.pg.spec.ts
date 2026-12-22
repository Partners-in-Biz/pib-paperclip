/**
 * Migration 015 on real Postgres (PAR-20329 T1, PAR-10373): rows written before it (the old INSERT statement) keep working and
 * read as the legacy client; rows with the new columns round-trip; the CHECKs refuse anything else.
 */
import { readdirSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SqlStore } from "../src/db.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";
import { splitSqlStatements, validateMigrationStatement } from "./helpers/sql-guard.js";

const available = await embeddedAvailable();
const migrationsDir = new URL("../migrations/", import.meta.url);
const MIGRATION = "015_oauth_client.sql";
const before = readdirSync(migrationsDir).filter((f) => f.endsWith(".sql") && f < MIGRATION).sort();
const CO = "co-1";

describe.skipIf(!available)("migration 015: per-account OAuth client (real Postgres)", () => {
  let pg: PgHarness;
  const sql = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) => (await pg.client.query(text, params)).rows as T[];

  beforeAll(async () => {
    // The database as production has it today: 001-014 applied, with rows written by the old code.
    pg = await startPg({ migrations: before });
    // The old SqlStore.insertAccount statement, word for word (no oauth_client, no last_good_sync_at).
    await sql(
      `INSERT INTO ${NAMESPACE}.accounts (id, company_id, provider, address, owner_user_id, is_default, visibility, shared_with_user_ids, auto_tasks_mode)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      ["acc-old", CO, "gmail", "peet@partnersinbiz.online", "user-1", true, "private", "[]", "company_default"],
    );
    // The oldest fixture form (canvas-cards.pg.spec.ts) too.
    await sql(`INSERT INTO ${NAMESPACE}.accounts (id, company_id, provider, address) VALUES ('acc-min', $1, 'gmail', 'team@ours.co')`, [CO]);
    await sql(`INSERT INTO ${NAMESPACE}.messages (id, company_id, account_id, subject, direction, status) VALUES ('m-sent', $1, 'acc-old', 's', 'outbound', 'sent')`, [CO]);
    const migration = readFileSync(new URL(MIGRATION, migrationsDir), "utf8");
    for (const statement of splitSqlStatements(migration)) validateMigrationStatement(statement, NAMESPACE);
    await pg.client.query(migration);
    // The store of today also reads the tables of the migrations after 015.
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql") && f > MIGRATION).sort()) await pg.client.query(readFileSync(new URL(file, migrationsDir), "utf8"));
  }, 180_000);

  afterAll(async () => {
    await pg?.stop();
  });

  it("rows written before 015 read as the legacy client with no good sync yet", async () => {
    const store = new SqlStore(pg.db);
    for (const id of ["acc-old", "acc-min"]) {
      expect(await store.getAccount(CO, id)).toMatchObject({ id, oauth_client: null, last_good_sync_at: null });
    }
    expect((await sql(`SELECT status FROM ${NAMESPACE}.messages WHERE id = 'm-sent'`))[0]).toEqual({ status: "sent" });
  });

  it("the old INSERT statement still works after 015, and the new columns round-trip through the store", async () => {
    const store = new SqlStore(pg.db);
    await store.insertAccount({ id: "acc-new", companyId: CO, provider: "gmail", address: "demo@gmail.com", ownerUserId: null, isDefault: false });
    expect(await store.getAccount(CO, "acc-new")).toMatchObject({ oauth_client: null });
    await store.updateAccount(CO, "acc-new", { oauth_client: "agent", last_good_sync_at: "2026-12-20T06:00:00.000Z" });
    expect(await store.getAccount(CO, "acc-new")).toMatchObject({ oauth_client: "agent", last_good_sync_at: "2026-12-20T06:00:00.000Z" });
    await sql(`INSERT INTO ${NAMESPACE}.accounts (id, company_id, provider, address, oauth_client, last_good_sync_at) VALUES ('acc-int', $1, 'gmail', 'hello@partnersinbiz.online', 'internal', now())`, [CO]);
    expect(await store.getAccount(CO, "acc-int")).toMatchObject({ oauth_client: "internal" });
    // Back to the legacy client (a rollback by hand) is allowed.
    await store.updateAccount(CO, "acc-new", { oauth_client: null });
    expect(await store.getAccount(CO, "acc-new")).toMatchObject({ oauth_client: null });
  });

  it("the CHECKs refuse an unknown client and an unknown message status, and accept handed_to_gmail", async () => {
    await expect(sql(`INSERT INTO ${NAMESPACE}.accounts (id, company_id, provider, address, oauth_client) VALUES ('acc-bad', $1, 'gmail', 'x@y.co', 'legacy')`, [CO])).rejects.toThrow(/accounts_oauth_client/);
    await expect(sql(`INSERT INTO ${NAMESPACE}.oauth_sessions (state, company_id, expires_at, oauth_client) VALUES ('s-bad', $1, now(), 'other')`, [CO])).rejects.toThrow(/oauth_sessions_oauth_client/);
    await sql(`INSERT INTO ${NAMESPACE}.messages (id, company_id, account_id, subject, direction, status) VALUES ('m-handed', $1, 'acc-old', 's', 'outbound', 'handed_to_gmail')`, [CO]);
    await expect(sql(`INSERT INTO ${NAMESPACE}.messages (id, company_id, account_id, subject, direction, status) VALUES ('m-bad', $1, 'acc-old', 's', 'outbound', 'bogus')`, [CO])).rejects.toThrow(/messages_status/);
  });

  it("a connect session keeps the chosen client; an old session row reads as legacy", async () => {
    const store = new SqlStore(pg.db);
    await store.insertOAuthSession({ state: "s-int", companyId: CO, createdByUserId: "u", returnTo: null, ttlSeconds: 900, oauthClient: "internal" });
    await store.insertOAuthSession({ state: "s-old", companyId: CO, createdByUserId: "u", returnTo: null, ttlSeconds: 900 });
    expect(await store.getOAuthSession("s-int")).toMatchObject({ oauthClient: "internal", expired: false });
    expect(await store.getOAuthSession("s-old")).toMatchObject({ oauthClient: null });
  });
});

/**
 * A real Postgres (embedded-postgres from the monorepo) behind a minimal PluginContext (db, events, state, logger) that
 * enforces the host's SQL rules. Tests that need it skip when embedded-postgres is not installed.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "../../src/namespace.js";
import { freePort } from "./free-port.js";
import { splitSqlStatements, validateMigrationStatement, validateParams, validateRuntimeExecute, validateRuntimeQuery } from "./sql-guard.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const PLUGIN_ROOT = join(here, "../..");
const EMBEDDED = join(PLUGIN_ROOT, "../../db/node_modules/embedded-postgres/dist/index.js");

type PgClient = { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>; connect: () => Promise<void>; end: () => Promise<void> };

export async function embeddedAvailable(): Promise<boolean> {
  if (process.getuid?.() === 0) return false; // Postgres refuses to start as root
  try {
    await import(EMBEDDED);
    return true;
  } catch {
    return false;
  }
}

/** The host binds every `$n` occurrence as its own parameter. */
function bindLikeHost(statement: string, params: readonly unknown[]): { sql: string; values: unknown[] } {
  const values: unknown[] = [];
  const sql = statement.replace(/\$(\d+)/g, (_whole, digits: string) => {
    values.push(params[Number(digits) - 1]);
    return `$${values.length}`;
  });
  return { sql, values };
}

/** The host's db surface (SQL rules enforced) over one connection. */
function dbOn(client: PgClient) {
  return {
    namespace: NAMESPACE,
    query: async (sql: string, params: unknown[] = []) => {
      validateRuntimeQuery(sql, NAMESPACE);
      validateParams(sql, params);
      const bound = bindLikeHost(sql, params);
      // Rows cross the host's JSON RPC: dates arrive as ISO strings.
      return JSON.parse(JSON.stringify((await client.query(bound.sql, bound.values)).rows));
    },
    execute: async (sql: string, params: unknown[] = []) => {
      validateRuntimeExecute(sql, NAMESPACE);
      validateParams(sql, params);
      const bound = bindLikeHost(sql, params);
      return { rowCount: (await client.query(bound.sql, bound.values)).rowCount ?? 0 };
    },
  };
}

export interface PgHarness {
  ctx: PluginContext;
  client: PgClient;
  /** Delivers an event to the handlers registered with `ctx.events.on`. */
  deliver: (eventType: string, companyId: string, payload: unknown) => Promise<void>;
  emitted: Array<{ name: string; companyId: string; payload: unknown }>;
  reset: () => Promise<void>;
  stop: () => Promise<void>;
  /** A second worker: a ctx with only `db` and `logger`, on its own new connection (its own session, as another process). */
  openWorker: () => Promise<{ ctx: PluginContext; close: () => Promise<void> }>;
}

const TABLES = ["spend_ledger", "spend_caps", "adapter_settings", "candidates", "org_prospects", "source_runs", "icps", "tombstones", "crm_contacts", "crm_companies", "suppressed_addresses", "suppressed_domains", "source_policy_audit", "fetch_hosts", "company_settings"];

export async function startPg(): Promise<PgHarness> {
  const { default: EmbeddedPostgres } = (await import(EMBEDDED)) as { default: new (opts: Record<string, unknown>) => { initialise: () => Promise<void>; start: () => Promise<void>; stop: () => Promise<void>; getPgClient: () => PgClient } };
  const dir = mkdtempSync(join(tmpdir(), "prospecting-pg-"));
  const port = await freePort();
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: "t", password: "t", port, persistent: false, onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  const client = pg.getPgClient();
  await client.connect();
  await client.query("SET TIME ZONE 'UTC'");
  await client.query(`CREATE SCHEMA ${NAMESPACE}`);
  const migrations = join(PLUGIN_ROOT, "migrations");
  for (const file of readdirSync(migrations).sort()) {
    const sql = readFileSync(join(migrations, file), "utf8");
    for (const statement of splitSqlStatements(sql)) validateMigrationStatement(statement, NAMESPACE);
    await client.query(sql);
  }
  const handlers = new Map<string, Array<(event: PluginEvent) => Promise<void>>>();
  const emitted: PgHarness["emitted"] = [];
  const state = new Map<string, unknown>();
  const stateKey = (k: Record<string, unknown>) => JSON.stringify(k);
  const ctx = {
    db: dbOn(client),
    events: {
      on: (name: string, fn: (event: PluginEvent) => Promise<void>) => {
        handlers.set(name, [...(handlers.get(name) ?? []), fn]);
        return () => undefined;
      },
      emit: async (name: string, companyId: string, payload: unknown) => {
        emitted.push({ name, companyId, payload });
      },
    },
    state: {
      get: async (k: Record<string, unknown>) => state.get(stateKey(k)) ?? null,
      set: async (k: Record<string, unknown>, v: unknown) => void state.set(stateKey(k), v),
      delete: async (k: Record<string, unknown>) => void state.delete(stateKey(k)),
    },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
  } as unknown as PluginContext;
  return {
    ctx,
    client,
    emitted,
    async deliver(eventType, companyId, payload) {
      const event = { eventId: "e", eventType, occurredAt: new Date().toISOString(), companyId, payload } as unknown as PluginEvent;
      for (const fn of handlers.get(eventType) ?? []) await fn(event);
    },
    async reset() {
      for (const name of TABLES) await client.query(`DELETE FROM ${NAMESPACE}.${name}`);
      // The migration 004 seed rows (id seed:*) stay; everything else a test wrote goes.
      await client.query(`DELETE FROM ${NAMESPACE}.source_policies WHERE id NOT LIKE 'seed:%'`);
      emitted.length = 0;
      state.clear();
    },
    async openWorker() {
      const own = pg.getPgClient();
      await own.connect();
      await own.query("SET TIME ZONE 'UTC'");
      const worker = { db: dbOn(own), logger: ctx.logger } as unknown as PluginContext;
      return { ctx: worker, close: () => own.end() };
    },
    async stop() {
      await client.end();
      await pg.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

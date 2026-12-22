/**
 * Copied from plugin-crm/tests/helpers/pg.ts (PAR-20676), paths adjusted for Books: a real Postgres (embedded-postgres
 * from the monorepo) behind a minimal PluginContext (db, logger) that enforces the host's SQL rules, for checking what a
 * fake db cannot run: the migrations themselves, the backfill and every runtime statement. Tests that need it skip when
 * embedded-postgres is not installed (CI sets BOOKS_REQUIRE_PG, so there it fails instead).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginContext } from "@paperclipai/plugin-sdk";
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

const MIGRATIONS = join(PLUGIN_ROOT, "migrations");
export const migrationFiles = (): string[] => readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql")).sort();
const migrationNumber = (file: string): number => Number(/^(\d+)/.exec(file)?.[1] ?? 0);
export const migrationSql = (file: string): string => readFileSync(join(MIGRATIONS, file), "utf8");

async function applyMigration(client: PgClient, file: string): Promise<void> {
  const sql = migrationSql(file);
  for (const statement of splitSqlStatements(sql)) validateMigrationStatement(statement, NAMESPACE);
  await client.query(sql);
}

export interface PgHarness {
  ctx: PluginContext;
  client: PgClient;
  /** Every runtime statement the plugin sent through ctx.db, in order (each was checked by the sql-guard copy). */
  log: Array<{ kind: "query" | "execute"; sql: string }>;
  /** Truncates every table of the namespace. */
  reset: () => Promise<void>;
  /** Applies one migration file (by name, e.g. `0005_pen_names.sql`), each statement first checked against the host rules. */
  migrate: (file: string) => Promise<void>;
  stop: () => Promise<void>;
}

/** Starts a database with every migration applied, each statement first checked against the host's migration rules. */
export async function startPg(options: { upTo?: number } = {}): Promise<PgHarness> {
  const { default: EmbeddedPostgres } = (await import(EMBEDDED)) as { default: new (opts: Record<string, unknown>) => { initialise: () => Promise<void>; start: () => Promise<void>; stop: () => Promise<void>; getPgClient: () => PgClient } };
  const dir = mkdtempSync(join(tmpdir(), "books-pg-"));
  const port = await freePort();
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: "t", password: "t", port, persistent: false, onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  const client = pg.getPgClient();
  await client.connect();
  await client.query("SET TIME ZONE 'UTC'");
  await client.query(`CREATE SCHEMA ${NAMESPACE}`);
  // Books reads no core (public) tables.
  for (const file of migrationFiles()) {
    if (options.upTo && migrationNumber(file) > options.upTo) continue;
    await applyMigration(client, file);
  }
  // The plugin's own small state store (the per-installation salt lives there): in memory is enough here.
  const stateStore = new Map<string, unknown>();
  const log: Array<{ kind: "query" | "execute"; sql: string }> = [];
  const stateKey = (key: unknown) => JSON.stringify(key);
  const ctx = {
    state: { get: async (key: unknown) => stateStore.get(stateKey(key)) ?? null, set: async (key: unknown, value: unknown) => void stateStore.set(stateKey(key), value) },
    db: {
      namespace: NAMESPACE,
      query: async (sql: string, params: unknown[] = []) => {
        log.push({ kind: "query", sql });
        validateRuntimeQuery(sql, NAMESPACE);
        validateParams(sql, params);
        const bound = bindLikeHost(sql, params);
        // Rows cross the host's JSON RPC: dates arrive as ISO strings.
        return JSON.parse(JSON.stringify((await client.query(bound.sql, bound.values)).rows));
      },
      execute: async (sql: string, params: unknown[] = []) => {
        log.push({ kind: "execute", sql });
        validateRuntimeExecute(sql, NAMESPACE);
        validateParams(sql, params);
        const bound = bindLikeHost(sql, params);
        return { rowCount: (await client.query(bound.sql, bound.values)).rowCount ?? 0 };
      },
    },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
  } as unknown as PluginContext;
  return {
    ctx,
    client,
    log,
    migrate: (file: string) => applyMigration(client, file),
    async reset() {
      const tables = (await client.query(`SELECT tablename FROM pg_tables WHERE schemaname = '${NAMESPACE}'`)).rows as Array<{ tablename: string }>;
      for (const row of tables) await client.query(`TRUNCATE ${NAMESPACE}.${row.tablename} CASCADE`);
    },
    async stop() {
      await client.end();
      await pg.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * A real Postgres (embedded-postgres from the monorepo) behind a minimal
 * PluginContext (db, issues.get, logger) that enforces SQL rules for growth tables.
 * Tests that need it skip when embedded-postgres is not installed, or when the
 * process runs as root (the VPS deploy gate): embedded-postgres then spawns
 * initdb as the postgres user, which cannot reach a tree under /root (PAR-9296).
 */
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "../../src/namespace.js";
import { startEmbeddedPg } from "@partnersinbiz/pib-plugin-kit/pg-testing";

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

export interface PgHarness {
  ctx: PluginContext;
  client: PgClient;
  reset: () => Promise<void>;
  stop: () => Promise<void>;
}

/**
 * The host binds each param into a drizzle `sql` chunk, and drizzle turns a JS array into a list of params
 * (`($2, $3)`), so `ANY($2::text[])` with an array fails live (PAR-15245). Plain `pg` takes the array, so refuse it
 * here: a list goes as JSON with the kit's `textArrayParam`.
 */
function assertHostParams(params: unknown[]): void {
  params.forEach((p, i) => {
    if (Array.isArray(p)) throw new Error(`param $${i + 1} is an array; the host cannot bind it. Send JSON (textArrayParam)`);
  });
}

const GROWTH_TABLES = ["growth_programs", "growth_experiments", "growth_experiment_items"];

export async function startPg(): Promise<PgHarness> {
  const { default: EmbeddedPostgres } = (await import(EMBEDDED)) as { default: new (opts: Record<string, unknown>) => { initialise: () => Promise<void>; start: () => Promise<void>; stop: () => Promise<void>; getPgClient: () => PgClient } };
  const { pg, dir } = await startEmbeddedPg(EmbeddedPostgres, "seo-pg-");
  const client = pg.getPgClient();
  await client.connect();
  await client.query("SET TIME ZONE 'UTC'");
  await client.query(`CREATE SCHEMA ${NAMESPACE}`);
  const migrations = join(PLUGIN_ROOT, "migrations");
  for (const file of readdirSync(migrations).sort()) {
    const sql = readFileSync(join(migrations, file), "utf8");
    await client.query(sql);
  }
  const ctx = {
    db: {
      namespace: NAMESPACE,
      query: async (sql: string, params: unknown[] = []) => {
        assertHostParams(params);
        return JSON.parse(JSON.stringify((await client.query(sql, params)).rows));
      },
      execute: async (sql: string, params: unknown[] = []) => {
        assertHostParams(params);
        return { rowCount: (await client.query(sql, params)).rowCount ?? 0 };
      },
    },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    issues: { get: async () => null },
  } as unknown as PluginContext;
  return {
    ctx,
    client,
    async reset() {
      for (const name of GROWTH_TABLES) await client.query(`DELETE FROM ${NAMESPACE}.${name}`);
    },
    async stop() {
      await client.end();
      await pg.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Read-only count (PAR-15255 T4, 3.4): per company, the stored member grants that change because a `linked`
 * grant holding a non-scopable item is now refused (G7), next to the company's core and Setup modes (G6 applies
 * to a flagged member when core is `enforce` and Setup is not). Writes nothing: one READ ONLY transaction.
 *
 *   DATABASE_URL=... packages/db/node_modules/.bin/tsx scripts/count-access-grant-changes.ts [--company <id>] [--json]
 */
import { createRequire } from "node:module";
import { createDb } from "../packages/db/src/index.js";
import { grantChangesByCompany, SETUP_PLUGIN, type StoredGrantRow } from "../packages/plugins/pib-plugin-kit/src/index.js";

const { sql } = createRequire(new URL("../server/package.json", import.meta.url))("drizzle-orm");

const flag = (name: string) => process.argv.indexOf(name);
const companyArg = flag("--company") >= 0 ? process.argv[flag("--company") + 1] ?? null : null;
const asJson = flag("--json") >= 0;

type Rows<T> = T[] | { rows: T[] };
const rowsOf = <T,>(r: Rows<T>): T[] => (Array.isArray(r) ? r : r.rows);

async function main() {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("Set DATABASE_URL");
  const db = createDb(url);
  {
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SET TRANSACTION READ ONLY`);
      const rows = rowsOf(await tx.execute(sql`
        SELECT s.scope_id AS company_id, s.state_key, s.value_json
          FROM plugin_state s JOIN plugins p ON p.id = s.plugin_id
         WHERE p.plugin_key = ${SETUP_PLUGIN} AND s.scope_kind = 'company' AND s.namespace = 'access' AND s.state_key LIKE 'u:%'
           AND (${companyArg}::text IS NULL OR s.scope_id = ${companyArg})`)) as { company_id: string; state_key: string; value_json: unknown }[];
      const core = rowsOf(await tx.execute(sql`SELECT id::text AS id, name, member_restriction_mode AS mode FROM companies`)) as { id: string; name: string; mode: string }[];
      const schemas = rowsOf(await tx.execute(sql`SELECT table_schema FROM information_schema.tables WHERE table_name = 'access_settings' AND table_schema LIKE 'plugin_setup_%'`)) as { table_schema: string }[];
      const setup = schemas.length
        ? (rowsOf(await tx.execute(sql.raw(`SELECT company_id::text AS company_id, mode FROM "${schemas[0]!.table_schema.replace(/"/g, "")}".access_settings`))) as { company_id: string; mode: string }[])
        : [];
      return { rows, core, setup };
    });
    const changes = grantChangesByCompany(result.rows.map((r): StoredGrantRow => ({ companyId: r.company_id, stateKey: r.state_key, value: r.value_json })));
    const coreOf = new Map(result.core.map((c) => [c.id, c]));
    const setupOf = new Map(result.setup.map((s) => [s.company_id, s.mode]));
    const report = changes.map((c) => ({
      companyId: c.companyId,
      name: coreOf.get(c.companyId)?.name ?? null,
      coreMode: coreOf.get(c.companyId)?.mode ?? null,
      setupMode: setupOf.get(c.companyId) ?? "off",
      grants: c.grants,
      changed: c.changed.length,
      people: c.changed,
    }));
    if (asJson) return console.log(JSON.stringify(report, null, 2));
    for (const r of report) {
      console.log(`${r.name ?? r.companyId} [core ${r.coreMode}, setup ${r.setupMode}]: ${r.changed} of ${r.grants} grants change`);
      for (const p of r.people) console.log(`  ${p.userId}: ${p.keys.join(", ")}`);
    }
    console.log(`Total: ${report.reduce((n, r) => n + r.changed, 0)} grants change in ${report.filter((r) => r.changed).length} of ${report.length} companies.`);
  }
}

void main().then(() => process.exit(0), (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import { findOpenTaskShadowMismatches } from "../server/src/services/plugin-caller-shadow-check.js";

/**
 * PAR-16697 stage 1d (PAR-17369): the open-task shadow comparison. Read-only.
 * Lists every open task with an empty list of people whose old answer names an
 * active member who is not an owner or admin. Stage 3 needs it to list none.
 * See doc/DATABASE.md "Shadow check".
 *
 *   pnpm plugin-caller:shadow-check
 *   options: --company <company-id>, --json
 *
 * Exit code 0 when it lists none, 2 when it lists any, 1 on an error.
 */

function parseFlag(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : null;
}

async function main() {
  const known = new Set(["--company", "--json"]);
  const unknown = process.argv.slice(2).filter((arg) => arg.startsWith("--") && arg !== "--" && !known.has(arg));
  if (unknown.length > 0) throw new Error(`unknown option ${unknown.join(", ")}`);
  if (process.argv.includes("--company") && !parseFlag("--company")) throw new Error("--company needs a company id");

  const config = loadConfig();
  const dbUrl =
    process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;
  const db = createDb(dbUrl);
  try {
    const rows = await findOpenTaskShadowMismatches(db, { companyId: parseFlag("--company") ?? undefined });
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify(rows, null, 2));
    } else {
      const tasks = new Set(rows.map((row) => `${row.companyId}\u0000${row.issueId}`));
      console.log(`open tasks with an empty list and a member in the old answer: ${tasks.size} tasks, ${rows.length} (task, member) pairs`);
      for (const row of rows) {
        console.log(`- company ${row.companyId} task ${row.issueId}: member ${row.userId} (${row.role ?? "no role"}) by ${row.finder}${row.depth === null ? "" : ` at depth ${row.depth}`}`);
      }
    }
    if (rows.length > 0) process.exitCode = 2;
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`plugin caller shadow check failed: ${message}`);
  process.exitCode = 1;
});

import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import { runOpenTaskShadowCheckCli } from "../server/src/services/plugin-caller-shadow-check.js";

/**
 * PAR-16697 stage 1d (PAR-17369): the open-task shadow comparison. Read-only.
 * Lists every open task with an empty list of people whose old answer names an
 * active member who is not an owner or admin. Stage 3 needs it to list none.
 * See doc/DATABASE.md "Shadow check". The logic and its test live in
 * `runOpenTaskShadowCheckCli`; this file only opens the database.
 *
 *   pnpm plugin-caller:shadow-check
 *   options: --company <company-id>, --json
 *
 * Exit code 0 when it lists none, 2 when it lists any, 1 on an error.
 */

async function main() {
  const config = loadConfig();
  const dbUrl =
    process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;
  const db = createDb(dbUrl);
  try {
    process.exitCode = await runOpenTaskShadowCheckCli(db, process.argv.slice(2));
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`plugin caller shadow check failed: ${message}`);
  process.exitCode = 1;
});

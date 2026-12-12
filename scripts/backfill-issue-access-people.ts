import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import { backfillIssueAccessPeople } from "../server/src/services/issue-access-people-backfill.js";

/**
 * PAR-16697 stage 1 (PAR-17370): fill `issue_access_people` for tasks from
 * before stage 1a. Insert-only and rerunnable; see doc/DATABASE.md.
 *
 *   pnpm issue-access-people:backfill -- --dry-run
 *   pnpm issue-access-people:backfill
 *   options: --company <company-id>, --batch-size <rows per insert, default 500>
 */

function parseFlag(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : null;
}

async function main() {
  const known = new Set(["--dry-run", "--company", "--batch-size"]);
  const unknown = process.argv.slice(2).filter((arg) => arg.startsWith("--") && arg !== "--" && !known.has(arg));
  if (unknown.length > 0) throw new Error(`unknown option ${unknown.join(", ")}`);
  const batchSizeFlag = parseFlag("--batch-size");
  const batchSize = batchSizeFlag ? Number(batchSizeFlag) : undefined;
  if (batchSize !== undefined && (!Number.isInteger(batchSize) || batchSize < 1)) throw new Error("--batch-size must be a positive integer");
  if (process.argv.includes("--company") && !parseFlag("--company")) throw new Error("--company needs a company id");

  const config = loadConfig();
  const dbUrl =
    process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;
  const db = createDb(dbUrl);
  try {
    await backfillIssueAccessPeople(db, {
      companyId: parseFlag("--company") ?? undefined,
      dryRun: process.argv.includes("--dry-run"),
      batchSize,
    });
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`issue_access_people backfill failed: ${message}`);
  process.exitCode = 1;
});

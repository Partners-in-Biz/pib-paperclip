import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

// PAR-22420: 0477 alters a table every agent write inserts into, so it starts with a local lock timeout.
// The default must stay true: rows from before it, and rows written after a rollback, pass on.
const migrationSql = await readFile(new URL("./migrations/0477_run_access_tasks_passes_on.sql", import.meta.url), "utf8");

it("0477 sets a local lock timeout and only adds passes_on, default true", () => {
  const statements = migrationSql.split("--> statement-breakpoint").map((part) =>
    part.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim()).filter(Boolean);
  expect(statements).toEqual([
    "SET LOCAL lock_timeout = '5s';",
    'ALTER TABLE "run_access_tasks" ADD COLUMN "passes_on" boolean DEFAULT true NOT NULL;',
  ]);
});

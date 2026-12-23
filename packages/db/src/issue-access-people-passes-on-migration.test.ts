import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

// PAR-23134: 0478 alters a table every person action and agent write inserts into, so it starts with a local lock timeout.
// The default must stay true: rows from before it, and rows written after a rollback, pass on.
const migrationSql = await readFile(new URL("./migrations/0478_issue_access_people_passes_on.sql", import.meta.url), "utf8");

it("0478 sets a local lock timeout and only adds passes_on, default true", () => {
  const statements = migrationSql.split("--> statement-breakpoint").map((part) =>
    part.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim()).filter(Boolean);
  expect(statements).toEqual([
    "SET LOCAL lock_timeout = '5s';",
    'ALTER TABLE "issue_access_people" ADD COLUMN "passes_on" boolean DEFAULT true NOT NULL;',
  ]);
});

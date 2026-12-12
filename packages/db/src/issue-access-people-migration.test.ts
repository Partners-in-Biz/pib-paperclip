import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

// PAR-17366: 0468 adds foreign keys to `issues` and `heartbeat_runs`, which lock those hot tables. Like
// 0465 to 0467 it starts with a local lock timeout, so a busy table fails the migration instead of
// queueing every writer behind it. It only creates tables: it alters and drops nothing existing.
const migrationSql = await readFile(new URL("./migrations/0468_issue_access_people.sql", import.meta.url), "utf8");

describe("issue access people migration (0468)", () => {
  it("starts with a local lock timeout", () => {
    expect(migrationSql.startsWith("SET LOCAL lock_timeout = '5s';")).toBe(true);
  });

  it("creates its two tables and changes no existing table", () => {
    const statements = migrationSql.split("--> statement-breakpoint").map((part) =>
      part.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim()).filter(Boolean);
    expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s';");
    for (const statement of statements.slice(1)) {
      expect(statement, statement).toMatch(
        /^(CREATE TABLE "(issue_access_people|run_access_tasks)"|ALTER TABLE "(issue_access_people|run_access_tasks)" ADD CONSTRAINT|CREATE (UNIQUE )?INDEX "[a-z_]+" ON "(issue_access_people|run_access_tasks)")/,
      );
    }
    expect(statements.join("\n")).not.toMatch(/\bDROP\b/);
  });
});

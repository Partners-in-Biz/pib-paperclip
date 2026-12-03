import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

// PAR-16288 (plan PAR-16281 Stage 2): migration 0461 adds finance_events.responsible_user_id and its
// index. Up, insert with and without the column, run the rollback SQL from the file's comment, up again.

const support = await getEmbeddedPostgresTestSupport();
const migrationFile = "0461_finance_event_responsible_user.sql";
const indexName = "finance_events_company_user_occurred_idx";

function rollbackStatements(content: string): string[] {
  const block = content.split("-- Rollback:")[1] ?? "";
  return block
    .split("\n")
    .filter((line) => /^--\s{3}\S/.test(line))
    .map((line) => line.replace(/^--\s+/, ""))
    .filter((line) => line.trim());
}

(support.supported ? describe : describe.skip)("finance_events responsible user migration (0461)", () => {
  it("adds a nullable column and index, rolls back cleanly, and replays", async () => {
    const database = await startEmbeddedPostgresTestDatabase("finance-event-responsible-user-");
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      const content = await readFile(new URL(`./migrations/${migrationFile}`, import.meta.url), "utf8");
      const up = content.split("--> statement-breakpoint").filter((statement) => statement.trim());
      const rollback = rollbackStatements(content);
      expect(rollback).toEqual([
        'DROP INDEX IF EXISTS "finance_events_company_user_occurred_idx";',
        'ALTER TABLE "finance_events" DROP COLUMN IF EXISTS "responsible_user_id";',
      ]);

      const columnState = async () => (await sql`
        SELECT is_nullable, column_default, data_type FROM information_schema.columns
        WHERE table_name = 'finance_events' AND column_name = 'responsible_user_id'`)[0] ?? null;
      const indexDef = async () => (await sql`SELECT indexdef FROM pg_indexes WHERE indexname = ${indexName}`)[0]?.indexdef ?? null;

      // Up (applied by the test database's migrate step).
      expect(await columnState()).toEqual({ is_nullable: "YES", column_default: null, data_type: "text" });
      expect(await indexDef()).toContain("(company_id, responsible_user_id, occurred_at)");

      const [company] = await sql`INSERT INTO companies (name, issue_prefix) VALUES ('Finance migration', 'FEM1') RETURNING id`;
      const insert = (key: string, user?: string) => user === undefined
        ? sql`INSERT INTO finance_events (company_id, idempotency_key, event_kind, biller, amount_cents, occurred_at)
            VALUES (${company!.id}, ${key}, 'inference_charge', 'higgsfield', 12.5, '2026-12-01T00:00:00Z') RETURNING id, responsible_user_id`
        : sql`INSERT INTO finance_events (company_id, idempotency_key, event_kind, biller, amount_cents, occurred_at, responsible_user_id)
            VALUES (${company!.id}, ${key}, 'inference_charge', 'higgsfield', 12.5, '2026-12-01T00:00:00Z', ${user}) RETURNING id, responsible_user_id`;
      expect((await insert("without"))[0]!.responsible_user_id).toBeNull();
      expect((await insert("with", "user-alice"))[0]!.responsible_user_id).toBe("user-alice");

      // Rollback: the column and index go, events stay and still insert.
      for (const statement of rollback) await sql.unsafe(statement);
      expect(await columnState()).toBeNull();
      expect(await indexDef()).toBeNull();
      expect((await sql`SELECT count(*)::int AS count FROM finance_events WHERE company_id = ${company!.id}`)[0]!.count).toBe(2);
      await sql`INSERT INTO finance_events (company_id, idempotency_key, event_kind, biller, amount_cents, occurred_at)
        VALUES (${company!.id}, 'after-rollback', 'inference_charge', 'higgsfield', 12.5, '2026-12-01T00:00:00Z')`;

      // Up again, twice (every statement is replayable); old rows read null.
      for (let replay = 0; replay < 2; replay++) {
        for (const statement of up) await sql.unsafe(statement);
      }
      expect(await columnState()).toEqual({ is_nullable: "YES", column_default: null, data_type: "text" });
      expect(await indexDef()).toContain("(company_id, responsible_user_id, occurred_at)");
      const rows = await sql`SELECT idempotency_key, responsible_user_id FROM finance_events WHERE company_id = ${company!.id} ORDER BY idempotency_key`;
      expect(rows.map((row) => [row.idempotency_key, row.responsible_user_id])).toEqual([
        ["after-rollback", null],
        ["with", null],
        ["without", null],
      ]);
      expect((await insert("again", "user-bob"))[0]!.responsible_user_id).toBe("user-bob");
    } finally {
      await sql.end();
      await database.cleanup();
    }
  }, 120_000);
});

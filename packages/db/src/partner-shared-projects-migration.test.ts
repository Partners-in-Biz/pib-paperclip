import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { applyPendingMigrations, inspectMigrations } from "./client.js";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

const migrationName = "0465_partner_shared_projects.sql";
const migrationSql = await readFile(new URL(`./migrations/${migrationName}`, import.meta.url), "utf8");
const migrationHash = createHash("sha256").update(migrationSql).digest("hex");
// M4 B5 (PAR-16434): the agent author on the two partner-input tables, applied after 0465.
const agentAuthorMigrationName = "0467_partner_input_agent_author.sql";
const agentAuthorMigrationSql = await readFile(new URL(`./migrations/${agentAuthorMigrationName}`, import.meta.url), "utf8");
const agentAuthorMigrationHash = createHash("sha256").update(agentAuthorMigrationSql).digest("hex");
const pluginViewsOf0450 = (await readFile(new URL("./migrations/0450_plugin_core_read_views.sql", import.meta.url), "utf8"))
  .split("--> statement-breakpoint").map((statement) => statement.trim())
  .filter((statement) => /^CREATE OR REPLACE VIEW "plugin_core_read"\."(issues|issue_comments)"/.test(statement)
    || statement.startsWith("REVOKE ALL ON \"plugin_core_read\".\"issues\""));
const newTables = ["project_partner_shares", "issue_external_shares", "issue_partner_comments", "project_partner_task_requests"];
const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

type Sql = ReturnType<typeof postgres>;

/** Put the database back to the state before 0465, as on a server that has not deployed it yet. */
async function unapply(sql: Sql) {
  await sql.unsafe(`DROP TABLE ${[...newTables].reverse().map((t) => `"${t}"`).join(", ")}`);
  // The plugin_core_read views of 0465 read the new columns: drop them with the columns and put back 0450's.
  await sql`ALTER TABLE issue_comments DROP COLUMN visibility CASCADE, DROP COLUMN external_shared_project_id CASCADE`;
  await sql`ALTER TABLE issues DROP COLUMN external_visibility CASCADE`;
  for (const statement of pluginViewsOf0450) await sql.unsafe(statement);
  await sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash IN (${migrationHash}, ${agentAuthorMigrationHash})`;
}

/** The insert shapes the server uses today, which name none of the new columns. */
async function insertTodaysRows(sql: Sql) {
  const companyId = randomUUID(), projectId = randomUUID(), issueId = randomUUID(), commentId = randomUUID();
  await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${companyId}, 'Host', ${`H${companyId.slice(0, 5)}`})`;
  await sql`INSERT INTO projects (id, company_id, name) VALUES (${projectId}, ${companyId}, 'Project')`;
  await sql`INSERT INTO issues (id, company_id, project_id, title, description, status, priority, visibility, origin_kind)
    VALUES (${issueId}, ${companyId}, ${projectId}, 'Task', 'Body', 'todo', 'medium', 'open', 'manual')`;
  await sql`INSERT INTO issue_comments (id, company_id, issue_id, author_user_id, author_type, body)
    VALUES (${commentId}, ${companyId}, ${issueId}, 'user-1', 'user', 'Comment')`;
  return { companyId, projectId, issueId, commentId };
}

async function hotTableShape(sql: Sql) {
  return {
    constraints: (await sql`SELECT conrelid::regclass::text AS t, conname FROM pg_constraint
      WHERE conrelid IN ('issues'::regclass, 'issue_comments'::regclass) AND contype <> 'n' ORDER BY 1, 2`).map((r) => `${r.t}.${r.conname}`),
    indexes: (await sql`SELECT tablename, indexname FROM pg_indexes
      WHERE tablename IN ('issues', 'issue_comments') ORDER BY 1, 2`).map((r) => `${r.tablename}.${r.indexname}`),
  };
}

describePostgres("partner shared projects migration (0465)", () => {
  it("starts with a local lock timeout, runs inside the per-file transaction and drops nothing", async () => {
    expect(migrationSql.startsWith("SET LOCAL lock_timeout = '5s';")).toBe(true);
    // SET LOCAL only holds inside the transaction the runner opens per file.
    const runner = await readFile(new URL("./client.ts", import.meta.url), "utf8");
    const topLevel = runner.match(/MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS = new Set\(\[([\s\S]*?)\]\)/)?.[1];
    expect(topLevel).toBeDefined();
    expect(topLevel).not.toContain(migrationName);
    const statements = migrationSql.replace(/^\s*--.*$/gm, "");
    expect(statements).not.toMatch(/\bDROP\b/i);
    expect(migrationSql).toMatch(/^-- .*Forward only/m);
  });

  it("applies on a database with data, keeps every row and adds nothing but columns to the hot tables", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-partner-shared-projects-migration-");
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      await unapply(sql);
      const seeded = await insertTodaysRows(sql);
      const before = {
        issues: await sql`SELECT * FROM issues ORDER BY id`,
        comments: await sql`SELECT * FROM issue_comments ORDER BY id`,
      };
      const shapeBefore = await hotTableShape(sql);
      expect(await inspectMigrations(database.connectionString))
        .toMatchObject({ status: "needsMigrations", pendingMigrations: [migrationName, agentAuthorMigrationName] });

      await applyPendingMigrations(database.connectionString);

      const issuesAfter = await sql`SELECT * FROM issues ORDER BY id`;
      const commentsAfter = await sql`SELECT * FROM issue_comments ORDER BY id`;
      expect(issuesAfter.map(({ external_visibility: _v, ...row }) => row)).toEqual([...before.issues]);
      expect(commentsAfter.map(({ visibility: _v, external_shared_project_id: _p, ...row }) => row)).toEqual([...before.comments]);
      expect(issuesAfter.find((r) => r.id === seeded.issueId)?.external_visibility).toBe("internal");
      expect(commentsAfter.find((r) => r.id === seeded.commentId)).toMatchObject({ visibility: "internal", external_shared_project_id: null });
      expect(await hotTableShape(sql)).toEqual(shapeBefore);

      const constraints = (await sql`SELECT conrelid::regclass::text AS t, conname, confdeltype FROM pg_constraint
        WHERE conrelid::regclass::text = ANY(${newTables}) AND contype IN ('f', 'c') ORDER BY 1, 2`)
        .map((r) => `${r.conname}:${r.confdeltype}`);
      expect(constraints).toEqual([
        "issue_external_shares_company_issue_fk:c",
        "issue_external_shares_proposed_by_company_fk:n",
        "issue_partner_comments_author_check: ",
        "issue_partner_comments_company_issue_fk:c",
        "issue_partner_comments_share_fk:c",
        "project_partner_shares_company_fk:c",
        "project_partner_shares_company_project_fk:c",
        "project_partner_shares_distinct_check: ",
        "project_partner_shares_partner_company_fk:c",
        "project_partner_shares_role_check: ",
        "project_partner_shares_status_check: ",
        "project_partner_task_requests_accepted_issue_fk:n",
        "project_partner_task_requests_author_check: ",
        "project_partner_task_requests_company_fk:c",
        "project_partner_task_requests_share_fk:c",
        "project_partner_task_requests_status_check: ",
      ]);
      for (const table of newTables) {
        expect(await sql.unsafe(`SELECT count(*)::int AS count FROM "${table}"`)).toEqual([{ count: 0 }]);
      }
      // The plugin views carry the new columns (drift guard AC-P16) and still hide chats.
      for (const [view, added] of [["issues", ["external_visibility"]], ["issue_comments", ["visibility", "external_shared_project_id"]]] as const) {
        const viewColumns = (await sql`SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'plugin_core_read' AND table_name = ${view} ORDER BY ordinal_position`).map((r) => r.column_name);
        expect(viewColumns.slice(-added.length)).toEqual([...added]);
      }
      expect(await sql`SELECT count(*)::int AS n FROM plugin_core_read.issues WHERE id = ${seeded.issueId}`).toEqual([{ n: 1 }]);
      expect(await inspectMigrations(database.connectionString)).toMatchObject({ status: "upToDate" });
    } finally {
      await sql.end();
      await database.cleanup();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("fails on lock_timeout instead of waiting while another session holds a lock on issues", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-partner-shared-projects-lock-");
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    const holder = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      await unapply(sql);
      const held = await holder.reserve();
      await held`BEGIN`;
      // The weakest table lock: a plain reader. ADD COLUMN still has to wait for it.
      await held`LOCK TABLE issues IN ACCESS SHARE MODE`;
      const started = Date.now();
      const failure = await applyPendingMigrations(database.connectionString).then(() => null, (error: unknown) => error);
      const waitedMs = Date.now() - started;
      expect(failure).toMatchObject({ code: "55P03" });
      expect(waitedMs).toBeLessThan(30_000);
      // The whole file rolled back: no column, no table, no history row.
      expect(await sql`SELECT 1 FROM information_schema.columns WHERE table_name = 'issues' AND column_name = 'external_visibility'`).toHaveLength(0);
      expect(await sql`SELECT to_regclass('project_partner_shares') AS t`).toEqual([{ t: null }]);
      expect(await inspectMigrations(database.connectionString))
        .toMatchObject({ status: "needsMigrations", pendingMigrations: [migrationName, agentAuthorMigrationName] });

      await held`ROLLBACK`;
      held.release();
      await applyPendingMigrations(database.connectionString);
      expect(await inspectMigrations(database.connectionString)).toMatchObject({ status: "upToDate" });
    } finally {
      await holder.end();
      await sql.end();
      await database.cleanup();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("accepts today's insert statements for issues and issue_comments and stores them internal", async () => {
    const database = await startEmbeddedPostgresTestDatabase("paperclip-partner-shared-projects-inserts-");
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      const seeded = await insertTodaysRows(sql);
      expect(await sql`SELECT external_visibility FROM issues WHERE id = ${seeded.issueId}`)
        .toEqual([{ external_visibility: "internal" }]);
      expect(await sql`SELECT visibility, external_shared_project_id FROM issue_comments WHERE id = ${seeded.commentId}`)
        .toEqual([{ visibility: "internal", external_shared_project_id: null }]);
    } finally {
      await sql.end();
      await database.cleanup();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("0467: a partner comment or proposal needs a person or an agent author; an agent alone is enough", async () => {
    expect(agentAuthorMigrationSql.startsWith("SET LOCAL lock_timeout = '5s';")).toBe(true);
    expect(agentAuthorMigrationSql).toMatch(/^-- .*Forward only/m);
    const database = await startEmbeddedPostgresTestDatabase("paperclip-partner-input-agent-author-");
    const sql = postgres(database.connectionString, { max: 1, onnotice: () => {} });
    try {
      const host = await insertTodaysRows(sql);
      const partnerId = randomUUID(), shareId = randomUUID(), agentId = randomUUID();
      await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${partnerId}, 'Partner', ${`P${partnerId.slice(0, 5)}`})`;
      await sql`INSERT INTO project_partner_shares (id, company_id, project_id, partner_company_id, partner_link_id, role, status)
        VALUES (${shareId}, ${host.companyId}, ${host.projectId}, ${partnerId}, 'link-1', 'collaborator', 'active')`;
      const comment = (user: string | null, agent: string | null) => sql`INSERT INTO issue_partner_comments
        (company_id, issue_id, share_id, author_user_id, author_agent_id, body) VALUES (${host.companyId}, ${host.issueId}, ${shareId}, ${user}, ${agent}, 'x')`;
      const request = (user: string | null, agent: string | null) => sql`INSERT INTO project_partner_task_requests
        (company_id, share_id, author_user_id, author_agent_id, title, priority) VALUES (${host.companyId}, ${shareId}, ${user}, ${agent}, 'x', 'medium')`;
      for (const insert of [comment, request]) {
        await insert("partner-user", null);
        await insert(null, agentId);
        await insert("partner-user", agentId);
        await expect(insert(null, null)).rejects.toMatchObject({ code: "23514" });
      }
    } finally {
      await sql.end();
      await database.cleanup();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});

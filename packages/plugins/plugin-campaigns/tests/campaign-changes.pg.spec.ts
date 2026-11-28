/**
 * 023: table `campaign_changes` (Stage 5a, PAR-9248). The 0.25.0 campaign statements (copied here as they shipped) must
 * still run against the new schema, so a rollback to 0.25.0 keeps working (rule PAR-4100).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertCampaign, insertCampaignChange, listCampaignChanges } from "../src/db.js";
import { createCampaign } from "../src/domain.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";
import { splitSqlStatements, validateMigrationStatement } from "./helpers/sql-guard.js";

const available = await embeddedAvailable();
const FILE = readFileSync(join(import.meta.dirname, "../migrations/023_campaigns.sql"), "utf8");
const T = `${NAMESPACE}.campaigns`;
const C = `${NAMESPACE}.campaign_changes`;

/** plugin-campaigns 0.25.0 `insertCampaign`, `saveCampaign`, `setCampaignStatus`, `setCampaignMode` and `deleteCampaignRow`, as they shipped. */
const OLD = {
  insert: `INSERT INTO ${T}
      (id, company_id, name, description, status, from_name, from_local, reply_to, audience_tags, start_at, end_at, approval_issue_id, winner_variant,
       client_kind, client_ref, client_name, audience_mode, delivery, owner_user_id, owner_agent_id, feed_url, feed_category, feed_item_keys, autopilot_mode)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23::jsonb, $24)`,
  save: `UPDATE ${T}
        SET name = $2, description = $3, status = $4, from_name = $5, from_local = $6, reply_to = $7,
            audience_tags = $8::jsonb, start_at = $9, end_at = $10, approval_issue_id = $11, winner_variant = $12,
            client_kind = $13, client_ref = $14, client_name = $15, audience_mode = $16, delivery = $17, updated_at = now()
      WHERE id = $1`,
  status: `UPDATE ${T} SET status = $3, paused_by = $4, updated_at = now() WHERE id = $1 AND company_id = $2`,
  mode: `UPDATE ${T} SET autopilot_mode = $3, updated_at = now() WHERE id = $1 AND company_id = $2`,
  remove: `DELETE FROM ${T} WHERE company_id = $1 AND id = $2`,
};

describe("023_campaigns.sql", () => {
  it("passes the host migration guard, only creates the table and its index, and has no quotes in comments", () => {
    for (const statement of splitSqlStatements(FILE)) {
      expect(() => validateMigrationStatement(statement, NAMESPACE), statement.slice(0, 80)).not.toThrow();
    }
    for (const line of FILE.split("\n").filter((l) => l.trim().startsWith("--"))) expect(line).not.toMatch(/['"]/);
    const sql = FILE.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(sql).not.toMatch(/\b(delete|drop|update|alter)\b/i);
    expect(splitSqlStatements(sql).map((s) => s.trim().split(/\s+/).slice(0, 2).join(" "))).toEqual(["CREATE TABLE", "CREATE INDEX"]);
  });
});

describe.skipIf(!available)("campaign_changes (postgres)", () => {
  let h: PgHarness;
  beforeAll(async () => {
    h = await startPg();
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  beforeEach(async () => {
    await h.reset();
  });
  const q = (sql: string, params: unknown[] = []) => h.client.query(sql, params);

  it("applies over the previous head (001-022) with seeded campaigns, which stay as they were", async () => {
    await q(`DROP TABLE ${C}`);
    await q(`INSERT INTO ${T} (id, company_id, name, status, autopilot_mode, paused_by) VALUES ('cmp1', 'c', 'Spring', 'paused', 'off', 'user:u')`);
    await q(FILE);
    expect((await q(`SELECT id, status, autopilot_mode, paused_by FROM ${T}`)).rows).toEqual([{ id: "cmp1", status: "paused", autopilot_mode: "off", paused_by: "user:u" }]);
    expect((await q(`SELECT count(*)::int AS n FROM ${C}`)).rows).toEqual([{ n: 0 }]);
  });

  it("runs the 0.25.0 insert, save, status, mode and delete against the new schema", async () => {
    const run = (sql: string, params: unknown[]) => h.ctx.db.execute(sql, params);
    const fields = (id: string) => [id, "c", "Old", "", "draft", "PiB", "hello", null, JSON.stringify(["vip"]), null, null, null, null, null, null, null, "tags", "email", "user-peet", null, null, null, null, "safe"];
    await run(OLD.insert, fields("old-1"));
    await run(OLD.save, ["old-1", "Old 2", "d", "active", "PiB", "hello", null, JSON.stringify(["vip"]), null, null, null, null, null, null, null, "tags", "email"]);
    await run(OLD.status, ["old-1", "c", "paused", "agent:a"]);
    await run(OLD.mode, ["old-1", "c", "off"]);
    // A change row from this version does not stop the old code working on the same campaign.
    await insertCampaignChange(h.ctx, { companyId: "c", campaignId: "old-1", kind: "pause", state: "applied", proposedBy: "agent:a" });
    await run(OLD.status, ["old-1", "c", "active", null]);
    expect((await q(`SELECT name, status, autopilot_mode, paused_by FROM ${T} WHERE id = 'old-1'`)).rows).toEqual([{ name: "Old 2", status: "active", autopilot_mode: "off", paused_by: null }]);
    // The old delete only undoes a failed insert, before any change exists.
    await run(OLD.insert, fields("old-2"));
    await run(OLD.remove, ["c", "old-2"]);
    expect((await q(`SELECT count(*)::int AS n FROM ${T} WHERE id = 'old-2'`)).rows).toEqual([{ n: 0 }]);
  });

  it("writes and reads rows per company and campaign, newest first, and the checks refuse an unknown kind or state", async () => {
    const campaign = createCampaign({ companyId: "c", name: "New" });
    await insertCampaign(h.ctx, campaign);
    const first = await insertCampaignChange(h.ctx, { companyId: "c", campaignId: campaign.id, kind: "mode", state: "applied", proposedBy: "user:u", reason: " Too  many\nbounces. ", detail: { from: "safe", to: "off" } });
    await q(`UPDATE ${C} SET created_at = now() - interval '1 hour' WHERE id = $1`, [first]);
    await insertCampaignChange(h.ctx, { companyId: "c", campaignId: campaign.id, kind: "winner", state: "proposed", proposedBy: "agent:a", evidence: { a: { sends: 40 }, b: { sends: 41 } } });
    const rows = await listCampaignChanges(h.ctx, "c", campaign.id);
    expect(rows.map((r) => [r.kind, r.state, r.decidedBy, r.decidedAt === null])).toEqual([
      ["winner", "proposed", null, true],
      ["mode", "applied", "user:u", false],
    ]);
    expect(rows[0]!.evidence).toEqual({ a: { sends: 40 }, b: { sends: 41 } });
    expect(rows[1]).toMatchObject({ reason: "Too many bounces.", detail: { from: "safe", to: "off" } });
    expect(await listCampaignChanges(h.ctx, "other", campaign.id)).toEqual([]);
    await expect(q(`INSERT INTO ${C} (id, company_id, campaign_id, kind, state, proposed_by) VALUES ('x', 'c', $1, 'rename', 'applied', 'user:u')`, [campaign.id])).rejects.toThrow(/campaign_changes_kind/);
    await expect(q(`INSERT INTO ${C} (id, company_id, campaign_id, kind, state, proposed_by) VALUES ('y', 'c', $1, 'pause', 'done', 'user:u')`, [campaign.id])).rejects.toThrow(/campaign_changes_state/);
    await expect(q(`INSERT INTO ${C} (id, company_id, campaign_id, kind, state, proposed_by) VALUES ('z', 'c', 'nope', 'pause', 'applied', 'user:u')`)).rejects.toThrow(/foreign key/);
  });
});

/**
 * Stage 4d rollback (plan PAR-9192 revision 2, sections 6 and 7; PAR-9245): the patch release's migration, run against a
 * fixture with an active and a draft `client_list` campaign (and a paused one, a completed one and a tag campaign that
 * must stay as they are). After it, the older code can neither send their due steps, resume, approve nor launch them.
 * The guards checked here (dueEnrollments, assertCanLaunch, the resume rule, campaignByApprovalIssue) are unchanged
 * from 0.30.0: this branch is 0.30.0 plus the migration (rollback patch release 0.31.1).
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { campaignByApprovalIssue, dueEnrollments, getCampaign } from "../src/db.js";
import { assertCanEnroll, assertCanLaunch, assertCanRequestApproval, CampaignError } from "../src/domain.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";
import { splitSqlStatements, validateMigrationStatement } from "./helpers/sql-guard.js";

const available = await embeddedAvailable();
const CO = "co-1";
const ROLLBACK_SQL = readFileSync(new URL("../migrations/026_rollback_stage4d_client_list.sql", import.meta.url), "utf8");

describe.skipIf(!available)("Stage 4d rollback patch (postgres)", () => {
  let h: PgHarness;
  const q = (sql: string, values?: unknown[]) => h.client.query(sql, values);
  const runPatch = async () => {
    for (const statement of splitSqlStatements(ROLLBACK_SQL)) validateMigrationStatement(statement, NAMESPACE);
    await q(ROLLBACK_SQL);
  };
  const row = async (id: string) => (await q(`SELECT status, approval_issue_id, updated_at FROM ${NAMESPACE}.campaigns WHERE id = $1`, [id])).rows[0] as { status: string; approval_issue_id: string | null; updated_at: Date };

  beforeAll(async () => {
    h = await startPg();
    const campaign = (id: string, status: string, mode: string, issue: string | null) =>
      q(
        `INSERT INTO ${NAMESPACE}.campaigns (id, company_id, name, status, client_kind, client_ref, client_name, audience_mode, approval_issue_id, updated_at)
         VALUES ($1, $2, $1, $3, 'company', 'acme', 'Acme', $4, $5, '2026-12-01T00:00:00Z')`,
        [id, CO, status, mode, issue],
      );
    await campaign("list-active", "active", "client_list", "issue-active");
    await campaign("list-draft", "draft", "client_list", "issue-draft");
    await campaign("list-paused", "paused", "client_list", null);
    await campaign("list-done", "completed", "client_list", "issue-done");
    await campaign("tags-active", "active", "tags", "issue-tags");
    // One member part-way through each campaign that can send, with step 2 due now.
    const enrol = (id: string, campaignId: string, contact: string) =>
      q(
        `INSERT INTO ${NAMESPACE}.campaign_enrollments (id, company_id, campaign_id, contact_id, status, step_position, next_due_at)
         VALUES ($1, $2, $3, $4, 'running', 2, now() - interval '1 hour')`,
        [id, CO, campaignId, contact],
      );
    await enrol("e-list-active", "list-active", "member:m-ada");
    await enrol("e-list-paused", "list-paused", "member:m-bob");
    await enrol("e-tags", "tags-active", "ada");
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });

  it("before the patch the active list campaign's due step would be sent", async () => {
    expect((await dueEnrollments(h.ctx)).map((e) => e.id).sort()).toEqual(["e-list-active", "e-tags"]);
  });

  it("completes every client_list campaign that is not completed and clears its approval issue", async () => {
    await runPatch();
    for (const id of ["list-active", "list-draft", "list-paused"]) expect(await row(id)).toMatchObject({ status: "completed", approval_issue_id: null });
    // Already completed and other audiences: untouched.
    expect(await row("list-done")).toMatchObject({ status: "completed", approval_issue_id: "issue-done", updated_at: new Date("2026-12-01T00:00:00Z") });
    expect(await row("tags-active")).toMatchObject({ status: "active", approval_issue_id: "issue-tags", updated_at: new Date("2026-12-01T00:00:00Z") });
  });

  it("older code sends no further step: the tick skips the completed campaign, the person stays where they were", async () => {
    expect((await dueEnrollments(h.ctx)).map((e) => e.id)).toEqual(["e-tags"]);
    const kept = (await q(`SELECT status, step_position FROM ${NAMESPACE}.campaign_enrollments WHERE id = 'e-list-active'`)).rows[0];
    expect(kept).toEqual({ status: "running", step_position: 2 });
  });

  it("older code can neither resume, launch, approve nor enroll into them", async () => {
    for (const id of ["list-active", "list-draft", "list-paused"]) {
      const campaign = (await getCampaign(h.ctx, id))!;
      expect(campaign.status).toBe("completed");
      // Resume needs paused (worker setStatus: "Only a paused campaign can be resumed").
      expect(campaign.status === "paused").toBe(false);
      expect(() => assertCanLaunch(campaign.status)).toThrow(CampaignError);
      expect(() => assertCanRequestApproval(campaign.status)).toThrow(CampaignError);
      expect(() => assertCanEnroll(campaign.status)).toThrow(CampaignError);
    }
    // A launch approval marked done after the rollback finds no campaign to launch.
    expect(await campaignByApprovalIssue(h.ctx, "issue-active")).toBeNull();
    expect(await campaignByApprovalIssue(h.ctx, "issue-draft")).toBeNull();
  });

  it("running it twice changes nothing", async () => {
    const before = (await q(`SELECT id, status, approval_issue_id, updated_at FROM ${NAMESPACE}.campaigns ORDER BY id`)).rows;
    await runPatch();
    expect((await q(`SELECT id, status, approval_issue_id, updated_at FROM ${NAMESPACE}.campaigns ORDER BY id`)).rows).toEqual(before);
  });
});

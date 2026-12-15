/**
 * 027: `campaign_steps.live_from` and `retired_at` (Stage 5b, PAR-9253). The 0.33.0 step statements (copied here as they
 * shipped) must still run against the new schema, so a rollback to 0.33.0 keeps working (rule PAR-4100). The new
 * insert, read and undo run against real Postgres.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closedStepIssues, enrollmentById, enrollmentsWithFailedSend, insertCampaign, insertEnrollment, insertStep, listSteps, retireRunningBVersion } from "../src/db.js";
import { createCampaign, stepFor, type CampaignStepDraft } from "../src/domain.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";
import { splitSqlStatements, validateMigrationStatement } from "./helpers/sql-guard.js";

const available = await embeddedAvailable();
const FILE = readFileSync(join(import.meta.dirname, "../migrations/027_campaigns.sql"), "utf8");
const S = `${NAMESPACE}.campaign_steps`;

/** plugin-campaigns 0.33.0 `insertStep`, `setStepHtml` and `editStep` (one field), as they shipped. */
const OLD = {
  insert: `INSERT INTO ${S}
      (id, company_id, campaign_id, position, delay_days, subject, body, html_body, variant, channel, template_ref, template_vars)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
  html: `UPDATE ${S}
        SET html_body = $5
      WHERE company_id = $1 AND campaign_id = $2 AND position = $3 AND variant = $4`,
  edit: `UPDATE ${S}
        SET subject = $5
      WHERE company_id = $1 AND campaign_id = $2 AND position = $3 AND variant = $4`,
  list: `SELECT id, company_id, campaign_id, position, delay_days, subject, body, html_body, variant, channel, template_ref, template_vars
       FROM ${S} WHERE campaign_id = $1 ORDER BY position, variant`,
};

describe("027_campaigns.sql", () => {
  it("passes the host migration guard, only adds two columns, and has no quotes in comments", () => {
    for (const statement of splitSqlStatements(FILE)) {
      expect(() => validateMigrationStatement(statement, NAMESPACE), statement.slice(0, 80)).not.toThrow();
    }
    for (const line of FILE.split("\n").filter((l) => l.trim().startsWith("--"))) expect(line).not.toMatch(/['"]/);
    const sql = FILE.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(sql).not.toMatch(/\b(delete|drop|update|not null|default)\b/i);
    expect(splitSqlStatements(sql).map((s) => s.trim().replace(/\s+/g, " "))).toEqual([
      `ALTER TABLE ${S} ADD COLUMN live_from timestamptz`,
      `ALTER TABLE ${S} ADD COLUMN retired_at timestamptz`,
    ]);
  });
});

describe.skipIf(!available)("live B versions (postgres)", () => {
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
  const A: CampaignStepDraft = { position: 1, delayDays: 0, subject: "One A", body: "Hi", htmlBody: null, variant: "a" };

  async function running() {
    const draft = createCampaign({ companyId: "c", name: "Spring", audienceTags: ["vip"] });
    draft.status = "active";
    await insertCampaign(h.ctx, draft);
    await insertStep(h.ctx, { companyId: "c", campaignId: draft.id, step: A });
    return draft.id;
  }

  it("runs the 0.33.0 insert, HTML, edit and list against the new schema; an old row reads as a draft step", async () => {
    const id = await running();
    const run = (sql: string, params: unknown[]) => h.ctx.db.execute(sql, params);
    await run(OLD.insert, ["old-b", "c", id, 1, 0, "One B", "Hey", null, "b", "email", null, "[]"]);
    await run(OLD.html, ["c", id, 1, "b", "<p>Hey</p>"]);
    await run(OLD.edit, ["c", id, 1, "b", "One B2"]);
    expect((await h.ctx.db.query<{ variant: string; subject: string; html_body: string | null }>(OLD.list, [id])).map((r) => [r.variant, r.subject, r.html_body])).toEqual([["a", "One A", null], ["b", "One B2", "<p>Hey</p>"]]);
    expect((await listSteps(h.ctx, id)).find((s) => s.variant === "b")).toMatchObject({ liveFrom: null, retiredAt: null });
  });

  it("the catch-up and failed-send reads carry the enrollment's start, so a live B version still reaches it there", async () => {
    const id = await running();
    const issueId = "00000000-0000-4000-8000-000000000001";
    await insertEnrollment(h.ctx, { id: "e-closed", companyId: "c", campaignId: id, contactId: "ada", status: "running", stepPosition: 1, variant: "b", nextDueAt: null, openIssueId: issueId });
    await insertEnrollment(h.ctx, { id: "e-failed", companyId: "c", campaignId: id, contactId: "bob", status: "running", stepPosition: 1, variant: "b", nextDueAt: null, openIssueId: null });
    await q(`UPDATE ${NAMESPACE}.campaign_enrollments SET sending_key = 'k-1' WHERE id = 'e-failed'`);
    await q(`INSERT INTO public.issues (id, company_id, status) VALUES ($1, $2, 'done')`, [issueId, "00000000-0000-4000-8000-0000000000c0"]);
    await q(`INSERT INTO ${NAMESPACE}.outbox (key, company_id, event, payload, status, last_error) VALUES ('k-1', 'c', 'mail.send.requested', '{}'::jsonb, 'failed', 'Gmail not connected')`);
    const starts = new Map(((await q(`SELECT id, created_at FROM ${NAMESPACE}.campaign_enrollments`)).rows as Array<{ id: string; created_at: Date }>).map((r) => [r.id, r.created_at.toISOString()]));
    expect((await closedStepIssues(h.ctx)).map((e) => [e.id, e.enrolledAt, e.issueStatus])).toEqual([["e-closed", starts.get("e-closed"), "done"]]);
    expect((await enrollmentsWithFailedSend(h.ctx)).map((e) => [e.id, e.enrolledAt, e.lastError])).toEqual([["e-failed", starts.get("e-failed"), "Gmail not connected"]]);
  });

  it("a live B version reaches only enrollments that start after it; the undo keeps it for them", async () => {
    const id = await running();
    await insertEnrollment(h.ctx, { id: "e-old", companyId: "c", campaignId: id, contactId: "ada", status: "running", stepPosition: 1, variant: "b", nextDueAt: null, openIssueId: null });
    await q(`UPDATE ${NAMESPACE}.campaign_enrollments SET created_at = now() - interval '1 day' WHERE id = 'e-old'`);
    await insertStep(h.ctx, { companyId: "c", campaignId: id, step: { ...A, subject: "One B", variant: "b" }, live: true });
    await insertEnrollment(h.ctx, { id: "e-new", companyId: "c", campaignId: id, contactId: "bob", status: "running", stepPosition: 1, variant: "b", nextDueAt: null, openIssueId: null });
    const [old, fresh] = [(await enrollmentById(h.ctx, "e-old"))!, (await enrollmentById(h.ctx, "e-new"))!];
    expect(fresh.enrolledAt).toBeTruthy();
    let steps = await listSteps(h.ctx, id);
    expect(steps.find((s) => s.variant === "b")?.liveFrom).toBeTruthy();
    expect(stepFor(steps, 1, "b", old.enrolledAt)?.subject).toBe("One A");
    expect(stepFor(steps, 1, "b", fresh.enrolledAt)?.subject).toBe("One B");

    expect(await retireRunningBVersion(h.ctx, "c", id, 1)).toBe(true);
    expect(await retireRunningBVersion(h.ctx, "c", id, 1)).toBe(false);
    // Another company cannot undo it.
    expect(await retireRunningBVersion(h.ctx, "other", id, 1)).toBe(false);
    steps = await listSteps(h.ctx, id);
    expect(stepFor(steps, 1, "b", fresh.enrolledAt)?.subject).toBe("One B");
    await insertEnrollment(h.ctx, { id: "e-late", companyId: "c", campaignId: id, contactId: "uma", status: "running", stepPosition: 1, variant: "b", nextDueAt: null, openIssueId: null });
    expect(stepFor(steps, 1, "b", (await enrollmentById(h.ctx, "e-late"))!.enrolledAt)?.subject).toBe("One A");
  });
});

describe("every read that maps an enrollment selects its start", () => {
  it("db.ts: each SELECT feeding mapEnrollment uses ENROLLMENT_COLUMNS or names created_at", () => {
    const src = readFileSync(join(import.meta.dirname, "../src/db.ts"), "utf8");
    // Each function body that calls mapEnrollment.
    const bodies = src.split(/\nexport async function |\nasync function /).filter((body) => body.includes("mapEnrollment") && !body.startsWith("mapEnrollment") && /SELECT/.test(body));
    expect(bodies.length).toBeGreaterThan(5);
    for (const body of bodies) {
      const name = body.slice(0, body.indexOf("("));
      expect(/\$\{ENROLLMENT_COLUMNS\}|\bcreated_at\b/.test(body), name).toBe(true);
    }
  });
});

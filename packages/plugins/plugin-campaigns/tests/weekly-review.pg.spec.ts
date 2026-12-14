/**
 * Stage 5a, PR 3 (PAR-9250; plan PAR-9192 rev. 2, 5.3 and 7): the weekly Campaign review issue. One issue per scope and
 * ISO week (UTC), only for a scope with a running campaign (active, Safe or Auto), listing the campaigns with numbers.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { isoWeek } from "@partnersinbiz/pib-plugin-kit";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { insertCampaign } from "../src/db.js";
import { createCampaign } from "../src/domain.js";
import { NAMESPACE } from "../src/namespace.js";
import { reviewDescription, reviewOrigin, weeklyReviewJob } from "../src/weekly-review.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const opened: Array<{ originId: string; title: string; description: string }> = [];
vi.mock("../src/mail.js", async (original) => {
  const real = await original<typeof import("../src/mail.js")>();
  return {
    ...real,
    campaignAssignee: vi.fn(async () => ({ assigneeAgentId: "agent-camp" })),
    openIssueOnce: vi.fn(async (_ctx: unknown, input: { originId: string; title: string; description: string }) => {
      if (opened.some((o) => o.originId === input.originId)) return "existing";
      opened.push(input);
      return "issue";
    }),
  };
});
vi.mock("../src/projects.js", async (original) => ({ ...(await original<typeof import("../src/projects.js")>()), projectForCampaign: vi.fn(async () => undefined) }));

const available = await embeddedAvailable();
const CO = "co-1";
const NOW = new Date("2026-12-14T05:07:00Z");
const WEEK = isoWeek(NOW, "UTC");

describe("reviewDescription and origin (pure)", () => {
  it("names the scope and week in the origin id", () => {
    expect(reviewOrigin(null, "2026-W50")).toBe("campaign-review:own:2026-W50");
    expect(reviewOrigin({ kind: "company", id: "acme" }, "2026-W50")).toBe("campaign-review:company:acme:2026-W50");
  });
  it("says it decides nothing and lists none when no proposal is open", () => {
    const text = reviewDescription("Acme", "2026-W50", [], [], []);
    expect(text).toMatch(/nothing is decided here/);
    expect(text).toMatch(/## Open proposals\nNone\./);
  });
});

describe.skipIf(!available)("weekly campaign review (postgres)", () => {
  let h: PgHarness;
  let ctx: PluginContext;
  beforeAll(async () => {
    h = await startPg();
    ctx = { ...h.ctx, state: { get: async () => null, set: async () => {} }, issues: { ...h.ctx.issues, list: async () => [] }, logger: { info: () => {}, warn: () => {} } } as unknown as PluginContext;
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  beforeEach(async () => {
    await h.reset();
    opened.length = 0;
  });
  const q = (sql: string, params: unknown[] = []) => h.client.query(sql, params);
  async function campaign(id: string, opts: { clientRef?: string; status?: string; mode?: string } = {}) {
    await insertCampaign(h.ctx, createCampaign({ id, companyId: CO, name: id, ...(opts.clientRef ? { client: { kind: "company", id: opts.clientRef, name: "Acme" } } : {}) }));
    await q(`UPDATE ${NAMESPACE}.campaigns SET status = $2, autopilot_mode = $3 WHERE id = $1`, [id, opts.status ?? "active", opts.mode ?? "safe"]);
  }

  it("opens one issue per scope with a running campaign, listing its numbers, and none for a scope with nothing running", async () => {
    await campaign("own-1");
    await campaign("own-2", { mode: "full" });
    await campaign("acme-1", { clientRef: "acme" });
    await campaign("beta-1", { clientRef: "beta", status: "paused" });
    await campaign("beta-2", { clientRef: "beta", mode: "off" });
    await campaign("beta-3", { clientRef: "beta", status: "draft" });
    await q(`INSERT INTO ${NAMESPACE}.campaign_enrollments (id, company_id, campaign_id, contact_id, status, step_position) VALUES ('x', $1, 'own-1', 'p1', 'done', 1)`, [CO]);
    await q(`INSERT INTO ${NAMESPACE}.campaign_step_events (id, company_id, campaign_id, enrollment_id, step_position, event_type, occurred_at) VALUES ('e1', $1, 'own-1', 'x', 1, 'sent', now()), ('e2', $1, 'own-1', 'x', 1, 'reply', now())`, [CO]);

    expect(await weeklyReviewJob(ctx, NOW)).toEqual({ scopes: 2, opened: 2, existing: 0, errors: 0 });
    expect(opened.map((o) => o.originId).sort()).toEqual([`campaign-review:company:acme:${WEEK}`, `campaign-review:own:${WEEK}`]);
    const own = opened.find((o) => o.originId.includes(":own:"))!;
    expect(own.description).toMatch(/own-1.*1 sent · 1 replies \(100%\)/);
    expect(own.description).toMatch(/own-2/);
    expect(own.description).not.toMatch(/acme-1|beta/);
  });

  it("a second run in the same week opens nothing; the next week opens again", async () => {
    await campaign("own-1");
    await weeklyReviewJob(ctx, NOW);
    expect(opened).toHaveLength(1);
    await weeklyReviewJob(ctx, new Date("2026-12-15T05:07:00Z"));
    expect(opened).toHaveLength(1);
    await weeklyReviewJob(ctx, new Date("2026-12-21T05:07:00Z"));
    expect(opened).toHaveLength(2);
  });

  it("opens nothing when no campaign is running", async () => {
    await campaign("own-1", { status: "paused" });
    expect(await weeklyReviewJob(ctx, NOW)).toEqual({ scopes: 0, opened: 0, existing: 0, errors: 0 });
  });
});

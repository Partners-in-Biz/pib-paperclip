import { describe, expect, it, vi } from "vitest";
import { runDetectors, unmatchedQuery, type DetectorInput } from "../src/loop/detectors.js";
import { proposeHypotheses } from "../src/loop/hypotheses.js";
import { findLiveLinkInHtml, addOutreachTargetTool, updateOutreachTargetTool, verifyOutreachLiveTool } from "../src/service/outreach.js";
import { recordScoutIdeasTool, setCompetitorsTool } from "../src/service/scout.js";
import { ensureWeeklyGeoTask, isoWeekOf } from "../src/service/geo.js";
import { weeklyGeoKey, isWeeklyGeoKey, isGeoTemplateKey } from "../src/templates/geo.js";
import { seoHost, SPRINT, type Row } from "./helpers/seo-host.js";
import type { Actor } from "../src/service/common.js";

const agent: Actor = { kind: "agent", agentId: "ag-1", runId: null, responsibleUserId: null };

function baseDetectorInput(extra: Partial<DetectorInput> = {}): DetectorInput {
  return {
    today: "2026-12-04",
    day: 35,
    week: 5,
    phase: 2,
    gscConnected: true,
    keywords: [{ id: "k1", phrase: "tracked term", targetUrl: "https://acme.co.za/tracked", currentPosition: 4, impressions: 300, clicks: 40, ctr: 0.13 }],
    history: {},
    content: [],
    backlinks: [],
    pageHealth: [],
    snapshots: [],
    ...extra,
  };
}

describe("AI-traffic growth engine (0.56.0)", () => {
  it("detects high-impression unmatched GSC queries and proposes dedicated page tasks", () => {
    const input = baseDetectorInput({
      unmatchedQueries: [
        { query: "tracked term", impressions: 400, clicks: 20, position: 8, topPage: "https://acme.co.za/tracked" },
        { query: "low impressions", impressions: 30, clicks: 1, position: 12, topPage: "https://acme.co.za/" },
        { query: "already top", impressions: 500, clicks: 100, position: 3, topPage: "https://acme.co.za/" },
        { query: "acme vs rival", impressions: 260, clicks: 2, position: 14.2, topPage: "https://acme.co.za/" },
      ],
    });
    const signals = unmatchedQuery(input);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ type: "unmatched_query", severity: "high", subject: "query:acme vs rival" });

    const all = runDetectors(input);
    expect(all.some((s) => s.type === "unmatched_query")).toBe(true);

    const proposals = proposeHypotheses(signals);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      hypothesisType: "unmatched_query:new-page",
      tasks: [expect.objectContaining({ taskType: "content-brief", playbook: "opt:unmatched-query-page" })],
    });
  });

  it("supports weekly GEO re-check keys and opens one task per ISO week when geoWeekly is on", async () => {
    const wk = isoWeekOf("2026-12-04");
    expect(wk).toBe("2026-W49");
    const key = weeklyGeoKey(wk);
    expect(isWeeklyGeoKey(key)).toBe(true);
    expect(isGeoTemplateKey(key)).toBe(true);

    const h = seoHost();
    const sprintBase = {
      id: "sp-1",
      companyId: "co-1",
      startDate: "2026-11-01",
      status: "active" as const,
      seededAt: "2026-11-01T00:00:00Z",
      geoEnabled: true,
      geoWeeklyEnabled: false,
    };
    const info = { today: "2026-12-04" } as never;
    expect(await ensureWeeklyGeoTask(h.env, info, sprintBase as never)).toBeNull();
    expect(await ensureWeeklyGeoTask(h.env, info, { ...sprintBase, geoWeeklyEnabled: true } as never)).toBeTruthy();
    const inserts = h.executes.filter((e) => /INSERT INTO plugin_seo_8099f8879a\.sprint_tasks/.test(e.sql));
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.params).toContain("geo-recheck:2026-W49");
  });

  it("verifies live links in HTML and refuses paying an outreach placement before live verification", async () => {
    const html = `<html><body><h1>Best Tools</h1><p>1. <a href="https://acme.co.za/features">Acme</a></p></body></html>`;
    expect(findLiveLinkInHtml(html, "acme.co.za")).toEqual({ found: true, matchedHref: "https://acme.co.za/features", inTopHalf: true });
    expect(findLiveLinkInHtml(`<a href="https://other.example">Other</a>`, "acme.co.za").found).toBe(false);

    const targets: Row[] = [];
    const h = seoHost({
      routes: [
        [/FROM plugin_seo_8099f8879a\.sprints WHERE id = \$1/, () => [SPRINT]],
        [/FROM plugin_seo_8099f8879a\.outreach_targets WHERE id = \$1/, (p) => targets.filter((t) => t.id === p[0])],
      ],
      site: vi.fn(async () => ({ status: 200, url: "https://blog.example/best", text: html, headers: {} })) as never,
    });
    const origExecute = h.ctx.db.execute.bind(h.ctx.db);
    h.ctx.db.execute = async (sql: string, params: unknown[] = []) => {
      const res = await origExecute(sql, params);
      if (/INSERT INTO plugin_seo_8099f8879a\.outreach_targets/.test(sql)) {
        targets.push({
          id: params[0], company_id: params[1], sprint_id: params[2], client_kind: params[3], client_ref: params[4],
          target_url: params[5], host_domain: params[6], query_source: params[7], current_position: params[8],
          target_position: params[9], domain_rating: params[10], contact_email: params[11], contact_name: params[12],
          offer_type: params[13], status: "found", quoted_amount_minor: null, quoted_currency: null,
          campaign_id: null, mailbox_thread_id: null, decide_ask_id: null, verified_live_at: null,
          verified_anchor_url: null, notes: params[14],
        });
      } else if (/UPDATE plugin_seo_8099f8879a\.outreach_targets SET/.test(sql)) {
        const row = targets[0]!;
        if (sql.includes("verified_live_at")) {
          row.verified_live_at = params[0];
          row.verified_anchor_url = params[1];
          if (sql.includes("status =")) row.status = params[2];
        } else if (sql.includes("status =")) {
          row.status = params[0];
        }
      }
      return res;
    };

    // Refuses own domain
    await expect(addOutreachTargetTool(h.env, "co-1", agent, { sprintId: "sp-1", targetUrl: "https://acme.co.za/best" })).rejects.toThrow(/third-party/i);

    const added = await addOutreachTargetTool(h.env, "co-1", agent, { sprintId: "sp-1", targetUrl: "https://blog.example/best", offerType: "sponsored" });
    const targetId = added.target!.targetId;

    // Refuses marking a paid placement as paid before verify-outreach-live
    await expect(
      updateOutreachTargetTool(h.env, "co-1", agent, { sprintId: "sp-1", targetId, status: "paid", quotedAmountMinor: 25000, quotedCurrency: "USD" }),
    ).rejects.toThrow(/verify-outreach-live/i);

    // Live check verifies and unlocks paid transition
    const check = await verifyOutreachLiveTool(h.env, "co-1", agent, { sprintId: "sp-1", targetId });
    expect(check.live).toBe(true);
    expect(check.matchedHref).toBe("https://acme.co.za/features");
    expect(targets[0]!.verified_live_at).toBeTruthy();

    const paid = await updateOutreachTargetTool(h.env, "co-1", agent, { sprintId: "sp-1", targetId, status: "paid", quotedAmountMinor: 25000, quotedCurrency: "USD" });
    expect(paid.target?.status).toBe("paid");
  });

  it("gates Growth Scout ideas behind the growthScout switch and returns Cockpit Decide options", async () => {
    const sprintOff = { ...SPRINT, growth_scout_enabled: false };
    const sprintOn = { ...SPRINT, growth_scout_enabled: true };
    let current = sprintOff;
    const ideas: Row[] = [];
    const h = seoHost({
      routes: [
        [/FROM plugin_seo_8099f8879a\.sprints WHERE id = \$1/, () => [current]],
        [/FROM plugin_seo_8099f8879a\.scout_ideas WHERE id = \$1/, (p) => ideas.filter((i) => i.id === p[0])],
      ],
    });
    const origExecute = h.ctx.db.execute.bind(h.ctx.db);
    h.ctx.db.execute = async (sql: string, params: unknown[] = []) => {
      const res = await origExecute(sql, params);
      if (/INSERT INTO plugin_seo_8099f8879a\.scout_ideas/.test(sql)) {
        ideas.push({
          id: params[0], company_id: params[1], sprint_id: params[2], client_kind: params[3], client_ref: params[4],
          batch_date: params[5], kind: params[6], title: params[7], target_keyword: params[8], rationale: params[9],
          source_urls: params[10], status: "proposed", decide_ask_id: params[11], build_issue_id: null, live_url: null,
        });
      }
      return res;
    };

    await expect(
      recordScoutIdeasTool(h.env, "co-1", agent, { sprintId: "sp-1", ideas: [{ kind: "free_tool", title: "ROI Calculator", rationale: "Rising searches" }] }),
    ).rejects.toThrow(/Competitor & trend scout is off/i);

    current = sprintOn;
    const res = await recordScoutIdeasTool(h.env, "co-1", agent, {
      sprintId: "sp-1",
      ideas: [
        { kind: "trend_page", title: "2026 Compliance Guide", rationale: "Google Trends +240%" },
        { kind: "free_tool", title: "Free Cost Calculator", rationale: "High buyer intent" },
      ],
    });
    expect(res.recorded).toBe(2);
    expect(res.decideOptions).toEqual(["Build #1: 2026 Compliance Guide", "Build #2: Free Cost Calculator", "Skip today"]);

    const comp = await setCompetitorsTool(h.env, "co-1", agent, {
      sprintId: "sp-1",
      competitors: [{ name: "RivalCo", url: "https://rival.example", blogUrl: "https://rival.example/blog" }],
    });
    expect(comp.competitors).toHaveLength(1);
  });
});

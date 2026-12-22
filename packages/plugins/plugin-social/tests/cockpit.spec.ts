import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { accountChecks, cockpitSnapshot, formatLift, publishCockpitSnapshots, rateTone, SOCIAL_JOBS } from "../src/cockpit.js";
import manifest from "../src/manifest.js";
import { NAMESPACE } from "../src/namespace.js";
import plugin from "../src/worker.js";
import { approvePostByDelegate, delegateApprovalRefusal } from "../src/approval-flow.js";
import { delegateWorld, RHEA } from "./delegate-world.js";
import { fakeCtx } from "./helpers.js";
import { postRow } from "./world.js";

const T = (name: string) => `${NAMESPACE}.${name}`;
const HOUR = 3600_000;

type State = Record<string, unknown>;

function ctxWith(rows: (sql: string, params: unknown[]) => unknown[], state: State = {}, extra: Record<string, unknown> = {}) {
  return fakeCtx(
    {
      state: {
        get: vi.fn(async (key: { namespace?: string; stateKey: string }) => state[`${key.namespace}:${key.stateKey}`] ?? null),
        set: vi.fn(async () => undefined),
        delete: vi.fn(async () => undefined),
      },
      agents: { get: vi.fn(async () => null), managed: { get: vi.fn(async () => ({ agentId: null })) } },
      events: { emit: vi.fn(async () => undefined), on: vi.fn() },
      ...extra,
    },
    { queryResult: rows },
  );
}

describe("cockpit snapshot (unconfigured)", () => {
  it("returns zeros, jobs that have not run and nothing waiting", async () => {
    const ctx = ctxWith(() => []);
    const snap = await cockpitSnapshot(ctx, "co");
    expect(snap).toMatchObject({ plugin: "partnersinbiz.social", title: "Social", waiting: [], activity: [] });
    expect(snap.kpis.map((k) => k.key)).toEqual(["posts_published_7d", "posts_scheduled_7d", "engagement_lift_7d", "inbox_needs_reply", "experiments_running"]);
    expect(snap.kpis.find((k) => k.key === "engagement_lift_7d")).toMatchObject({ value: "—", raw: null, tone: "neutral", group: "marketing" });
    expect(snap.kpis.every((k) => k.href?.startsWith("/social"))).toBe(true);
    const jobs = snap.health.filter((h) => h.key.startsWith("job:"));
    expect(jobs.map((j) => j.key)).toEqual(SOCIAL_JOBS.map((j) => `job:${j.key}`));
    expect(jobs.every((j) => j.status === "ok" && j.detail === "Has not run yet.")).toBe(true);
    expect(snap.health.find((h) => h.key === "accounts")).toMatchObject({ status: "ok" });
    expect(snap.health.find((h) => h.key === "publish-failures")).toMatchObject({ status: "ok" });
    // Every statement passed the host SQL guard copy (fakeCtx validates each one) and nothing was written.
    expect(ctx.fakeDb.executes).toEqual([]);
  });

  it("one failing query never breaks the snapshot", async () => {
    const ctx = ctxWith((sql) => {
      if (sql.includes("percentile_cont")) throw new Error("boom");
      return [];
    });
    const snap = await cockpitSnapshot(ctx, "co");
    expect(snap.kpis).toEqual([]);
    expect(snap.health.length).toBeGreaterThan(SOCIAL_JOBS.length);
    expect(snap.quality.length).toBe(4);
  });
});

describe("cockpit snapshot (configured)", () => {
  const now = Date.now();
  const state: State = {
    "pib-cockpit-jobs:job:publish-due": { lastStartedAt: null, lastOkAt: new Date(now - 60_000).toISOString(), lastErrorAt: null, lastError: null, consecutiveFailures: 0 },
    "pib-cockpit-jobs:job:poll-inbox": { lastStartedAt: null, lastOkAt: new Date(now - 60 * 60_000).toISOString(), lastErrorAt: new Date(now).toISOString(), lastError: "429 rate limited", consecutiveFailures: 2 },
    "pib-cockpit-jobs:job:refresh-tokens": { lastStartedAt: null, lastOkAt: new Date(now - 10 * HOUR).toISOString(), lastErrorAt: null, lastError: null, consecutiveFailures: 0 },
  };
  const rows = (sql: string) => {
    if (sql.includes("percentile_cont")) return [{ published: "4", scheduled: "3", inbox: "7", experiments: "1", lift: "0.18", scored: "9" }];
    if (sql.includes("reconnect_issue_id")) return [{ id: "a1", platform: "linkedin", display_name: "PiB", reconnect_issue_id: "iss-c1", client_kind: null, client_ref: null, client_name: null, updated_at: "2026-09-25T10:00:00Z" }];
    if (sql.includes(`FROM ${T("posts")} WHERE company_id = $1 AND status = 'approved'`)) {
      return [{ id: "p3", body: "Approved without a time", client_kind: null, client_ref: null, client_name: null, schedule_issue_id: "iss-s1", updated_at: "2026-09-26T10:00:00Z" }];
    }
    if (sql.includes(`FROM ${T("accounts")}`)) {
      return [
        { id: "a1", platform: "linkedin", display_name: "PiB", status: "needs_reconnect", client_kind: null, client_ref: null, client_name: null, token_expires_at: null, last_error: "invalid_grant", updated_at: "2026-09-25T10:00:00Z" },
        { id: "a2", platform: "facebook", display_name: "Acme page", status: "expiring", client_kind: "company", client_ref: "c1", client_name: "Acme", token_expires_at: "2026-09-30T00:00:00Z", last_error: null, updated_at: null },
      ];
    }
    if (sql.includes("min(updated_at)")) return [{ failed: "2", since: "2026-09-26T01:00:00Z" }];
    if (sql.includes(`FROM ${T("posts")} WHERE company_id = $1 AND status = 'review'`)) {
      return [
        { id: "p1", body: "Launch day for the new site", client_kind: null, client_ref: null, client_name: null, review_issue_id: "iss-r1", updated_at: "2026-09-26T08:00:00Z" },
        { id: "p2", body: "Acme spring sale", client_kind: "company", client_ref: "c1", client_name: "Acme", review_issue_id: null, updated_at: "2026-09-26T09:00:00Z" },
      ];
    }
    if (sql.includes("triage->>'action' = 'escalated'")) return [{ id: "i1", platform: "x", kind: "comment", body: "I will sue you", client_kind: null, client_ref: null, client_name: null, triage_issue_id: "iss-e1", created_at: "2026-09-26T07:00:00Z" }];
    if (sql.includes(`FROM ${T("growth_playbook_changes")} c`)) return [{ id: "ch1", reason: "Carousels beat single images", approval_issue_id: "iss-g1", created_at: "2026-09-25T00:00:00Z", client_kind: null, client_ref: null, client_name: null }];
    if (sql.includes(`FROM ${T("growth_experiments")} e`)) return [{ id: "e1", hypothesis: "Questions in the hook lift comments", approval_issue_id: "iss-g1", created_at: "2026-09-24T00:00:00Z", client_kind: null, client_ref: null, client_name: null }];
    if (sql.includes("p.published_at IS NOT NULL")) return [{ id: "p9", body: "Case study: Acme", client_kind: null, client_ref: null, client_name: null, published_at: "2026-09-26T06:00:00Z", status: "published", created_by_agent_id: "ag-1", n: "3" }];
    if (sql.includes("measured_at IS NOT NULL")) return [{ hypothesis: "Morning posts", verdict: "no_change", measured_at: "2026-09-25T03:50:00Z" }];
    if (sql.includes("review_returns > 0)::text AS returned")) return [{ returned: "3", reviewed: "10", exp_rejected: "1", exp_approved: "1", ch_discarded: "0", ch_kept: "2", dest_failed: "2", dest_total: "8" }];
    if (sql.includes(`FROM ${T("decisions")}`)) return [{ purpose: "social-inbox-triage", question_key: "intent", total: "20", corrected: "6", avg_confidence: "0.8" }];
    return [];
  };

  it("fills KPIs, health, waiting, activity and quality", async () => {
    const snap = await cockpitSnapshot(ctxWith(rows, state), "co");
    const kpi = Object.fromEntries(snap.kpis.map((k) => [k.key, k]));
    expect(kpi.posts_published_7d).toMatchObject({ value: "4", raw: 4 });
    expect(kpi.posts_scheduled_7d).toMatchObject({ value: "3", tone: "ok" });
    expect(kpi.engagement_lift_7d).toMatchObject({ value: "+18%", raw: 0.18, tone: "ok", delta: "9 scored posts in 30 days" });
    expect(kpi.inbox_needs_reply).toMatchObject({ value: "7", href: "/social?tab=inbox" });

    const health = Object.fromEntries(snap.health.map((h) => [h.key, h]));
    expect(health["job:publish-due"]!.status).toBe("ok");
    expect(health["job:poll-inbox"]).toMatchObject({ status: "warn", detail: "Last error: 429 rate limited" });
    expect(health["job:refresh-tokens"]!.status).toBe("bad");
    expect(health["token:linkedin:a1"]).toMatchObject({ status: "bad", href: "/social?tab=accounts" });
    expect(health["token:facebook:a2"]).toMatchObject({ status: "warn", title: "[Acme] Facebook · Acme page token expires soon", href: "/social?tab=accounts&client=company%3Ac1" });
    expect(health.accounts).toBeUndefined();
    expect(health["publish-failures"]).toMatchObject({ status: "bad", detail: "2 destinations failed after every retry." });

    expect(snap.waiting.map((w) => [w.key, w.kind, w.issueId])).toEqual([
      ["social:review:p1", "review", "iss-r1"],
      ["social:review:p2", "review", null],
      ["social:schedule:p3", "other", "iss-s1"],
      ["social:reconnect:a1", "grant", "iss-c1"],
      ["social:escalated:i1", "judgement", "iss-e1"],
      ["social:playbook-change:ch1", "judgement", "iss-g1"],
      ["social:experiment:e1", "judgement", "iss-g1"],
    ]);
    expect(snap.waiting[0]!.why).toContain("Reviewer");
    expect(snap.waiting[1]).toMatchObject({ title: "[Acme] Approve post: Acme spring sale", href: "/social?tab=posts&post=p2&client=company%3Ac1" });
    expect(snap.waiting[0]!.href).toBe("/social?tab=posts&post=p1");
    expect(snap.waiting[2]!.href).toBe("/social?tab=posts&post=p3");
    // Approved but not scheduled: visible, with the Social agent's task.
    expect(snap.waiting[2]).toMatchObject({ title: "Schedule approved post: Approved without a time", why: expect.stringContaining("The Social agent has a task") });
    expect(snap.waiting[3]).toMatchObject({ title: "Reconnect LinkedIn · PiB", href: "/social?tab=accounts" });
    // The Social agent's role for the Cockpit's team (none linked here).
    expect(snap.team).toEqual([{ role: "social", agentId: null, status: null }]);
    // Leads the CRM has not answered yet (kit outbox).
    expect(health.outbox).toMatchObject({ status: "ok" });

    expect(snap.activity.map((a) => a.text)).toEqual([
      'Published "Case study: Acme" to 3 accounts',
      'Measured experiment "Morning posts": no change',
    ]);
    expect(snap.activity[0]!.agentId).toBe("ag-1");

    const quality = Object.fromEntries(snap.quality.map((q) => [q.key, q]));
    expect(quality.posts_changes_requested_30d).toMatchObject({ value: "3 of 10", raw: 0.3, tone: "warn" });
    expect(quality.growth_rejected_30d).toMatchObject({ value: "1 of 4", tone: "ok" });
    expect(quality.publish_failure_rate_7d).toMatchObject({ value: "25% (2 of 8)", tone: "bad" });
    expect(quality.triage_corrected_30d).toMatchObject({ value: "6 of 20", raw: 0.3, tone: "bad" });
  });

  it("formats and grades", () => {
    expect(formatLift(0.123)).toBe("+12%");
    expect(formatLift(-0.05)).toBe("−5%");
    expect(formatLift(0)).toBe("0%");
    expect(rateTone(0.3, 0.1, 0.25)).toBe("bad");
    expect(rateTone(0.05, 0.1, 0.25)).toBe("ok");
    expect(accountChecks([])).toEqual([{ key: "accounts", title: "Connected accounts", status: "ok" }]);
  });
});

describe("hourly cockpit push", () => {
  it("skips companies with unsaved settings or the module off, publishes the rest and queues leads that missed the outbox", async () => {
    const emit = vi.fn(async (_name: string, _companyId: string, _payload: unknown) => undefined);
    const config = vi.fn(async (companyId: string) => (companyId === "co-new" ? {} : { publicBaseUrl: "https://paperclip.partnersinbiz.online" }));
    const state: State = { "social-setup:companies": ["co-1", "co-new", "co-off"], "pib-setup:modules:co-off": null };
    const ctx = ctxWith(
      (sql) => {
        if (sql.includes("triaged_at >= now() - interval '24 hours'")) {
          return [{ id: "i9", platform: "instagram", author: "sam", body: "How much for a logo?", permalink: "https://instagram.com/p/1", client_kind: null, client_ref: null, received_at: "2026-09-26T08:00:00Z", created_at: "2026-09-26T08:00:00Z", confidence: "0.91" }];
        }
        return [];
      },
      state,
      { config: { get: config }, events: { emit, on: vi.fn() } },
    );
    // co-off: the module switch lives in company-scoped state.
    (ctx.state.get as ReturnType<typeof vi.fn>).mockImplementation(async (key: { namespace?: string; stateKey: string; scopeId?: string }) => {
      if (key.stateKey === "companies") return state["social-setup:companies"];
      if (key.scopeId === "co-off" && key.stateKey === "modules") return { companyId: "co-off", modules: { social: false }, updatedAt: "2026-09-26T00:00:00Z" };
      return null;
    });
    const result = await publishCockpitSnapshots(ctx);
    expect(result).toEqual({ published: 1, skipped: 2, leads: 1 });
    const events = emit.mock.calls.map((c) => [c[0], c[1]]);
    expect(events).toEqual([["cockpit.snapshot", "co-1"], ["lead.captured", "co-1"]]);
    const lead = (emit.mock.calls[1] as unknown[])[2] as Record<string, unknown>;
    expect(lead).toMatchObject({ key: "social:inbox:i9", source: "social", handle: "sam", platform: "instagram", url: "https://instagram.com/p/1", confidence: 0.91 });
  });
});

describe("cockpit route and job tracking (SDK harness)", () => {
  it("serves GET /cockpit and records job runs", async () => {
    const harness = createTestHarness({ manifest, config: { publicBaseUrl: "https://paperclip.partnersinbiz.online" } });
    harness.seed({ companies: [{ id: "co-1", issuePrefix: "PIB", name: "PiB" } as never] });
    await plugin.definition.setup(harness.ctx);
    const res = await plugin.definition.onApiRequest!({
      routeKey: "cockpit", method: "GET", path: "/cockpit", params: {}, query: { companyId: "co-1" }, body: null, headers: {},
      companyId: "co-1", actor: { actorType: "user", actorId: "user-1", userId: "user-1", agentId: null, runId: null },
    } as never);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ plugin: "partnersinbiz.social", title: "Social" });
    const missing = await plugin.definition.onApiRequest!({ routeKey: "cockpit", query: {}, companyId: "", actor: { actorType: "user" } } as never);
    // Core answers 400 before such a call reaches the plugin; the access guard's backstop refuses it (PAR-12677).
    expect(missing.status).toBe(403);
    // The harness namespace is not a host namespace, so the job fails: the failure is recorded for jobHealth.
    await expect(harness.runJob("poll-rss")).rejects.toThrow("Unsafe identifier");
    const record = await harness.ctx.state.get({ scopeKind: "instance", namespace: "pib-cockpit-jobs", stateKey: "job:poll-rss" });
    expect(record).toMatchObject({ consecutiveFailures: 1, lastError: "Unsafe identifier", lastOkAt: null });
  });
});

describe("delegated approver in the cockpit (PAR-9687)", () => {
  const CO = "co";
  const SCOPE = "company:0b5c3a52-9a0f-4c8e-8a1e-1d2f3a4b5c6d";
  const REVIEW_POST = { id: "p1", body: "Rhea's post", client_kind: "company", client_ref: "0b5c3a52-9a0f-4c8e-8a1e-1d2f3a4b5c6d", client_name: "Brand", review_issue_id: "iss-r1", owner_user_id: null, updated_at: "2026-09-26T08:00:00Z" };

  function build(o: { status?: string; allow?: string[]; reviewer?: boolean; assignee?: string; noAgent?: boolean; delegateStored?: boolean } = {}) {
    const state: State = {
      "social-approval:delegates": o.delegateStored === false ? null : { [SCOPE]: { agentId: "ag-d", setBy: "u1", setAt: "2026-11-01T00:00:00Z" } },
      "pib-cockpit:roles": { companyId: CO, operatorAgentId: null, reviewerAgentId: "ag-v", reviewerStatus: o.reviewer === false ? "paused" : "active", ownerUserId: "u1", reviewOutward: true, updatedAt: "2026-11-01T00:00:00Z" },
    };
    const rows = (sql: string) => {
      if (sql.includes("status = 'review'")) return [REVIEW_POST];
      if (sql.includes("approval_policies")) return [];
      return [];
    };
    return ctxWith(rows, state, {
      config: { get: vi.fn(async () => ({ delegatableScopes: o.allow ?? [SCOPE] })) },
      agents: {
        get: vi.fn(async (id: string) => (o.noAgent && id === "ag-d" ? null : { id, companyId: CO, name: id === "ag-d" ? "Rhea" : "Vera", status: id === "ag-d" ? (o.status ?? "idle") : "active" })),
        managed: { get: vi.fn(async () => ({ agentId: null })) },
      },
      issues: { get: vi.fn(async () => ({ id: "iss-r1", status: "todo", assigneeAgentId: o.assignee ?? "ag-v" })), list: vi.fn(async () => []) },
    });
  }
  const check = (snap: Awaited<ReturnType<typeof cockpitSnapshot>>) => snap.health.find((h) => h.key === "approval-delegate");

  it("an active delegate alone is not enough: with no Reviewer pass the owner approves (PAR-10701)", async () => {
    const snap = await cockpitSnapshot(build(), CO);
    const item = snap.waiting.find((w) => w.key === "social:review:p1");
    expect(item?.title).toBe("[Brand] Approve post: Rhea's post");
    expect(item?.waitsOn).toBeUndefined();
    expect(check(snap)).toBeUndefined();
  });

  it("falls back to Approve post when the delegate is paused", async () => {
    const snap = await cockpitSnapshot(build({ status: "paused" }), CO);
    expect(snap.waiting.find((w) => w.key === "social:review:p1")?.title).toContain("Approve post");
  });

  it("health: delegate paused, and its review issue still assigned to it", async () => {
    const c = check(await cockpitSnapshot(build({ status: "paused", assignee: "ag-d" }), CO));
    expect(c?.detail).toContain("the delegate is paused");
    expect(c?.detail).toContain("1 review issue still assigned to an inactive delegate");
  });

  it("health: delegate terminated or archived", async () => {
    expect(check(await cockpitSnapshot(build({ status: "terminated" }), CO))?.detail).toContain("the delegate is terminated");
    expect(check(await cockpitSnapshot(build({ status: "archived" }), CO))?.detail).toContain("the delegate is archived");
  });

  it("health: scope removed from the allowlist", async () => {
    expect(check(await cockpitSnapshot(build({ allow: [] }), CO))?.detail).toContain("removed from the delegatable scopes list");
  });

  it("health: no running Reviewer, with the way out", async () => {
    const c = check(await cockpitSnapshot(build({ reviewer: false }), CO));
    expect(c?.detail).toContain("no Reviewer is running (clear the delegated approver, then turn the Reviewer's pass off)");
  });

  it("health: a delegate that cannot be read counts as not found", async () => {
    expect(check(await cockpitSnapshot(build({ noAgent: true }), CO))?.detail).toContain("the delegate was not found");
  });

  it("falls back to Approve post when the delegate state cannot be read", async () => {
    const ctx = build();
    (ctx.state.get as ReturnType<typeof vi.fn>).mockImplementation(async (k: { namespace?: string }) => {
      if (k.namespace === "social-approval") throw new Error("state down");
      return null;
    });
    const snap = await cockpitSnapshot(ctx, CO);
    expect(snap.waiting.find((w) => w.key === "social:review:p1")?.title).toContain("Approve post");
  });
});

describe("waitsOn only where the delegate's own gate says yes (PAR-10701)", () => {
  const SINCE = "2026-11-10T08:00:00.000Z";
  type World = ReturnType<typeof delegateWorld>;

  /** The delegate world, with the Cockpit's review and unscheduled queries answered from its post. */
  function world(opts: Parameters<typeof delegateWorld>[0] = {}, approved: Array<Record<string, unknown>> = []): World {
    const w = delegateWorld(opts);
    const db = w.ctx.db as unknown as { query: (sql: string, params: unknown[]) => Promise<unknown[]> };
    const base = db.query;
    db.query = async (sql, params) => {
      if (sql.includes(`FROM ${T("posts")} WHERE company_id = $1 AND status = 'review' AND scope = 'org' AND archived_at IS NULL ORDER BY updated_at`)) {
        return w.post.status === "review" ? [{ ...postRow(w), review_issue_id: "iss-9", review_since: SINCE }] : [];
      }
      if (sql.includes(`FROM ${T("posts")} WHERE company_id = $1 AND status = 'approved'`)) return approved;
      return base(sql, params);
    };
    return w;
  }
  const reviewItem = async (w: World) => (await cockpitSnapshot(w.ctx, "co")).waiting.find((i) => i.key === "social:review:p1");
  async function owner(w: World) {
    const item = await reviewItem(w);
    expect(item?.title).toBe("[PiB Brand] Approve post: Spring sale starts Friday. Come and see.");
    expect(item?.waitsOn).toBeUndefined();
  }

  it("1. the delegate's gate says yes: waits on the delegate, since the post entered review", async () => {
    const w = world();
    w.pass();
    const item = await reviewItem(w);
    expect(item).toMatchObject({ title: "[PiB Brand] Waiting for the delegated approver (ag-rhea): Spring sale starts Friday. Come and see.", waitsOn: { kind: "agent", agentId: "ag-rhea" }, since: SINCE });
    // Read-only: the check wrote nothing.
    expect(w.ownerRows()).toEqual([]);
    expect(w.ctx.fakeDb.executes).toEqual([]);
  });

  it("2. no Reviewer pass: the owner", async () => owner(world()));

  it("3. the Reviewer asked for changes: the owner", async () => {
    const w = world();
    w.pass();
    w.pass({ outcome: "changes" });
    await owner(w);
  });

  it("4. the pass is on an older version: the owner", async () => {
    const w = world();
    w.pass({ content_hash: "0".repeat(64) });
    await owner(w);
  });

  it("5. an unscored pass: the owner", async () => {
    const w = world();
    w.pass({ via: "unscored" });
    await owner(w);
  });

  it("6. a pass with no actor: the owner", async () => {
    const w = world();
    w.pass({ actor_agent_id: null });
    await owner(w);
  });

  it("7. the pass was recorded by the delegate: the owner", async () => {
    const w = world();
    w.pass({ actor_agent_id: "ag-rhea" });
    await owner(w);
  });

  it("8. the post was created before the delegate was named (D3): the owner", async () => {
    const w = world({ setAt: new Date(Date.now() + HOUR).toISOString() });
    w.pass();
    await owner(w);
  });

  it("9. the delegate's own post: the owner", async () => {
    const w = world();
    w.post.created_by_agent_id = "ag-rhea";
    w.pass();
    await owner(w);
  });

  it("10. the delegate cannot act (scope off the delegatable list): the owner", async () => {
    const w = world({ allowlist: [] });
    w.pass();
    await owner(w);
  });

  it("11. the client alone approves: waits on the client", async () => {
    const w = world({ policy: { require_owner: false, require_client: true } });
    expect(await reviewItem(w)).toMatchObject({ title: "[PiB Brand] Waiting for the client: Spring sale starts Friday. Come and see.", waitsOn: { kind: "client" } });
  });

  it("11b. the client alone approves, but the post goes to a connected TikTok account: a person's click is needed too", async () => {
    const w = world({ policy: { require_owner: false, require_client: true } });
    const db = w.ctx.db as unknown as { query: (sql: string, params: unknown[]) => Promise<unknown[]> };
    const base = db.query;
    db.query = async (sql, params) => {
      const rows = await base(sql, params);
      return /FROM \S+\.accounts WHERE/.test(sql) ? rows.map((r) => ({ ...(r as object), platform: "tiktok", manual: false })) : rows;
    };
    await owner(w);
  });

  it("12. approved with no time: waits on the agent of an open schedule issue, else (no task or a closed one, own brand) on the active Social agent (PAR-13579)", async () => {
    const row = (id: string, schedule: string | null) => ({ id, body: `Post ${id}`, client_kind: null, client_ref: null, client_name: null, schedule_issue_id: schedule, updated_at: "2026-11-11T00:00:00Z" });
    const w = world({}, [row("s1", "iss-open"), row("s2", null), row("s3", "iss-done"), row("s4", "iss-person"), row("s5", "iss-broken")]);
    const issues = { "iss-open": { status: "todo", assigneeAgentId: "ag-social" }, "iss-done": { status: "done", assigneeAgentId: "ag-social" }, "iss-person": { status: "todo", assigneeAgentId: null, assigneeUserId: "u1" } } as Record<string, unknown>;
    (w.ctx.issues as unknown as { get: unknown }).get = vi.fn(async (id: string) => {
      if (id === "iss-broken") throw new Error("host down");
      return issues[id] ? { id, ...(issues[id] as object) } : null;
    });
    const waiting = (await cockpitSnapshot(w.ctx, "co")).waiting;
    const waitsOn = (id: string) => waiting.find((i) => i.key === `social:schedule:${id}`)?.waitsOn;
    expect(waitsOn("s1")).toEqual({ kind: "agent", agentId: "ag-social" });
    expect(waitsOn("s2")).toEqual({ kind: "agent", agentId: "ag-social" });
    expect(waitsOn("s3")).toEqual({ kind: "agent", agentId: "ag-social" });
    // An open task held by a person, or a task that cannot be read, stays with the owner (PAR-10701).
    expect(waitsOn("s4")).toBeUndefined();
    expect(waitsOn("s5")).toBeUndefined();
  });

  it("12b. approved with no usable schedule task: an own-brand post waits on the active Social agent, a client's post does not (PAR-13579)", async () => {
    const row = (id: string, schedule: string | null, client: string | null) => ({ id, body: `Post ${id}`, client_kind: client ? "company" : null, client_ref: client, client_name: client ? "Acme" : null, schedule_issue_id: schedule, updated_at: "2026-11-11T00:00:00Z" });
    const w = world({}, [row("o1", null, null), row("o2", "iss-done", null), row("c1", null, "c-1")]);
    const agents = w.ctx.agents as unknown as { get: unknown; managed: { get: unknown } };
    agents.managed.get = vi.fn(async () => ({ agentId: "ag-social" }));
    const base = agents.get as (id: string, co: string) => Promise<unknown>;
    agents.get = vi.fn(async (id: string, co: string) => (id === "ag-social" ? { id, companyId: co, name: "Social", status: "idle" } : base(id, co)));
    (w.ctx.issues as unknown as { get: unknown }).get = vi.fn(async (id: string) => (id === "iss-done" ? { id, status: "done", assigneeAgentId: "ag-social" } : null));
    const waiting = (await cockpitSnapshot(w.ctx, "co")).waiting;
    const waitsOn = (id: string) => waiting.find((i) => i.key === `social:schedule:${id}`)?.waitsOn;
    expect(waitsOn("o1")).toEqual({ kind: "agent", agentId: "ag-social" });
    expect(waitsOn("o2")).toEqual({ kind: "agent", agentId: "ag-social" });
    expect(waitsOn("c1")).toBeUndefined();
  });

  it("13. delegateApprovalRefusal returns the sentence the approve tool throws, and null when it would approve", async () => {
    const refusing = world();
    const text = await delegateApprovalRefusal(refusing.ctx, RHEA, postRow(refusing));
    expect(text).toBe("The Reviewer has not passed this post yet. Its pass comes first.");
    await expect(approvePostByDelegate(refusing.ctx, RHEA, postRow(refusing))).rejects.toThrow(text!);
    const ok = world();
    ok.pass();
    expect(await delegateApprovalRefusal(ok.ctx, RHEA, postRow(ok))).toBeNull();
    expect(ok.post.status).toBe("review");
    expect(ok.ownerRows()).toEqual([]);
  });
});

describe("waiting rows and personal posts (PAR-9994)", () => {
  it("both post queries select only company posts, so a My Social post never gets a row", async () => {
    const seen: string[] = [];
    await cockpitSnapshot(ctxWith((sql) => (seen.push(sql), []), {}), "co");
    const queries = seen.filter((sql) => /review_since|schedule_issue_id, updated_at/.test(sql));
    expect(queries).toHaveLength(2);
    for (const sql of queries) expect(sql).toContain("scope = 'org'");
  });
});

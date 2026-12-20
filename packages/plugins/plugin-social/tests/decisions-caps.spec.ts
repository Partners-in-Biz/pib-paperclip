/**
 * PAR-17829 T2b: Social's Gemini Decisions cap (kit namespace `gemini-decisions-spend`, USD 0.25 a month, 0.05 a day)
 * on the inbox triage (`decideBatch`). Over the cap the built-in rules triage.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDecisionBudgetWarnings } from "@partnersinbiz/pib-plugin-kit";
import { exhaustDecisionsDay, reserveTracker } from "@partnersinbiz/pib-plugin-kit/decisions-testing";
import { socialConfigFrom } from "../src/config.js";
import type { AccountRow, InboxItemRow } from "../src/db.js";
import { DECISIONS_GEMINI_CAPS } from "../src/decisions-caps.js";
import { NAMESPACE } from "../src/namespace.js";
import { triageInbox } from "../src/triage.js";
import { fakeCtx, json, mockFetch, TEST_UI_BASE } from "./helpers.js";

const T = (name: string) => `${NAMESPACE}.${name}`;
const NOW = new Date("2026-09-26T10:00:00Z");
/** `decideBatch` retries a chunk up to 4 attempts, each holding its reserve. */
const ATTEMPTS = 4;

const warns: unknown[][] = [];
beforeEach(() => {
  resetDecisionBudgetWarnings();
  warns.length = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function item(id: string, body: string, extra: Partial<InboxItemRow> = {}): InboxItemRow {
  return {
    id, company_id: "co", account_id: "acc1", platform: "facebook", kind: "comment", author: `Fan ${id}`, body, status: "new", external_id: `ext-${id}`,
    parent_external_id: null, permalink: `https://fb.test/${id}`, destination_id: "d1", post_id: "post1", reply_draft: null, reply_body: null,
    reply_external_id: null, replied_at: null, received_at: NOW, scope: "org", owner_user_id: null, client_kind: null, client_ref: null, client_name: null, triage: null, triaged_at: null,
    triage_attempts: 0, triage_issue_id: null, created_at: NOW, ...extra,
  };
}

const ACCOUNT = {
  id: "acc1", company_id: "co", platform: "facebook", scope: "org", owner_user_id: null, status: "connected", secret_ref: null, display_name: "PiB Page",
  external_id: "page1", handle: null, avatar_url: null, token_enc: "v1.x", refresh_token_enc: null, token_expires_at: null, scopes: [], client_kind: null,
  client_ref: null, client_name: null, last_error: null, meta: {}, key_version: 1, created_by_user_id: "creator", reconnect_issue_id: null,
  last_refreshed_at: null, created_at: NOW, updated_at: NOW,
} as AccountRow;


function world(items: InboxItemRow[], options: { jev?: boolean; digest?: string | null; agent?: boolean } = {}) {
  const created: Array<Record<string, unknown>> = [];
  const comments: Array<{ issueId: string; body: string }> = [];
  const state = new Map<string, unknown>();
  if (options.digest) state.set("digest:acc1:2026-09-26", options.digest);
  const ctx = fakeCtx({
    logger: { info: () => undefined, warn: (...args: unknown[]) => void warns.push(args), error: () => undefined, debug: () => undefined },
    issues: {
      create: vi.fn(async (input: Record<string, unknown>) => {
        created.push(input);
        return { id: `iss-${created.length}` };
      }),
      createComment: vi.fn(async (issueId: string, body: string) => {
        comments.push({ issueId, body });
      }),
      requestWakeup: vi.fn(async () => ({ queued: true })),
    },
    companies: { get: vi.fn(async () => ({ id: "co", issuePrefix: "PIB", defaultResponsibleUserId: "default-person" })) },
    projects: { managed: { get: vi.fn(async () => ({ projectId: "proj-social" })) } },
    agents: {
      get: vi.fn(async (id: string) => (options.agent && id === "agent-1" ? { id, status: "idle", name: "Social Media Manager" } : null)),
      managed: { get: vi.fn(async () => ({ agentId: null })) },
    },
    state: {
      get: vi.fn(async (key: { namespace?: string; stateKey: string }) => {
        if (key.stateKey === "plugin-ui-base") return TEST_UI_BASE;
        if (key.namespace === "pib-hire") return options.agent ? { agentId: "agent-1" } : null;
        return state.get(key.stateKey) ?? null;
      }),
      set: vi.fn(async (key: { stateKey: string }, value: unknown) => {
        state.set(key.stateKey, value);
      }),
    },
  }, {
    queryResult: (sql, params) => {
      if (sql.includes("triaged_at IS NULL")) return items;
      if (sql.includes(`FROM ${T("posts")} WHERE id = $1`)) return [{ id: params[0], company_id: "co", body: "Our new winter menu is here", owner_user_id: "post-owner", status: "published" }];
      if (sql.includes(`FROM ${T("accounts")} WHERE id = $1`)) return [ACCOUNT];
      if (sql.includes(`FROM ${T("inbox_items")} WHERE id = $1`)) return items.filter((i) => i.id === params[0]);
      return [];
    },
  });
  const config = socialConfigFrom(ctx, "co", {
    publicBaseUrl: "https://paperclip.test",
    timezone: "Africa/Johannesburg",
    ...(options.jev === false ? {} : { jev: { apiKey: "tsk-test", model: "jev-1.13.0" } }),
  }, TEST_UI_BASE);
  return { ctx, config, created, comments, state };
}


describe("Social Gemini Decisions cap", () => {
  it("is USD 0.25 a month and USD 0.05 a day, all of it open to one company", () => {
    expect(DECISIONS_GEMINI_CAPS).toEqual({ monthCapMicroUsd: 250_000, dayCapMicroUsd: 50_000, companyShare: 1 });
  });

  it("over the day cap: no request; an item Jev did not answer waits for another run, and on its last try the rules triage it (as for any Jev failure); the refusal is logged once", async () => {
    const fetchMock = mockFetch([]);
    const w = world([item("q1", "What time do you open?", { triage_attempts: 2 }), item("q2", "How much is a website?", { triage_attempts: 2 })], { agent: true });
    await exhaustDecisionsDay(w.ctx.state, DECISIONS_GEMINI_CAPS);
    const summary = await triageInbox(w.ctx, w.config, { now: NOW });
    expect(fetchMock.calls).toHaveLength(0);
    expect(summary).toMatchObject({ triaged: 2, failed: 0, rules: 2 });
    const fresh = world([item("q3", "What time do you open?")], { agent: true });
    await exhaustDecisionsDay(fresh.ctx.state, DECISIONS_GEMINI_CAPS);
    expect(await triageInbox(fresh.ctx, fresh.config, { now: NOW })).toMatchObject({ triaged: 0, failed: 1 });
    expect(fetchMock.calls).toHaveLength(0);
    expect(warns.filter(([m]) => String(m).includes("Gemini Decisions budget"))).toHaveLength(1);
  });

  it("the largest triage chunk (100 items at the clip limits plus the questions), held for every attempt, fits the day cap", async () => {
    const tracker = { current: null as ReturnType<typeof reserveTracker> | null };
    mockFetch([[/POST https:\/\/generativelanguage/, async () => {
      await tracker.current!.seen();
      return json({ model: "gemini-decision-1", answers: {} });
    }]]);
    const items = Array.from({ length: 100 }, (_, i) => item(`i${i}`, "w".repeat(900)));
    const w = world(items, { agent: true });
    tracker.current = reserveTracker(w.ctx.state);
    await triageInbox(w.ctx, w.config, { now: NOW, limit: 100 });
    expect(tracker.current.requests).toBeGreaterThan(0);
    expect(tracker.current.max).toBeGreaterThan(1_000);
    expect(tracker.current.max * ATTEMPTS).toBeLessThanOrEqual(DECISIONS_GEMINI_CAPS.dayCapMicroUsd);
  });
});

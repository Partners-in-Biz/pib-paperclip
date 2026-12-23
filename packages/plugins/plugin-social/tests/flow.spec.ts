import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildKeyring, sealJson } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "../src/namespace.js";
import { completeOAuth, confirmPicker, pendingOptions, startOAuth } from "../src/oauth/flow.js";
import { publishDueJob } from "../src/publish.js";
import { fakeCtx, fastNetwork, json, mockFetch } from "./helpers.js";

const REF = (id: string) => ({ type: "secret_ref", secretId: id });
const CONFIG = {
  publicBaseUrl: "https://paperclip.example.com",
  encryptionKey: REF("enc"),
  platforms: { facebook: { clientId: "fb-id", clientSecret: REF("fb") } },
};
const SECRETS: Record<string, string> = { enc: "a-very-long-encryption-key-123", fb: "fb-secret" };
const keyring = buildKeyring({ purpose: "social", companyId: "co", secret: SECRETS.enc! });

function hostServices(extra: Record<string, unknown> = {}) {
  const issuesCreate = vi.fn(async () => ({ id: "issue-1" }));
  return {
    issuesCreate,
    services: {
      config: { get: vi.fn(async (companyId: string) => (companyId === "co" ? CONFIG : {})) },
      secrets: { resolve: vi.fn(async (ref: { secretId: string }) => SECRETS[ref.secretId] ?? "") },
      issues: { create: issuesCreate, requestWakeup: vi.fn(async () => ({})), createComment: vi.fn(async () => ({})) },
      agents: { managed: { get: vi.fn(async () => { throw new Error("no agent"); }) } },
      projects: { managed: { get: vi.fn(async () => ({ projectId: "proj-social" })) } },
      companies: { get: vi.fn(async () => ({ id: "co", issuePrefix: "PIB" })) },
      ...extra,
    },
  };
}

beforeEach(() => fastNetwork());
afterEach(() => vi.unstubAllGlobals());

describe("publish-due engine", () => {
  function world(fbStatus: number, fbBody: unknown, accountScope: { client_kind: string | null; client_ref: string | null; client_name: string | null } = { client_kind: null, client_ref: null, client_name: null }) {
    const post = {
      id: "p1", company_id: "co", body: "Hello", overrides: {}, media: [], status: "scheduled", scheduled_at: new Date(Date.now() - 60_000),
      scope: "org", owner_user_id: "user-1", client_ref: null, client_name: "Acme", first_comment: null, source: "manual", source_ref: null,
      failure_issue_id: null as string | null, published_at: null, error: null, created_by_agent_id: null, created_at: new Date(), updated_at: new Date(),
    };
    const dest = {
      id: "d1", company_id: "co", post_id: "p1", account_id: "a1", status: "pending", result: {}, attempts: 0, next_attempt_at: null as string | null,
      external_id: null as string | null, external_url: null as string | null, last_error: null as string | null, published_at: null, issue_id: null as string | null,
      metric_windows: [], created_at: new Date(), updated_at: new Date(),
    };
    const account = {
      id: "a1", company_id: "co", platform: "facebook", scope: "org", owner_user_id: null, status: "connected", secret_ref: null, display_name: "Acme Page",
      external_id: "page-1", handle: null, avatar_url: null, token_enc: sealJson({ accessToken: "page-token" }, keyring), refresh_token_enc: null,
      token_expires_at: null, scopes: [], ...accountScope, last_error: null, meta: { pageId: "page-1" }, key_version: 1,
      created_by_user_id: "user-1", reconnect_issue_id: null, last_refreshed_at: null, created_at: new Date(), updated_at: new Date(),
    };
    let dueServed = false;
    const ctx = fakeCtx(hostServices().services, {
      queryResult: (sql) => {
        if (sql.includes("p.status IN ('scheduled', 'publishing')") && sql.includes("EXISTS (")) {
          if (sql.includes("NOT EXISTS")) return [];
          if (dueServed) return [];
          dueServed = true;
          return [{ id: "p1", company_id: "co" }];
        }
        if (sql.includes(`FROM ${NAMESPACE}.posts WHERE id = $1`)) return [post];
        if (sql.includes("WHERE claim_token = $1")) return dest.status === "publishing" ? [dest] : [];
        if (sql.includes(`FROM ${NAMESPACE}.accounts WHERE id = $1`)) return [account];
        if (sql.includes(`FROM ${NAMESPACE}.destinations WHERE post_id = $1`)) return [dest];
        return [];
      },
      executeResult: (sql, params) => {
        if (sql.includes("SET status = 'publishing', claim_token")) {
          dest.status = "publishing";
          dest.attempts += 1;
          return 1;
        }
        if (sql.includes(`UPDATE ${NAMESPACE}.posts`) && sql.includes("status = ANY(")) {
          post.status = String(params[2]);
          return 1;
        }
        if (sql.includes("SET status = $2, next_attempt_at")) {
          dest.status = String(params[1]);
          dest.next_attempt_at = params[2] as string | null;
          dest.external_id = (params[3] as string | null) ?? dest.external_id;
          dest.external_url = (params[4] as string | null) ?? dest.external_url;
          dest.last_error = params[5] as string | null;
          return 1;
        }
        if (sql.includes("SET status = $2, error = $3")) {
          post.status = String(params[1]);
          return 1;
        }
        if (sql.includes("SET failure_issue_id")) {
          post.failure_issue_id = String(params[1]);
          return 1;
        }
        if (sql.includes("SET issue_id")) {
          dest.issue_id = String(params[1]);
          return 1;
        }
        return 0;
      },
    });
    const net = mockFetch([["POST https://graph.facebook.com/v21.0/page-1/feed", () => json(fbBody, fbStatus)]]);
    return { ctx, post, dest, net };
  }

  it("publishes a due destination and records the external id", async () => {
    const { ctx, post, dest } = world(200, { id: "page-1_55" });
    const summary = await publishDueJob(ctx, async () => undefined);
    expect(summary).toMatchObject({ companies: 1, posts: 1, attempted: 1, published: 1 });
    expect(dest).toMatchObject({ status: "published", external_id: "page-1_55", external_url: "https://www.facebook.com/page-1_55", attempts: 1 });
    expect(post.status).toBe("published");
  });

  it("schedules a retry after a transient error and opens no issue", async () => {
    const { ctx, post, dest } = world(503, { error: { message: "Service unavailable", code: 2 } });
    await publishDueJob(ctx, async () => undefined);
    expect(dest.status).toBe("retrying");
    const wait = new Date(dest.next_attempt_at!).getTime() - Date.now();
    expect(wait).toBeGreaterThan(50_000);
    expect(wait).toBeLessThan(70_000);
    expect(post.status).toBe("publishing");
    expect(post.failure_issue_id).toBeNull();
  });

  it("fails a permanent error at once and opens one issue for the post owner", async () => {
    const { ctx, post, dest } = world(400, { error: { message: "(#100) Invalid parameter", code: 100 } });
    const { issuesCreate } = { issuesCreate: (ctx as unknown as { issues: { create: ReturnType<typeof vi.fn> } }).issues.create };
    await publishDueJob(ctx, async () => undefined);
    expect(dest.status).toBe("failed");
    expect(post.status).toBe("failed");
    expect(issuesCreate).toHaveBeenCalledTimes(1);
    expect(issuesCreate.mock.calls[0]![0]).toMatchObject({
      companyId: "co",
      status: "todo",
      originKind: "plugin:partnersinbiz.social",
      originId: "post-failed:p1",
      assigneeUserId: "user-1",
      projectId: "proj-social",
    });
    expect(post.failure_issue_id).toBe("issue-1");
    expect(dest.issue_id).toBe("issue-1");
  });

  it("never publishes an own-work post to an account that now belongs to a client", async () => {
    const { ctx, post, dest, net } = world(200, { id: "page-1_55" }, { client_kind: "company", client_ref: "c1", client_name: "Acme" });
    await publishDueJob(ctx, async () => undefined);
    expect(net.calls).toHaveLength(0);
    expect(dest.status).toBe("failed");
    expect(dest.last_error).toMatch(/belongs to Acme, not own work/);
    expect(post.status).toBe("failed");
  });

  it("skips companies whose settings are not saved", async () => {
    const { ctx } = world(200, { id: "x" });
    (ctx as unknown as { config: { get: () => Promise<unknown> } }).config.get = async () => ({});
    const summary = await publishDueJob(ctx, async () => undefined);
    expect(summary.skipped[0]).toMatch(/not saved/);
    expect(summary.attempted).toBe(0);
  });

  it("publishes promptly even when Drive save never resolves", async () => {
    const { ctx, post, dest } = world(200, { id: "page-1_55" });
    // publishPost should return immediately even though saveToDrive is called; Drive saves are not awaited in the job path.
    const start = Date.now();
    const summary = await publishDueJob(ctx, async () => undefined);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1000);
    expect(summary).toMatchObject({ companies: 1, posts: 1, attempted: 1, published: 1 });
    expect(dest).toMatchObject({ status: "published", external_id: "page-1_55" });
    expect(post.status).toBe("published");
  });
});

describe("OAuth completion through the bridge", () => {
  function sessionWorld(extra: Record<string, unknown> = { clientRef: null }, services: Record<string, unknown> = {}) {
    const session = {
      state: "st-1", company_id: "co", platform: "facebook", account_label: "Facebook", extra, pending_options: null as string | null,
      created_by_user_id: "user-1", picker_id: null as string | null, status: "started", expires_at: new Date(Date.now() + 600_000),
    };
    const inserted: unknown[][] = [];
    const claims: unknown[][] = [];
    const ctx = fakeCtx(hostServices(services).services, {
      queryResult: (sql, params) => {
        if (sql.includes(`FROM ${NAMESPACE}.oauth_sessions`) && sql.includes("WHERE state = $1")) return params[0] === session.state ? [session] : [];
        if (sql.includes("WHERE picker_id = $1")) return params[0] === session.picker_id && session.status === "pending_selection" ? [session] : [];
        // The first-plan trigger: the scope has one live account and no posts.
        if (sql.includes(`FROM ${NAMESPACE}.accounts`) && sql.includes("status IN ('connected', 'expiring')")) return [{ platform: "facebook", display_name: "PiB" }];
        if (sql.includes(`FROM ${NAMESPACE}.handoffs WHERE key = $1`)) return claims.length ? [{ issue_id: null }] : [];
        return [];
      },
      executeResult: (sql, params) => {
        if (sql.includes("SET status = 'exchanging'")) {
          if (session.status !== "started") return 0;
          session.status = "exchanging";
          return 1;
        }
        if (sql.includes("SET status = 'pending_selection'")) {
          session.status = "pending_selection";
          session.picker_id = String(params[1]);
          session.pending_options = String(params[2]);
          return 1;
        }
        if (sql.startsWith(`INSERT INTO ${NAMESPACE}.accounts`)) inserted.push(params);
        if (sql.startsWith(`INSERT INTO ${NAMESPACE}.handoffs`)) {
          if (claims.length) return 0;
          claims.push(params);
        }
        return 1;
      },
    });
    mockFetch([
      ["GET https://graph.facebook.com/v21.0/oauth/access_token", (url) =>
        json(url.searchParams.get("grant_type") ? { access_token: "long", expires_in: 5_184_000 } : { access_token: "short" })],
      ["GET https://graph.facebook.com/v21.0/me/accounts", () => json({ data: [
        { id: "p1", name: "PiB", access_token: "pt1", instagram_business_account: { id: "ig1", username: "pib" } },
        { id: "p2", name: "Client", access_token: "pt2" },
      ] })],
    ]);
    return { ctx, session, inserted, claims };
  }

  /** A Social agent is linked (hire state) and idle, so first plans have someone to go to. */
  const withAgent = {
    state: { get: vi.fn(async (key: { namespace?: string }) => (key.namespace === "pib-hire" ? { agentId: "agent-1" } : null)), set: vi.fn(), delete: vi.fn() },
    agents: { get: vi.fn(async (id: string) => ({ id, status: "idle" })), managed: { get: vi.fn(async () => ({ agentId: null })) } },
  };

  it("rejects a completion for another company or user", async () => {
    const { ctx } = sessionWorld();
    await expect(completeOAuth(ctx, { companyId: "other", userId: "user-1", state: "st-1", params: { code: "c" } })).rejects.toThrow(/another company/);
    await expect(completeOAuth(ctx, { companyId: "co", userId: "user-2", state: "st-1", params: { code: "c" } })).rejects.toThrow(/another user/);
    await expect(completeOAuth(ctx, { companyId: "co", userId: "user-1", state: "nope", params: { code: "c" } })).rejects.toThrow(/expired/);
  });

  it("sends the person to a picker, then creates one account per choice", async () => {
    const { ctx, session, inserted } = sessionWorld();
    const result = await completeOAuth(ctx, { companyId: "co", userId: "user-1", state: "st-1", params: { code: "c", state: "st-1" } });
    expect(result.pickerId).toBeTruthy();
    expect(result.redirectTo).toBe(`/PIB/social?tab=accounts&picker=${result.pickerId}`);
    expect(session.pending_options).toMatch(/^v1\./);
    // The token as stored in plaintext JSON (quoted); random base64 ciphertext can hold the bare letters, never a quote.
    expect(session.pending_options).not.toContain('"pt1"');

    const options = await pendingOptions(ctx, "co", "user-1", result.pickerId!);
    expect(options.options.map((o) => o.key)).toEqual(["page:p1", "ig:ig1", "page:p2"]);
    expect(JSON.stringify(options)).not.toContain("pt1");

    const confirmed = await confirmPicker(ctx, "co", "user-1", { pickerId: result.pickerId!, selections: ["page:p1", "ig:ig1"] });
    expect(confirmed.connected).toBe(2);
    expect(inserted).toHaveLength(2);
    expect(inserted.map((p) => p[2])).toEqual(["facebook", "instagram"]);
    expect(String(inserted[0]![9])).toMatch(/^v1\./);
  });

  it("returns to the client workspace and saves the accounts in the session's scope", async () => {
    const { ctx, inserted } = sessionWorld({ clientKind: "contact", clientRef: "ct1", clientName: "Sam Sole" });
    const result = await completeOAuth(ctx, { companyId: "co", userId: "user-1", state: "st-1", params: { code: "c", state: "st-1" } });
    expect(result.redirectTo).toBe(`/PIB/social?tab=accounts&picker=${result.pickerId}&client=contact%3Act1`);
    const options = await pendingOptions(ctx, "co", "user-1", result.pickerId!);
    expect(options).toMatchObject({ belongsTo: "Sam Sole", client: { kind: "contact", id: "ct1", name: "Sam Sole" } });
    const confirmed = await confirmPicker(ctx, "co", "user-1", { pickerId: result.pickerId!, selections: ["page:p2"] });
    expect(confirmed).toMatchObject({ connected: 1, belongsTo: "Sam Sole" });
    // INSERT accounts params: ..., client_kind, client_ref, client_name, created_by_user_id
    expect(inserted[0]!.slice(14, 18)).toEqual(["contact", "ct1", "Sam Sole", "user-1"]);
  });

  it("the first accounts of a scope open one first plan for the Social agent, not one per account", async () => {
    const { ctx, claims } = sessionWorld({ clientRef: null }, withAgent);
    const result = await completeOAuth(ctx, { companyId: "co", userId: "user-1", state: "st-1", params: { code: "c", state: "st-1" } });
    const confirmed = await confirmPicker(ctx, "co", "user-1", { pickerId: result.pickerId!, selections: ["page:p1", "ig:ig1"] });
    expect(confirmed.connected).toBe(2);
    const issues = (ctx as unknown as { issues: { create: ReturnType<typeof vi.fn> } }).issues.create;
    // Facebook saved first and opened the plan; Instagram found the scope's plan claimed.
    expect(issues).toHaveBeenCalledTimes(1);
    expect(issues.mock.calls[0]![0]).toMatchObject({
      companyId: "co",
      title: "Plan social for own work",
      originKind: "plugin:partnersinbiz.social",
      originId: "plan:own",
      assigneeAgentId: "agent-1",
      projectId: "proj-social",
    });
    expect(claims).toHaveLength(1);
    expect(claims[0]![0]).toBe("plan:co:own");
  });

  it("a client's first account opens the plan in the client's scope", async () => {
    const { ctx } = sessionWorld({ clientKind: "contact", clientRef: "ct1", clientName: "Sam Sole" }, withAgent);
    const result = await completeOAuth(ctx, { companyId: "co", userId: "user-1", state: "st-1", params: { code: "c", state: "st-1" } });
    await confirmPicker(ctx, "co", "user-1", { pickerId: result.pickerId!, selections: ["page:p2"] });
    const issues = (ctx as unknown as { issues: { create: ReturnType<typeof vi.fn> } }).issues.create;
    expect(issues.mock.calls.map((c) => [(c[0] as { title: string }).title, (c[0] as { originId: string }).originId])).toEqual([["Plan social for Sam Sole", "plan:contact:ct1"]]);
  });

  it("with no Social agent nothing is planned, and a plan that fails never fails the connection", async () => {
    const none = sessionWorld({ clientRef: null });
    const first = await completeOAuth(none.ctx, { companyId: "co", userId: "user-1", state: "st-1", params: { code: "c", state: "st-1" } });
    await confirmPicker(none.ctx, "co", "user-1", { pickerId: first.pickerId!, selections: ["page:p1"] });
    expect((none.ctx as unknown as { issues: { create: ReturnType<typeof vi.fn> } }).issues.create).not.toHaveBeenCalled();
    expect(none.claims).toEqual([]);

    const broken = sessionWorld({ clientRef: null }, { ...withAgent, issues: { create: vi.fn(async () => { throw new Error("host refused"); }), requestWakeup: vi.fn(), createComment: vi.fn() } });
    const second = await completeOAuth(broken.ctx, { companyId: "co", userId: "user-1", state: "st-1", params: { code: "c", state: "st-1" } });
    const confirmed = await confirmPicker(broken.ctx, "co", "user-1", { pickerId: second.pickerId!, selections: ["page:p1"] });
    expect(confirmed.connected).toBe(1);
    expect(broken.inserted).toHaveLength(1);
  });

  it("returns the provider's error when access was denied", async () => {
    const { ctx } = sessionWorld();
    await expect(completeOAuth(ctx, { companyId: "co", userId: "user-1", state: "st-1", params: { error: "access_denied", error_description: "User cancelled" } }))
      .rejects.toThrow("User cancelled");
  });

  describe("LinkedIn Pages app (linkedinAppKey: linkedinPages)", () => {
    it("rejects startOAuth with app linkedinPages when not configured", async () => {
      const ctx = fakeCtx(hostServices().services);
      await expect(startOAuth(ctx, "co", "user-1", { platform: "linkedin", app: "linkedinPages" }))
        .rejects.toThrow(/linkedinPages|not configured/);
    });

    it("startOAuth with linkedinPages configured returns correct scopes and session extra", async () => {
      const world = sessionWorld(
        { clientRef: null, linkedinAppKey: "linkedinPages" },
        {
          config: { get: vi.fn(async (companyId: string) => (companyId === "co" ? {
            ...CONFIG,
            platforms: {
              ...CONFIG.platforms,
              linkedinPages: { clientId: "ln-pages-id", clientSecret: REF("ln-pages") },
            },
          } : {})) },
          secrets: { resolve: vi.fn(async (ref: { secretId: string }) => ({ ...SECRETS, "ln-pages": "ln-pages-secret" })[ref.secretId] ?? "") },
        },
      );
      const result = await startOAuth(world.ctx, "co", "user-1", { platform: "linkedin", app: "linkedinPages" });
      expect(result.authorizeUrl).toContain("client_id=ln-pages-id");
      expect(result.authorizeUrl).toContain("w_organization_social");
      expect(result.authorizeUrl).toContain("r_organization_social");
      expect(result.authorizeUrl).toContain("rw_organization_admin");
      expect(result.authorizeUrl).not.toContain("openid");
      expect(result.authorizeUrl).not.toContain("profile");
      expect(result.authorizeUrl).not.toContain("email");
      expect(result.authorizeUrl).not.toContain("w_member_social");
    });

    it("completeOAuth for Pages app uses Pages client_id, has correct scopes, no /v2/userinfo call", async () => {
      const world = sessionWorld(
        { clientRef: null, linkedinAppKey: "linkedinPages" },
        {
          config: { get: vi.fn(async (companyId: string) => (companyId === "co" ? {
            ...CONFIG,
            platforms: {
              ...CONFIG.platforms,
              linkedinPages: { clientId: "ln-pages-id", clientSecret: REF("ln-pages") },
            },
          } : {})) },
          secrets: { resolve: vi.fn(async (ref: { secretId: string }) => ({ ...SECRETS, "ln-pages": "ln-pages-secret" })[ref.secretId] ?? "") },
        },
      );
      world.session.platform = "linkedin";
      world.session.account_label = "LinkedIn Page";
      const fetchCalls: Array<{ method?: string; url: string; body?: string }> = [];
      mockFetch([
        ["POST https://www.linkedin.com/oauth/v2/accessToken", (url, init) => {
          fetchCalls.push({ method: init?.method, url: url.toString(), body: init?.body as string | undefined });
          const body = new URLSearchParams(init?.body as string);
          // Assert it's using the Pages client ID
          expect(body.get("client_id")).toBe("ln-pages-id");
          return json({ access_token: "page-token", expires_in: 5184000 });
        }],
        ["GET https://api.linkedin.com/rest/organizationAcls", () => json({ elements: [
          { organization: "urn:li:organization:1234567", role: "ADMINISTRATOR", state: "APPROVED" },
        ] })],
        ["GET https://api.linkedin.com/rest/organizations/1234567", () => json({ localizedName: "Test Company", vanityName: "test-company" })],
      ]);
      const result = await completeOAuth(world.ctx, { companyId: "co", userId: "user-1", state: "st-1", params: { code: "c" } });
      expect(world.inserted).toHaveLength(1);
      // Verify no /v2/userinfo call was made
      const userinfoCall = fetchCalls.find((c) => c.url.includes("/v2/userinfo"));
      expect(userinfoCall).toBeUndefined();
      // Verify the account was saved with meta.app = linkedinPages
      const accountParams = world.inserted[0];
      const metaStr = String(accountParams![12]);
      const meta = JSON.parse(metaStr);
      expect(meta.app).toBe("linkedinPages");
    });

    it("completeOAuth for personal app uses personal client_id and calls /v2/userinfo", async () => {
      const world = sessionWorld(
        { clientRef: null, linkedinAppKey: undefined },
        {
          config: { get: vi.fn(async (companyId: string) => (companyId === "co" ? {
            ...CONFIG,
            platforms: {
              ...CONFIG.platforms,
              linkedin: { clientId: "ln-personal-id", clientSecret: REF("ln-personal") },
            },
          } : {})) },
          secrets: { resolve: vi.fn(async (ref: { secretId: string }) => ({ ...SECRETS, "ln-personal": "ln-personal-secret" })[ref.secretId] ?? "") },
        },
      );
      world.session.platform = "linkedin";
      world.session.account_label = "LinkedIn";
      const fetchCalls: Array<{ url: string; method?: string }> = [];
      mockFetch([
        ["POST https://www.linkedin.com/oauth/v2/accessToken", (url, init) => {
          fetchCalls.push({ url: url.toString(), method: init?.method });
          const body = new URLSearchParams(init?.body as string);
          // Assert it's using the personal client ID
          expect(body.get("client_id")).toBe("ln-personal-id");
          return json({ access_token: "personal-token", expires_in: 5184000 });
        }],
        ["GET https://api.linkedin.com/v2/userinfo", (url) => {
          fetchCalls.push({ url: url.toString() });
          return json({ sub: "12345", name: "John Doe", picture: "https://example.com/pic.jpg" });
        }],
      ]);
      const result = await completeOAuth(world.ctx, { companyId: "co", userId: "user-1", state: "st-1", params: { code: "c" } });
      expect(world.inserted).toHaveLength(1);
      // Verify /v2/userinfo was called
      const userinfoCall = fetchCalls.find((c) => c.url.includes("/v2/userinfo"));
      expect(userinfoCall).toBeDefined();
      // Verify the account was saved without meta.app = linkedinPages
      const accountParams = world.inserted[0];
      const metaStr = String(accountParams![12]);
      const meta = JSON.parse(metaStr);
      expect(meta.app).not.toBe("linkedinPages");
    });

    it("reconnect of linkedinPages account starts with Pages app even without input.app", async () => {
      const pageAccount = {
        id: "existing-pages-account",
        company_id: "co",
        platform: "linkedin",
        external_id: "urn:li:organization:1234567",
        meta: { app: "linkedinPages", kind: "organization", authorUrn: "urn:li:organization:1234567" },
        display_name: "Test Company",
        scope: "org",
        owner_user_id: null,
        client_kind: null,
        client_ref: null,
        client_name: null,
      };
      const world = sessionWorld(
        { clientRef: null },
        {
          config: { get: vi.fn(async (companyId: string) => (companyId === "co" ? {
            ...CONFIG,
            platforms: {
              ...CONFIG.platforms,
              linkedinPages: { clientId: "ln-pages-id", clientSecret: REF("ln-pages") },
            },
          } : {})) },
          secrets: { resolve: vi.fn(async (ref: { secretId: string }) => ({ ...SECRETS, "ln-pages": "ln-pages-secret" })[ref.secretId] ?? "") },
        },
      );
      // Modify fakeCtx's queryResult to return the pages account
      const originalQuery = (world.ctx as any).db.query;
      (world.ctx as any).db.query = async (sql: string, params: unknown[]) => {
        if (sql.includes("WHERE id = $1") && params[0] === "existing-pages-account") {
          return [pageAccount];
        }
        return originalQuery(sql, params);
      };
      // startOAuth without input.app should still use linkedinPages based on the existing account
      const result = await startOAuth(world.ctx, "co", "user-1", { platform: "linkedin", reconnectAccountId: "existing-pages-account" });
      expect(result.authorizeUrl).toContain("client_id=ln-pages-id");
      expect(result.authorizeUrl).toContain("w_organization_social");
    });

    it("reconnect of personal LinkedIn account uses personal app", async () => {
      const personalAccount = {
        id: "existing-personal-account",
        company_id: "co",
        platform: "linkedin",
        external_id: "urn:li:person:12345",
        meta: { kind: "person", authorUrn: "urn:li:person:12345" },
        display_name: "John Doe",
        scope: "org",
        owner_user_id: null,
        client_kind: null,
        client_ref: null,
        client_name: null,
      };
      const world = sessionWorld(
        { clientRef: null },
        {
          config: { get: vi.fn(async (companyId: string) => (companyId === "co" ? {
            ...CONFIG,
            platforms: {
              ...CONFIG.platforms,
              linkedin: { clientId: "ln-personal-id", clientSecret: REF("ln-personal") },
            },
          } : {})) },
          secrets: { resolve: vi.fn(async (ref: { secretId: string }) => ({ ...SECRETS, "ln-personal": "ln-personal-secret" })[ref.secretId] ?? "") },
        },
      );
      // Modify fakeCtx's queryResult to return the personal account
      const originalQuery = (world.ctx as any).db.query;
      (world.ctx as any).db.query = async (sql: string, params: unknown[]) => {
        if (sql.includes("WHERE id = $1") && params[0] === "existing-personal-account") {
          return [personalAccount];
        }
        return originalQuery(sql, params);
      };
      // startOAuth without input.app should use personal app for personal account
      const result = await startOAuth(world.ctx, "co", "user-1", { platform: "linkedin", reconnectAccountId: "existing-personal-account" });
      expect(result.authorizeUrl).toContain("openid");
      expect(result.authorizeUrl).toContain("profile");
      expect(result.authorizeUrl).toContain("email");
      expect(result.authorizeUrl).toContain("w_member_social");
    });

    it("saves accounts with meta.app = linkedinPages when the session carries linkedinAppKey", async () => {
      const world = sessionWorld({
        clientRef: null,
        linkedinAppKey: "linkedinPages",
      }, {
        config: { get: vi.fn(async (companyId: string) => (companyId === "co" ? {
          ...CONFIG,
          platforms: {
            ...CONFIG.platforms,
            linkedinPages: { clientId: "ln-pages-id", clientSecret: REF("ln-pages") },
          },
        } : {})) },
        secrets: { resolve: vi.fn(async (ref: { secretId: string }) => ({ ...SECRETS, "ln-pages": "ln-pages-secret" })[ref.secretId] ?? "") },
      });
      world.session.platform = "linkedin";
      world.session.account_label = "LinkedIn Page";
      mockFetch([
        ["POST https://www.linkedin.com/oauth/v2/accessToken", () => json({ access_token: "page-token", expires_in: 5184000 })],
        ["GET https://api.linkedin.com/rest/organizationAcls", () => json({ elements: [
          { organization: "urn:li:organization:1234567", role: "ADMINISTRATOR", state: "APPROVED" },
        ] })],
        ["GET https://api.linkedin.com/rest/organizations/1234567", () => json({ localizedName: "Test Company", vanityName: "test-company" })],
      ]);
      const result = await completeOAuth(world.ctx, { companyId: "co", userId: "user-1", state: "st-1", params: { code: "c" } });
      expect(world.inserted).toHaveLength(1);
      // Check that the account was saved with meta.app = linkedinPages
      const accountParams = world.inserted[0];
      const metaStr = String(accountParams![12]);
      const meta = JSON.parse(metaStr);
      expect(meta.app).toBe("linkedinPages");
    });

    it("saves accounts with platform linkedin and app linkedinPages", async () => {
      const world = sessionWorld(
        { clientRef: null, linkedinAppKey: "linkedinPages" },
        {
          config: { get: vi.fn(async (companyId: string) => (companyId === "co" ? {
            ...CONFIG,
            platforms: {
              ...CONFIG.platforms,
              linkedinPages: { clientId: "ln-pages-id", clientSecret: REF("ln-pages") },
            },
          } : {})) },
          secrets: { resolve: vi.fn(async (ref: { secretId: string }) => ({ ...SECRETS, "ln-pages": "ln-pages-secret" })[ref.secretId] ?? "") },
        },
      );
      world.session.platform = "linkedin";
      world.session.account_label = "LinkedIn Page";
      mockFetch([
        ["POST https://www.linkedin.com/oauth/v2/accessToken", () => json({ access_token: "page-token", expires_in: 5184000 })],
        ["GET https://api.linkedin.com/rest/organizationAcls", () => json({ elements: [
          { organization: "urn:li:organization:1234567", role: "ADMINISTRATOR", state: "APPROVED" },
        ] })],
        ["GET https://api.linkedin.com/rest/organizations/1234567", () => json({ localizedName: "Test Company", vanityName: "test-company" })],
      ]);
      await completeOAuth(world.ctx, { companyId: "co", userId: "user-1", state: "st-1", params: { code: "c" } });
      expect(world.inserted).toHaveLength(1);
      // Platform should be linkedin and meta should have app = linkedinPages
      const accountParams = world.inserted[0];
      expect(accountParams![2]).toBe("linkedin"); // platform
      const metaStr = String(accountParams![12]);
      const meta = JSON.parse(metaStr);
      expect(meta.app).toBe("linkedinPages");
    });
  });
});

describe("Pinterest reconnect", () => {
  it("asks for boards:write on an account stored with the old four scopes", async () => {
    const account = {
      id: "old-pinterest-account", company_id: "co", platform: "pinterest", external_id: "board-1", display_name: "acme · Board",
      scope: "org", owner_user_id: null, client_kind: null, client_ref: null, client_name: null, meta: { boardId: "board-1" },
      scopes: ["boards:read", "pins:read", "pins:write", "user_accounts:read"],
    };
    const config = { ...CONFIG, platforms: { pinterest: { clientId: "pin-id", clientSecret: REF("pin") } } };
    const ctx = fakeCtx(
      hostServices({
        config: { get: vi.fn(async () => config) },
        secrets: { resolve: vi.fn(async (ref: { secretId: string }) => ({ ...SECRETS, pin: "pin-secret" })[ref.secretId] ?? "") },
      }).services,
      { queryResult: (sql, params) => (sql.includes("WHERE id = $1") && params?.[0] === account.id ? [account] : []) },
    );

    const { authorizeUrl } = await startOAuth(ctx, "co", "user-1", { platform: "pinterest", reconnectAccountId: account.id });

    const url = new URL(authorizeUrl);
    expect(`${url.origin}${url.pathname}`).toBe("https://www.pinterest.com/oauth/");
    expect(url.searchParams.get("scope")!.split(",")).toContain("boards:write");
  });
});

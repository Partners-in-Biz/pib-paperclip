import { afterEach, describe, expect, it, vi } from "vitest";
import { googleWorkspaceSelectedScopes } from "@paperclipai/shared";
import { logger } from "../../../middleware/logger.js";
import { createToolCatalogDiscovery } from "./discovery.js";

function makeGoogleWorkspaceConnection() {
  return {
    id: "conn-gws-1",
    companyId: "company-1",
    name: "Google Workspace",
    transport: "mcp_remote",
    authKind: "oauth",
    credentialSource: "paperclip_vault",
    credentialPolicy: "shared",
    connectionPurpose: "tools",
    status: "active",
    enabled: true,
    config: {
      sourceTemplateKey: "google-workspace",
      connectionMethodKey: "customer-workspace-oauth",
      oauth: {
        provider: "google",
        strategy: "customer_oauth",
        scopes: [],
      },
    },
    transportConfig: {},
    credentialSecretRefs: [],
  } as unknown as Parameters<ReturnType<typeof createToolCatalogDiscovery>["remoteTools"]>[0];
}

function makeGrant(scopes: string[]) {
  return {
    id: "grant-1",
    companyId: "company-1",
    connectionId: "conn-gws-1",
    kind: "organization",
    status: "active",
    isDefault: true,
    providerTenant: { oauth: { scopes } },
    credentialSecretRefs: [],
  } as unknown as Awaited<ReturnType<Parameters<typeof createToolCatalogDiscovery>[1]["credentials"]["vaultGrantForConnection"]>>;
}

function unauthorizedResponse() {
  return new Response("Unauthorized", {
    status: 401,
    headers: {
      "www-authenticate": 'Bearer realm="https://accounts.google.com/", error="invalid_token"',
    },
  });
}

function okToolsResponse(toolName: string) {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: "paperclip-catalog-refresh",
      result: {
        tools: [{ name: toolName, description: `Tool ${toolName}`, inputSchema: { type: "object" } }],
      },
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

describe("Google Workspace MCP catalog discovery (PAR-15471)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("coalesces forced OAuth refresh to one call across staggered persistent 401s and logs/audits catalog.reason", async () => {
    const scopes = googleWorkspaceSelectedScopes({
      gmail: "read",
      drive: "read",
      calendar: "read",
    });
    const connection = makeGoogleWorkspaceConnection();
    const grant = makeGrant(scopes);
    const auditCalls: Array<Record<string, unknown>> = [];
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => logger as never);

    let initialCalls = 0;
    let forceRefreshCalls = 0;
    const resolveCredentialHeaders = vi.fn(async (_conn, _actor, options?: { forceRefresh?: boolean }) => {
      if (options?.forceRefresh) {
        forceRefreshCalls += 1;
        return { Authorization: `Bearer refreshed-token-${forceRefreshCalls}` };
      }
      initialCalls += 1;
      return { Authorization: "Bearer initial-token" };
    });

    // Stagger 401 responses across the 6 endpoints so later endpoints hit 401
    // after the first refresh has already settled.
    let endpointIdx = 0;
    const seenEndpoints = new Map<string, number>();
    const requestRemoteHttpEndpoint = vi.fn(async (url: URL, init?: RequestInit) => {
      const key = url.toString();
      if (!seenEndpoints.has(key)) seenEndpoints.set(key, endpointIdx++);
      const delayMs = (seenEndpoints.get(key) ?? 0) * 15;
      const authHeader = new Headers(init?.headers).get("authorization");
      if (authHeader === "Bearer initial-token" && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      return unauthorizedResponse();
    });

    const discovery = createToolCatalogDiscovery({} as never, {
      now: () => new Date("2026-11-29T12:00:00Z"),
      audit: vi.fn(async (entry) => {
        auditCalls.push(entry as unknown as Record<string, unknown>);
      }),
      secrets: {} as never,
      credentials: {
        vaultGrantForConnection: vi.fn(async () => grant),
        resolveCredentialHeaders,
        resolvedRemoteEndpoint: vi.fn(async () => "https://example.test/mcp"),
      } as never,
      vercel: {
        resolveVercelCredentialHeaders: vi.fn(),
        vercelGrantForConnection: vi.fn(),
      } as never,
      vercelConnect: null,
      setupPolicy: {
        assertConnectorConnectionSetupEnabled: vi.fn(async () => undefined),
      } as never,
      requestRemoteHttpEndpoint,
      resolveOAuthGrantSecret: vi.fn(),
      discoverOAuthEndpoints: vi.fn(async () => null),
      localTools: vi.fn(async () => []),
    });

    await expect(discovery.remoteTools(connection)).rejects.toMatchObject({
      status: 502,
      details: { code: "google_workspace_services_unavailable" },
    });

    expect(initialCalls).toBe(1);
    expect(forceRefreshCalls).toBe(1);
    expect(auditCalls).toHaveLength(6);
    for (const entry of auditCalls) {
      expect(entry.reasonCode).toBe("google_workspace_service_unavailable");
      expect(entry.details).toMatchObject({
        service: expect.any(String),
        status: 401,
        errorCode: "oauth_challenge",
        errorMessage: expect.stringContaining("sign in"),
      });
    }
    expect(warnSpy).toHaveBeenCalledTimes(6);
    for (const call of warnSpy.mock.calls) {
      expect(call[0]).toMatchObject({
        companyId: "company-1",
        connectionId: "conn-gws-1",
        service: expect.any(String),
        status: 401,
        errorCode: "oauth_challenge",
      });
    }
  });

  it("recovers all 6 Google Workspace services with a single coalesced forceRefresh when retry succeeds", async () => {
    const scopes = googleWorkspaceSelectedScopes({
      gmail: "read",
      drive: "read",
      calendar: "read",
    });
    const connection = makeGoogleWorkspaceConnection();
    const grant = makeGrant(scopes);

    let forceRefreshCalls = 0;
    const resolveCredentialHeaders = vi.fn(async (_conn, _actor, options?: { forceRefresh?: boolean }) => {
      if (options?.forceRefresh) {
        forceRefreshCalls += 1;
        return { Authorization: "Bearer fresh-token" };
      }
      return { Authorization: "Bearer stale-token" };
    });

    const requestRemoteHttpEndpoint = vi.fn(async (url: URL, init?: RequestInit) => {
      const authHeader = new Headers(init?.headers).get("authorization");
      if (authHeader !== "Bearer fresh-token") return unauthorizedResponse();
      // Reply with one reviewed read tool per service so the granted-scope
      // filter keeps it and the test can assert the published catalog.
      const readToolByHost: Record<string, string> = {
        gmailmcp: "search_threads",
        drivemcp: "search_files",
        docsmcp: "read_doc",
        sheetsmcp: "get_values",
        slidesmcp: "read_presentation",
        calendarmcp: "list_events",
        workspacemcp: "search_corpus",
      };
      const host = url.hostname.split(".")[0] ?? "svc";
      return okToolsResponse(readToolByHost[host] ?? `unknown_${host}`);
    });

    const discovery = createToolCatalogDiscovery({} as never, {
      now: () => new Date("2026-11-29T12:00:00Z"),
      audit: vi.fn(async () => undefined),
      secrets: {} as never,
      credentials: {
        vaultGrantForConnection: vi.fn(async () => grant),
        resolveCredentialHeaders,
        resolvedRemoteEndpoint: vi.fn(async () => "https://example.test/mcp"),
      } as never,
      vercel: {
        resolveVercelCredentialHeaders: vi.fn(),
        vercelGrantForConnection: vi.fn(),
      } as never,
      vercelConnect: null,
      setupPolicy: {
        assertConnectorConnectionSetupEnabled: vi.fn(async () => undefined),
      } as never,
      requestRemoteHttpEndpoint,
      resolveOAuthGrantSecret: vi.fn(),
      discoverOAuthEndpoints: vi.fn(async () => null),
      localTools: vi.fn(async () => []),
    });

    const tools = await discovery.remoteTools(connection);
    expect(forceRefreshCalls).toBe(1);
    const names = tools.map((tool) => tool.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names).toEqual(expect.arrayContaining([
      "gmail__search_threads",
      "drive__search_files",
      "calendar__list_events",
    ]));
    for (const name of names) expect(name).toMatch(/^[a-z]+__[a-z_]+$/);
    // 6 initial 401 probes + 6 retried 200 probes = 12 HTTP requests, 1 refresh total.
    expect(requestRemoteHttpEndpoint).toHaveBeenCalledTimes(12);
  });
});

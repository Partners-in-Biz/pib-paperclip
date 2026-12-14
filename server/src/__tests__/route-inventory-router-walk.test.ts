import { randomUUID } from "node:crypto";
import { METHODS } from "node:http";
import { eq } from "drizzle-orm";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { workflows } from "@paperclipai/db";
import { recoveryPostgresSupport } from "./helpers/recovery-postgres.js";
import { loadActualRoutes, normalizeExpressPath } from "./helpers/route-inventory.js";
import { installPartnersPlugin, seedHost, seedPartner } from "./helpers/partner-share-matrix-seed.js";
import { startRunnerApiTestServer } from "./helpers/runner-api-server.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createRemoteMcpRelayToken, registerRemoteMcpRelay } from "../services/native-runtime/remote-mcp-relay.js";

/**
 * Router walk (PAR-16450; plan PAR-16416 section 6 "Routes the scan cannot see", fact 24). The route
 * inventory is a regex scan of `routes/*.ts`; it cannot see `app.get(...)` in `app.ts`, `router.all(...)`,
 * paths built from constants, or a router mounted at a second prefix. This test walks the router stack of
 * the app `createApp` returns and fails on any registered path in neither the inventory nor WALK_SKIP.
 */

type Layer = {
  name: string;
  handle: ((...args: unknown[]) => unknown) & { stack?: Layer[] };
  route?: { path: unknown; methods: Record<string, boolean> };
  mountPath?: unknown;
};

// Express 5 layers do not keep the path they were mounted at: record it on each layer `use` adds.
// Installed at import, before `createApp` runs in `beforeAll`.
const routerPrototype = (express.Router as unknown as { prototype: { use: (...args: unknown[]) => unknown } }).prototype;
const originalUse = routerPrototype.use;
routerPrototype.use = function recordMountPath(this: { stack: Layer[] }, ...args: unknown[]) {
  let first = args[0];
  while (Array.isArray(first) && first.length) first = first[0];
  const mountPath = typeof first === "function" ? "/" : args[0];
  const before = this.stack.length;
  const result = originalUse.apply(this, args);
  for (const layer of this.stack.slice(before)) layer.mountPath = mountPath;
  return result;
};

const joinPath = (prefix: string, mount: string) =>
  (mount === "/" || mount === "" ? prefix : `${prefix}${mount}`.replace(/\/+/g, "/"));
// Express 5 `{*name}` (optional wildcard) reads as `{name}` in the inventory's notation.
const operationPath = (path: string) => normalizeExpressPath(path.replace(/\{\*(\w+)\}/g, "*$1"));

/** Routes (`METHOD /path`; `ALL` for every method), non-router mounts with a path, and path-less middleware. */
function walk(stack: Layer[], prefix = "") {
  const routes: string[] = [], mounts: string[] = [], middleware: string[] = [];
  for (const layer of stack) {
    if (layer.route) {
      const methods = Object.keys(layer.route.methods).filter((method) => method !== "_all");
      const names = layer.route.methods._all || methods.length >= METHODS.length ? ["ALL"] : methods.map((m) => m.toUpperCase());
      for (const path of [layer.route.path].flat()) {
        for (const name of names) routes.push(`${name} ${operationPath(joinPath(prefix, String(path)))}`);
      }
      continue;
    }
    for (const mount of [layer.mountPath ?? "/"].flat().map(String)) {
      if (Array.isArray(layer.handle.stack)) {
        const child = walk(layer.handle.stack, joinPath(prefix, mount));
        routes.push(...child.routes);
        mounts.push(...child.mounts);
        middleware.push(...child.middleware);
      } else if (mount !== "/") {
        mounts.push(`USE ${operationPath(joinPath(prefix, mount))}`);
      } else {
        middleware.push(`${prefix || "/"} ${layer.name}`);
      }
    }
  }
  return { routes, mounts, middleware };
}

/**
 * Mounted routes the inventory scan misses, each with the reason it is not in the matrix. `refusal` names
 * the hand-written refusal test below for a route that takes a company or task id, or an id that resolves
 * to one company.
 */
const WALK_SKIP: Array<{ match: RegExp; reason: string; refusal?: string }> = [
  { match: /^ALL \/api\/auth\/\{authPath\}$/,
    reason: "Better Auth catch-all (`app.all` in app.ts); sign-in and session routes outside the company gate (plan section 6)" },
  { match: /^GET \/api\/chat-github\/(manifest|cloud|identity)\/callback$/,
    reason: "direct `app.get` in app.ts: GitHub setup returns checked by a single-use state token; no company or task id" },
  { match: /^GET \/api\/tools\/oauth\/client-metadata$/,
    reason: "public OAuth client metadata document; its path is a constant the scan cannot read; no id" },
  { match: /^GET \/llms\//,
    reason: "`llmRoutes` is mounted at the app root as well as under /api; the /api copies are in the inventory; no company or task id" },
  { match: /^GET \/_plugins\/\{pluginId\}\/ui\/\{filePath\}$/,
    reason: "static plugin UI bundles at the app root (the inventory lists plugin-ui-static.ts under /api); takes a plugin id only" },
  { match: /^ALL \/api\/workflows\/\{id\}$/,
    reason: "`router.all` guard in front of GET/PATCH /api/workflows/{id} (both in the matrix); resolves the workflow's company",
    refusal: "the workflow guard refuses a partner on every method" },
  { match: /^GET \/mcp\/setup(\.md)?$/,
    reason: "public MCP setup page; reads no record (the `company` query is a hint echoed into the text)" },
  { match: /^ALL \/mcp\/(paperclip|runner)$/,
    reason: "public MCP endpoints (OAuth bearer); their tools take company and task ids in the JSON-RPC body",
    refusal: "the public MCP and file-ticket endpoints refuse partner credentials" },
  { match: /^(GET|PUT) \/mcp\/(runner\/)?files\/(download|upload)$/,
    reason: "MCP file transfers authorized by a single-use ticket bound to an MCP grant",
    refusal: "the public MCP and file-ticket endpoints refuse partner credentials" },
  { match: /^ALL \/mcp\/native-runs\/\{runId\}$/,
    reason: "remote MCP relay of a native run, mounted before /api; the run's relay token is its only credential; non-POST is 405",
    refusal: "the native-run MCP relay refuses partner credentials" },
];

/** Non-router middleware mounted at a path, beyond the inventory's `router.use("...")` mounts. */
const WALK_MOUNTS: Array<{ match: RegExp; reason: string }> = [
  { match: /^USE \/api\/plugins\/\{pluginId\}\/api$/,
    reason: "plugin API dispatch: one skip row (plan section 6); what a plugin exposes is its own isolation (N9)" },
  { match: /^USE \/api$/, reason: "API compression, and the API 404 fallback" },
  { match: /^USE \/api\/health$/, reason: "warm-standby health answer (cloud-warm-standby.ts); no id" },
  { match: /^USE \/api\/companies\/import$/, reason: "JSON parser and size floor in front of POST /api/companies/import" },
  { match: /^USE \/api\/chat-webhooks$/, reason: "webhook diagnostics and raw-body parser in front of the inventory's webhook routes" },
  { match: /^USE \/api\/plugins\/\{pluginId\}\/webhooks\/\{endpointKey\}$/, reason: "raw-body parser in front of the plugin webhook route" },
  { match: /^USE \/api\/muse\/v1(\/oauth)?$/, reason: "Muse body parsers (the inventory lists them under /api/api/muse/v1)" },
  { match: /^USE \/api\/(slack\/search|companies\/\{companyId\}\/slack)$/, reason: "chat-connector switch gate (slack-tools.ts); calls next()" },
  { match: /^USE \/api\/companies\/\{companyId\}\/observability$/, reason: "company access gate (agent-observability.ts); calls next()" },
  { match: /^USE \/api\/(companies\/\{companyId\}\/)?workspace-preferences\/me$/, reason: "board-user gate (workspace-preferences.ts); calls next()" },
  { match: /^USE \/api\/(mcp|dot-mcp)$/, reason: "no-store header and OAuth error handler for the inventory's /api/mcp and /api/dot-mcp routes" },
  { match: /^USE \/(\.well-known\/oauth-[a-z-]+|mcp\/(runner\/)?oauth)(\/|$)/,
    reason: "public MCP OAuth gates (switch check, no-store headers, rate limit, form parser); call next()" },
  { match: /^USE \/mcp\/(paperclip|runner)$/, reason: "no-store headers and the public MCP switch check in front of the MCP endpoint; call next()" },
  { match: /^USE \/mcp\/(runner\/)?files$/, reason: "error handler of the file-ticket routes" },
];

/**
 * Path-less middleware (`prefix name`), sorted. One that answers a path by hand is invisible to this walk,
 * so a new row must be read: if it serves a path, that path goes into the inventory or WALK_SKIP.
 */
const PATHLESS_MIDDLEWARE = [
  ...Array<string>(9).fill("/ <anonymous>"), "/ databaseOperationMiddleware", "/ errorHandler", "/ idleAdmissionMiddleware",
  "/ oauthErrors", "/ oauthErrors", "/ result", "/ skillAccessRequestContext", ...Array<string>(4).fill("/api <anonymous>"),
  "/api agentmailErrorHandler", "/api memberRestrictionRoutes", "/api skillAccessRequestContext", "/api skillAccessRequestContext",
  // Canvas guest routes (PAR-19799): the no-store header in front of /api/canvas-guest; calls next().
  "/api/canvas-guest <anonymous>",
  "/api/customer-success/v1 <anonymous>", "/api/customer-success/v1 <anonymous>",
];

const REFUSED = new Set([401, 403, 404]);
const inventory = loadActualRoutes();
const known = new Set([...inventory.routes, ...inventory.excludedRoutes]);

(recoveryPostgresSupport.supported ? describe : describe.skip)("route inventory router walk (PAR-16450)", () => {
  let server: Awaited<ReturnType<typeof startRunnerApiTestServer>>;
  let walked: ReturnType<typeof walk>;

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", `walk-${randomUUID()}`);
    // A loopback public URL also mounts the public MCP, Dot and Grok routes, so the walk sees them.
    vi.stubEnv("PAPERCLIP_PUBLIC_URL", "http://127.0.0.1");
    server = await startRunnerApiTestServer({ humanSessions: true });
    walked = walk((server.app as unknown as { router: { stack: Layer[] } }).router.stack);
  }, 300_000);

  afterAll(async () => {
    await server?.close();
    vi.unstubAllEnvs();
  }, 120_000);

  it("every mounted route is in the inventory or on the skip-list", () => {
    expect(walked.routes.length).toBeGreaterThan(known.size / 2);
    const unlisted = [...new Set(walked.routes)]
      .filter((operation) => !known.has(operation) && !WALK_SKIP.some((row) => row.match.test(operation)));
    expect(unlisted.sort()).toEqual([]);
  });

  it("every skip and mount row still matches something the inventory misses", () => {
    const missed = [...new Set(walked.routes)].filter((operation) => !known.has(operation));
    expect(WALK_SKIP.filter((row) => !missed.some((operation) => row.match.test(operation))).map((row) => String(row.match)))
      .toEqual([]);
    expect(WALK_MOUNTS.filter((row) => !walked.mounts.some((mount) => row.match.test(mount))).map((row) => String(row.match)))
      .toEqual([]);
  });

  it("every non-router mount is in the inventory or on the mount list", () => {
    const unlisted = [...new Set(walked.mounts)].filter((mount) => !inventory.mounts.has(mount)
      && !WALK_MOUNTS.some((row) => row.match.test(mount)));
    expect(unlisted.sort()).toEqual([]);
  });

  it("path-less middleware is the reviewed list", () => {
    expect([...walked.middleware].sort()).toEqual(PATHLESS_MIDDLEWARE);
  });

  it("every skip row whose path takes a company-bound id names a refusal test", () => {
    const companyBound = /\\\{(id|companyId|issueId|taskId|runId|projectId|agentId|publicId)\\\}/;
    expect(WALK_SKIP.filter((row) => companyBound.test(row.match.source) && !row.refusal).map((row) => String(row.match)))
      .toEqual([]);
  });

  describe("hand-written refusal tests for skipped routes", () => {
    let partner: Awaited<ReturnType<typeof seedPartner>>;
    let host: Awaited<ReturnType<typeof seedHost>>;
    let previous: Record<"enableCases" | "enablePublicMcp" | "enableOpenAiDot", boolean>;

    beforeAll(async () => {
      const { namespace } = await installPartnersPlugin(server.db);
      partner = await seedPartner(server.db, { origin: server.apiUrl, humanSession: server.humanSession });
      host = await seedHost(server.db, { namespace, partnerId: partner.partnerId, partnerUser: partner.partnerUser });
      const settings = instanceSettingsService(server.db);
      const { enableCases, enablePublicMcp, enableOpenAiDot } = await settings.getExperimental();
      previous = { enableCases, enablePublicMcp, enableOpenAiDot };
      // On, so each refusal below is the route's own check and not a feature switch.
      await settings.updateExperimental({ enableCases: true, enablePublicMcp: true, enableOpenAiDot: true });
    }, 120_000);

    afterAll(async () => {
      await instanceSettingsService(server.db).updateExperimental(previous);
    });

    /** Positive control: each partner credential reads its own company. */
    async function expectCredentialsWork() {
      const statuses = await Promise.all(partner.credentials.map(async (credential) =>
        `${credential.name}: ${(await fetch(`${server.apiUrl}/api/companies/${partner.partnerId}`, { headers: credential.headers })).status}`));
      expect(statuses).toEqual(partner.credentials.map((credential) => `${credential.name}: 200`));
    }

    it("the workflow guard refuses a partner on every method", async () => {
      await expectCredentialsWork();
      const marker = `walk-workflow-${randomUUID().slice(0, 8)}`;
      const [hostWorkflow] = await server.db.insert(workflows).values({ companyId: host.hostId, name: marker, prompt: marker }).returning();
      const [ownWorkflow] = await server.db.insert(workflows).values({ companyId: partner.partnerId, name: "own", prompt: "own" }).returning();
      const answers: string[] = [];
      for (const credential of partner.credentials) {
        // Control: the guard lets the partner person through to its own workflow, so a refusal below is the company check.
        if (credential.name === "session person") {
          const own = await fetch(`${server.apiUrl}/api/workflows/${ownWorkflow!.id}`, { headers: credential.headers });
          if (own.status !== 200) answers.push(`own workflow as ${credential.name}: ${own.status}`);
        }
        for (const method of ["GET", "PATCH", "PUT", "POST", "DELETE"]) {
          const response = await fetch(`${server.apiUrl}/api/workflows/${hostWorkflow!.id}`, { method,
            headers: { ...credential.headers, "content-type": "application/json" },
            body: method === "GET" ? undefined : JSON.stringify({ name: "walk", prompt: "walk" }) });
          const text = await response.text();
          if (!REFUSED.has(response.status) || text.includes(marker)) answers.push(`${method} as ${credential.name}: ${response.status}`);
        }
      }
      expect(answers).toEqual([]);
      const [stored] = await server.db.select().from(workflows).where(eq(workflows.id, hostWorkflow!.id));
      expect(stored).toMatchObject({ name: marker, prompt: marker });
    }, 120_000);

    it("the public MCP and file-ticket endpoints refuse partner credentials", async () => {
      await expectCredentialsWork();
      const args = { companyId: host.hostId, issueId: host.hostIds.issue, projectId: host.hostIds.project };
      const calls: Array<[string, string, string | undefined]> = [
        ...["/mcp/paperclip", "/mcp/runner"].map((path): [string, string, string] => ["POST", path,
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_issue", arguments: args } })]),
        ...["/mcp/files", "/mcp/runner/files"].flatMap((prefix): Array<[string, string, string | undefined]> => [
          ["GET", `${prefix}/download?ticket=${randomUUID()}`, undefined],
          ["PUT", `${prefix}/upload?ticket=${randomUUID()}`, JSON.stringify(args)]]),
      ];
      const answers: string[] = [];
      for (const credential of partner.credentials) {
        for (const [method, path, body] of calls) {
          const response = await fetch(`${server.apiUrl}${path}`, { method, body,
            headers: { ...credential.headers, "content-type": "application/json", accept: "application/json, text/event-stream" } });
          const text = await response.text();
          if (!REFUSED.has(response.status) || host.markers.some((marker) => text.includes(marker))) {
            answers.push(`${method} ${path.split("?")[0]} as ${credential.name}: ${response.status}`);
          }
        }
      }
      expect(answers).toEqual([]);
    }, 120_000);

    it("the native-run MCP relay refuses partner credentials", async () => {
      await expectCredentialsWork();
      let authorized = 0;
      const release = registerRemoteMcpRelay({ runId: host.hostIds.run!, socketPath: "/nonexistent/walk.sock",
        token: createRemoteMcpRelayToken(), expiresAt: Date.now() + 60_000,
        authorized: async () => {
          authorized += 1;
          return true;
        } });
      try {
        const answers: string[] = [];
        for (const credential of partner.credentials) {
          const response = await fetch(`${server.apiUrl}/mcp/native-runs/${host.hostIds.run}`, { method: "POST",
            headers: { ...credential.headers, "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
          const text = await response.text();
          if (!REFUSED.has(response.status) || host.markers.some((marker) => text.includes(marker))) {
            answers.push(`POST as ${credential.name}: ${response.status}`);
          }
          const other = await fetch(`${server.apiUrl}/mcp/native-runs/${host.hostIds.run}`, { headers: credential.headers });
          if (other.status !== 405 || host.markers.some((marker) => text.includes(marker))) answers.push(`GET as ${credential.name}: ${other.status}`);
        }
        expect({ answers, authorized }).toEqual({ answers: [], authorized: 0 });
      } finally {
        release();
      }
    }, 120_000);
  });
});

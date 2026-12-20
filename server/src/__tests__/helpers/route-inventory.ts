import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MUSE_PUBLIC_ROUTES } from "@paperclipai/shared";
import { COMPANY_IMPORT_TRANSFERS_ROUTE_PATH } from "@paperclipai/shared/company-import-transfer";
import { mcpDiscoveryDocuments } from "../../services/public-mcp/discovery.js";

/**
 * Route inventory shared by the OpenAPI coverage test and the partner-share cross-tenant matrix
 * (PAR-16430). Moved unchanged out of `openapi-routes.test.ts`.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROUTES_DIR = path.resolve(__dirname, "../../routes");

export const apiPrefixes: Record<string, string> = {
  "cases.ts": "/api",
  "case-handoffs.ts": "/api",
  "workflows.ts": "/api",
  "smoke-lab.ts": "/api",
  "access.ts": "/api",
  "activity.ts": "/api",
  "adapters.ts": "/api",
  "agents.ts": "/api",
  "agent-project-access.ts": "/api",
  "agent-commentary.ts": "/api",
  "agent-chat-messages.ts": "/api",
  "agent-avatars.ts": "/api",
  "agent-profile-avatar.ts": "/api",
  "announcements.ts": "/api",
  "ai-connections.ts": "/api",
  "decision-models.ts": "/api",
  "agent-observability.ts": "/api",
  "fast-responses.ts": "/api",
  "prompt-injection-prevention.ts": "/api",
  "attention.ts": "/api",
  "approvals.ts": "/api",
  "assets.ts": "/api",
  "auth.ts": "/api/auth",
  "board-chat.ts": "/api",
  "browser-use.ts": "/api",
  "built-in-agents.ts": "/api",
  "chat-channels.ts": "/api",
  "slack-tools.ts": "/api",
  "email.ts": "/api",
  "cloud.ts": "/api/cloud",
  "customer-success.ts": "/api/customer-success/v1",
  "companies.ts": "/api/companies",
  "company-skills.ts": "/api",
  "company-skill-policy.ts": "/api",
  "connection-intents.ts": "/api",
  "connection-event-wake.ts": "/",
  "ephemeral-enrollment.ts": "/api",
  "costs.ts": "/api",
  "dashboard.ts": "/api",
  "dot-runner.ts": "/api",
  "muse.ts": "/api",
  "muse-qualification.ts": "/api",
  "grok-bot.ts": "/api",
  "decision-queues.ts": "/api",
  "decisions.ts": "/api",
  "decision-training.ts": "/api",
  "environments.ts": "/api",
  "execution-workspaces.ts": "/api",
  "task-workspaces.ts": "/api",
  "file-resources.ts": "/api",
  "folders.ts": "/api",
  "goals.ts": "/api",
  "health.ts": "/api/health",
  "ready.ts": "/api/ready",
  "liveness.ts": "/api/liveness",
  "inbox-agent-policy.ts": "/api",
  "inbox-dismissals.ts": "/api",
  "instance-database-backups.ts": "/api",
  "instance-settings.ts": "/api",
  "issues.ts": "/api",
  "issue-access-take-over.ts": "/api",
  "issue-tree-control.ts": "/api",
  "llms.ts": "/api",
  "managed-agent-profiles.ts": "/api",
  "onboarding-seed.ts": "/api",
  "openapi.ts": "/api",
  "partner-shares.ts": "/api",
  "partner-shared-project-reads.ts": "/api",
  "partner-shared-project-writes.ts": "/api",
  "issue-external-visibility.ts": "/api",
  "partner-input.ts": "/api",
  "plugin-ui-static.ts": "/api",
  "plugins.ts": "/api",
  "personal-notes.ts": "/api",
  "planning-canvases.ts": "/api",
  "planning-canvas-sharing.ts": "/api",
  "planning-canvas-comments.ts": "/api",
  "planning-canvas-chat.ts": "/api",
  "planning-canvas-flows.ts": "/api",
  "planning-canvas-engage.ts": "/api",
  "planning-canvas-sources.ts": "/api",
  "planning-canvas-links.ts": "/api",
  "planning-canvas-blueprints.ts": "/api",
  "planning-canvas-unfurl.ts": "/api",
  "planning-canvas-files.ts": "/api",
  "planning-canvas-sessions.ts": "/api",
  // Mounted in app.ts before actorMiddleware; guest Bearer token only (see openapi-routes.test.ts).
  "planning-canvas-guest.ts": "/api/canvas-guest",
  "planning-canvas-templates.ts": "/api",
  "planning-canvas-sidekicks.ts": "/api",
  "planning-canvas-theme.ts": "/api",
  "projects.ts": "/api",
  "primary-agent.ts": "/api",
  "public-mcp.ts": "/api",
  "project-tools.ts": "/api",
  "resource-memberships.ts": "/api",
  "remote-agent-profiles.ts": "/api",
  "routines.ts": "/api",
  "secrets.ts": "/api",
  "sidebar-badges.ts": "/api",
  "sidebar-preferences.ts": "/api",
  "summary-slots.ts": "/api",
  "status-cards.ts": "/api",
  "teams-catalog.ts": "/api",
  "tool-access.ts": "/api",
  "voice-sessions.ts": "/api",
  "tool-gateway.ts": "/api",
  "user-profiles.ts": "/api",
  "workspace-preferences.ts": "/api",
};

const ROUTE_LITERAL_PATTERN =
  /router\.(get|head|post|put|patch|delete)\(\s*["'`]([^"'`]+)["'`]/g;
const ROUTE_ARRAY_PATTERN = /router\.(get|head|post|put|patch|delete)\(\s*\[([^\]]+)\]/g;
const ROUTER_METHOD_PATTERN = /router\.(get|head|post|put|patch|delete)\(/;

// Route files may compose paths from shared path constants inside template
// literals; substitute the constants' values before normalizing.
const routePathConstantSubstitutions: Record<string, string> = {
  "${COMPANY_IMPORT_TRANSFERS_ROUTE_PATH}": COMPANY_IMPORT_TRANSFERS_ROUTE_PATH,
};

export function normalizeExpressPath(routePath: string) {
  let substituted = routePath;
  for (const [placeholder, value] of Object.entries(
    routePathConstantSubstitutions,
  )) {
    substituted = substituted.split(placeholder).join(value);
  }
  return substituted
    .replace(/\*([A-Za-z0-9_]+)/g, "{$1}")
    .replace(/:([A-Za-z0-9_]+)/g, "{$1}")
    .replace(/\/+/g, "/");
}

function resolveMountedPath(file: string, prefix: string, routePath: string) {
  if (file === "connection-event-wake.ts") return routePath;
  if (file === "public-mcp.ts" && (routePath.startsWith("/mcp/oauth/") || routePath.startsWith("/.well-known/"))) return routePath;
  if (
    (file === "chat-channels.ts" || file === "email.ts") &&
    routePath.startsWith("/api/chat-webhooks/")
  ) {
    return routePath;
  }
  if (file === "voice-sessions.ts" && routePath.startsWith("/api/voice-webhooks/")) return routePath;
  if (file === "tool-gateway.ts" && routePath.startsWith("/mcp/gateways/")) {
    return routePath;
  }
  if (
    file === "connection-intents.ts" &&
    (routePath.startsWith("/mcp/") || routePath.startsWith("/runtime-tools/"))
  ) {
    return routePath;
  }
  if ((file === "companies.ts" || file === "health.ts" || file === "liveness.ts" || file === "ready.ts") && routePath === "/") {
    return prefix;
  }
  if (file === "companies.ts" || file === "health.ts") {
    return `${prefix}${routePath}`;
  }
  if (file === "auth.ts") {
    return `${prefix}${routePath === "/" ? "" : routePath}`;
  }
  return `${prefix}${routePath}`;
}

/** Source from one route registration up to the next one: the handler, for the member-restriction scan. */
function handlerSource(source: string, index: number) {
  const next = source.slice(index + 1).search(/\brouter\.(get|head|post|put|patch|delete|use)\(/);
  return source.slice(index, next < 0 ? undefined : index + 1 + next);
}

/**
 * Every `router.<method>(...)` registration in `server/src/routes/*.ts`, by regex scan with the
 * mount prefix of each file. It does not walk the mounted router. `fileExclusions` and
 * `operationExclusions` move matching files or operations out of `routes` (into `excludedRoutes`
 * for operations), as the OpenAPI coverage test needs.
 */
export function loadActualRoutes(options: {
  fileExclusions?: ReadonlySet<string>;
  operationExclusions?: ReadonlySet<string>;
} = {}) {
  const fileExclusions = options.fileExclusions ?? new Set<string>();
  const operationExclusions = options.operationExclusions ?? new Set<string>();
  const routes = new Set<string>();
  const excludedRoutes = new Set<string>();
  const mounts = new Set<string>();
  const handlerSources = new Map<string, string>();
  // Where each operation is first registered, and how often, for the `shadows` check of the route table scan.
  const positions = new Map<string, { file: string; index: number }>();
  const registrations = new Map<string, number>();
  const position = (operation: string, file: string, index: number | undefined) => {
    if (!positions.has(operation)) positions.set(operation, { file, index: index ?? 0 });
    registrations.set(operation, (registrations.get(operation) ?? 0) + 1);
  };
  const unknownRouteFiles: string[] = [];

  for (const file of fs
    .readdirSync(ROUTES_DIR)
    .filter((entry) => entry.endsWith(".ts"))) {
    if (fileExclusions.has(file)) continue;
    const prefix = apiPrefixes[file];
    const source = fs.readFileSync(path.join(ROUTES_DIR, file), "utf8");
    if (!prefix) {
      if (ROUTER_METHOD_PATTERN.test(source)) {
        unknownRouteFiles.push(file);
      }
      continue;
    }

    for (const match of source.matchAll(ROUTE_LITERAL_PATTERN)) {
      const method = match[1].toUpperCase();
      const routePath = match[2];
      const operation = `${method} ${normalizeExpressPath(resolveMountedPath(file, prefix, routePath))}`;
      handlerSources.set(operation, handlerSource(source, match.index ?? 0));
      position(operation, file, match.index);
      if (operationExclusions.has(operation)) {
        excludedRoutes.add(operation);
      } else {
        routes.add(operation);
      }
    }

    for (const match of source.matchAll(ROUTE_ARRAY_PATTERN)) {
      for (const literal of match[2].matchAll(/["'`]([^"'`]+)["'`]/g)) {
        const operation = `${match[1].toUpperCase()} ${normalizeExpressPath(resolveMountedPath(file, prefix, literal[1]))}`;
        handlerSources.set(operation, handlerSource(source, match.index ?? 0));
        // Each literal of an array gets its own offset (`match[0]` ends with `match[2]` and "]").
        const literalIndex = (match.index ?? 0) + match[0].length - match[2].length - 1 + (literal.index ?? 0);
        position(operation, file, literalIndex);
        if (operationExclusions.has(operation)) excludedRoutes.add(operation);
        else routes.add(operation);
      }
    }

    // Mounts (`router.use("/plugins/:pluginId/api")`), for `USE` rows of the route table.
    for (const match of source.matchAll(/router\.use\(\s*["'`]([^"'`]+)["'`]/g)) {
      const operation = `USE ${normalizeExpressPath(resolveMountedPath(file, prefix, match[1]))}`;
      mounts.add(operation);
      handlerSources.set(operation, handlerSource(source, match.index ?? 0));
      position(operation, file, match.index);
    }

    if (file === "public-mcp.ts") {
      // The shared gateway mounts these protocol paths for each OAuth resource.
      if (source.includes("mcpDiscoveryDocuments({") && source.includes("router.get(entry.path,")) {
        for (const entry of mcpDiscoveryDocuments({ origin: "https://example.test",
          authorizationOrigin: "https://example.test", profiles: ["personal-mcp", "dot-mcp"] })) {
          const operation = `GET ${entry.path}`;
          if (operationExclusions.has(operation)) excludedRoutes.add(operation);
          else routes.add(operation);
        }
      }
      for (const match of source.matchAll(/router\.(get|post)\(oauthPath \+ "([^"]+)"/g)) {
        for (const oauthPath of ["/mcp/oauth", "/mcp/runner/oauth"]) {
          const operation = `${match[1].toUpperCase()} ${oauthPath}${match[2]}`;
          if (operationExclusions.has(operation)) excludedRoutes.add(operation);
          else routes.add(operation);
        }
      }
    }
    const variablePaths = file === "dot-runner.ts" ? ["path", "invitePath"]
      : file === "grok-bot.ts" ? ["path"]
      : file === "muse.ts" ? ["path", "invite"]
      : file === "muse-qualification.ts" ? ["path"] : [];
    for (const name of variablePaths) {
      const basePath = new RegExp(`\\b${name}\\s*=\\s*"([^"]+)"`).exec(source)?.[1];
      if (!basePath) throw new Error(`${file} ${name} route prefix is missing`);
      const methods = new RegExp(`router\\.(get|post|put|delete)\\(\\s*${name}(?:\\s*\\+\\s*"([^"]+)")?\\s*,`, "g");
      for (const match of source.matchAll(methods)) {
        routes.add(`${match[1].toUpperCase()} ${normalizeExpressPath(prefix + basePath + (match[2] ?? ""))}`);
      }
    }
    if (file === "muse.ts" && /for\s*\(const route of MUSE_PUBLIC_ROUTES\)/.test(source)) {
      for (const route of MUSE_PUBLIC_ROUTES) excludedRoutes.add(`${route.method} ${route.path}`);
    }

    if (
      file === "companies.ts" &&
      source.includes("router.post(COMPANY_IMPORT_ROUTE_PATH")
    ) {
      routes.add("POST /api/companies/import");
    }
    if (
      file === "companies.ts" &&
      source.includes("router.post(COMPANY_IMPORT_TRANSFERS_ROUTE_PATH")
    ) {
      routes.add(`POST /api/companies${COMPANY_IMPORT_TRANSFERS_ROUTE_PATH}`);
    }
  }

  return {
    routes,
    excludedRoutes,
    mounts,
    handlerSources,
    positions,
    registrations,
    unknownRouteFiles: unknownRouteFiles.sort(),
  };
}

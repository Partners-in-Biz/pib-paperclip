import { eq } from "drizzle-orm";
import { companies, type Db } from "@paperclipai/db";
import {
  HOST_AI_LOGIN_NOT_ALLOWED_CODE,
  HOST_AI_LOGIN_POLICY_UNAVAILABLE_CODE,
  HOST_COMMANDS_NOT_ALLOWED_CODE,
  type AiConnectionBinding,
} from "@paperclipai/shared";
import { forbidden, HttpError } from "../errors.js";
import { httpAdapterPrivateEndpointAllowlist } from "../adapters/http/remote-fetch.js";
import { isAdapterProviderInheritedEnvKey } from "@paperclipai/adapter-utils/server-utils";

/**
 * Per-organization guardrail for host AI sign-ins and host-executed commands
 * (PAR-16382 / PAR-16383 Plan rev 2).
 *
 * Existing organizations default to `host_ai_login_allowed = true`. Organizations
 * created via a per-member `company_creator` grant start with
 * `host_ai_login_allowed = false`. Every read fails closed: a missing company
 * row or database error throws 503 `host_ai_login_policy_unavailable`.
 */

export const HOST_AI_LOGIN_FORBIDDEN_MESSAGE =
  "This organization cannot use the server's own AI sign-in. Connect your own API key for this agent.";
export const HOST_AI_LOGIN_POLICY_UNAVAILABLE_MESSAGE =
  "Could not verify organization AI sign-in policy.";
export const HOST_COMMANDS_FORBIDDEN_MESSAGE =
  "This organization cannot run its own commands on this server.";

/**
 * Local adapters that support a Paperclip-managed AI connection binding
 * (isolated temporary HOME and managed credentials). Explicitly excludes
 * `hermes_local`, `process`, `hermes_gateway`, `openclaw_gateway`,
 * `cursor_cloud`, and unknown/plugin adapter types.
 */
export const LOCAL_MANAGED_AI_ADAPTER_TYPES: ReadonlySet<string> = new Set([
  "claude_local",
  "codex_local",
  "cursor",
  "gemini_local",
  "grok_local",
  "kimi_local",
  "opencode_local",
  "pi_local",
  "paperclip_runner",
  "antigravity_runtime",
]);

export class HostAiLoginPolicyUnavailableError extends HttpError {
  constructor(message = HOST_AI_LOGIN_POLICY_UNAVAILABLE_MESSAGE, cause?: unknown) {
    super(503, message, { code: HOST_AI_LOGIN_POLICY_UNAVAILABLE_CODE });
    this.name = "HostAiLoginPolicyUnavailableError";
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

export function isHostAiLoginPolicyUnavailableError(
  error: unknown,
): error is HostAiLoginPolicyUnavailableError {
  return (
    error instanceof HostAiLoginPolicyUnavailableError ||
    (error instanceof HttpError &&
      typeof error.details === "object" &&
      error.details !== null &&
      (error.details as { code?: unknown }).code === HOST_AI_LOGIN_POLICY_UNAVAILABLE_CODE)
  );
}

/**
 * Read `companies.host_ai_login_allowed` failing closed on missing row or DB error.
 */
export async function companyMayUseHostAiLogin(
  db: Pick<Db, "select">,
  companyId: string,
): Promise<boolean> {
  if (!companyId || typeof companyId !== "string") {
    throw new HostAiLoginPolicyUnavailableError();
  }
  let row: { hostAiLoginAllowed: unknown } | null = null;
  try {
    row = await db
      .select({ hostAiLoginAllowed: companies.hostAiLoginAllowed })
      .from(companies)
      .where(eq(companies.id, companyId))
      .then((rows) => rows[0] ?? null);
  } catch (error) {
    throw new HostAiLoginPolicyUnavailableError(
      HOST_AI_LOGIN_POLICY_UNAVAILABLE_MESSAGE,
      error,
    );
  }
  if (!row || typeof row.hostAiLoginAllowed !== "boolean") {
    throw new HostAiLoginPolicyUnavailableError();
  }
  return row.hostAiLoginAllowed;
}

/**
 * Assert that a company may execute arbitrary host commands (workspace
 * provision/teardown/cleanup commands, workspace runtime services/jobs, and
 * local stdio MCP command templates).
 */
export async function assertCompanyAllowsHostCommands(
  db: Pick<Db, "select">,
  companyId: string,
): Promise<void> {
  const allowed = await companyMayUseHostAiLogin(db, companyId);
  if (!allowed) {
    throw forbidden(HOST_COMMANDS_FORBIDDEN_MESSAGE, {
      code: HOST_COMMANDS_NOT_ALLOWED_CODE,
    });
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * True when a literal host string refers to loopback / unspecified local address
 * (including trailing-dot forms, bracketed IPv6, IPv4-mapped IPv6, and 127.0.0.0/8).
 */
export function isLoopbackLiteralHost(rawHost: unknown): boolean {
  const host = asNonEmptyString(rawHost);
  if (!host) return true;
  let normalized = host.toLowerCase();
  // Strip optional user@ prefix and :port suffix for non-bracketed or bracketed hosts.
  const atIdx = normalized.lastIndexOf("@");
  if (atIdx >= 0) normalized = normalized.slice(atIdx + 1);
  if (normalized.startsWith("[")) {
    const endBracket = normalized.indexOf("]");
    if (endBracket > 0) normalized = normalized.slice(1, endBracket);
  } else if (normalized.indexOf(":") === normalized.lastIndexOf(":") && normalized.includes(":")) {
    normalized = normalized.slice(0, normalized.indexOf(":"));
  }
  while (normalized.endsWith(".")) {
    normalized = normalized.slice(0, -1);
  }
  if (!normalized) return true;
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1" ||
    normalized === "::" ||
    normalized === "0.0.0.0"
  ) {
    return true;
  }
  if (/^127(?:\.\d{1,3}){3}$/.test(normalized)) return true;
  if (/^::ffff:127(?:\.\d{1,3}){3}$/.test(normalized)) return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(normalized)) return true;
  if (normalized === "::ffff:0.0.0.0") return true;
  return false;
}

/**
 * True when an SSH environment config carries its own explicit private key
 * (inline or company secret reference) AND targets a non-loopback host.
 * Without its own key, `ssh` falls back to `~paperclip/.ssh/config` and host keys.
 */
export function isSshEnvironmentRemoteAndKeyed(config: unknown): boolean {
  const rec = asRecord(config);
  const hasOwnKey =
    Boolean(asNonEmptyString(rec.privateKey)) ||
    Boolean(asNonEmptyString(rec.privateKeySecretRef)) ||
    Boolean(
      typeof rec.privateKeySecretRef === "object" &&
        rec.privateKeySecretRef !== null &&
        asNonEmptyString((rec.privateKeySecretRef as Record<string, unknown>).secretId),
    );
  if (!hasOwnKey) return false;
  const host = asNonEmptyString(rec.host) ?? asNonEmptyString(rec.hostname);
  if (!host || isLoopbackLiteralHost(host)) return false;
  return true;
}

export interface HostAiLoginClassifierInput {
  adapterType: string;
  aiBinding?: Pick<AiConnectionBinding, "provider" | "method" | "mode"> | Record<string, unknown> | null;
  homeMode?: string | null;
  environment?: {
    driver?: string | null;
    config?: unknown;
  } | null;
  adapterConfig?: Record<string, unknown> | null;
  privateEndpointAllowlist?: ReadonlySet<string>;
}

/**
 * Pure classifier (PAR-16383 Plan rev 2, section 5.2).
 *
 * Returns `false` (permitted in a `host_ai_login_allowed = false` organization)
 * ONLY in these three cases:
 *   1. A local adapter that supports managed AI connections, WITH a resolved
 *      managed AI binding, and NOT `paperclip_runner` with `homeMode: "preconfigured"`.
 *   2. The `http` adapter whose URL is a valid http(s) URL whose origin is NOT
 *      on `PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST` (so
 *      `guardedRemoteHttpFetch` enforces connect-time SSRF protection).
 *   3. Any adapter running in a remote environment (`driver: "sandbox"`,
 *      `driver: "plugin"`, or `driver: "ssh"` with its own private key and a
 *      non-loopback literal host).
 *
 * Everything else returns `true` (uses host AI login / host execution -> refused).
 */
export function usesHostAiLogin(input: HostAiLoginClassifierInput): boolean {
  const adapterType = typeof input.adapterType === "string" ? input.adapterType.trim() : "";
  if (!adapterType) return true;

  // Case 3: remote environment (sandbox, plugin, or keyed non-loopback ssh).
  const driver = typeof input.environment?.driver === "string" ? input.environment.driver : null;
  if (driver === "sandbox" || driver === "plugin") {
    return false;
  }
  if (driver === "ssh") {
    return !isSshEnvironmentRemoteAndKeyed(input.environment?.config);
  }
  // Unknown non-local driver fails closed.
  if (driver !== null && driver !== "local") {
    return true;
  }

  // Case 2: http adapter without private-endpoint allowlist bypass.
  if (adapterType === "http") {
    const urlStr = asNonEmptyString(input.adapterConfig?.url);
    if (!urlStr) return true;
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      return true;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
    const allowlist = input.privateEndpointAllowlist ?? httpAdapterPrivateEndpointAllowlist();
    if (allowlist.has(parsed.origin.toLowerCase())) return true;
    return false;
  }

  // Case 1: local adapter with a resolved managed AI binding (and not preconfigured Runner home).
  if (!LOCAL_MANAGED_AI_ADAPTER_TYPES.has(adapterType)) {
    return true;
  }
  if (adapterType === "paperclip_runner" && input.homeMode === "preconfigured") {
    return true;
  }
  const binding = input.aiBinding;
  if (!binding || typeof binding !== "object") {
    return true;
  }
  const bindingRec = binding as Record<string, unknown>;
  // Accept either a standard AiConnectionBinding ({ provider, method, mode })
  // or a router binding ({ mode: "router", connectionId }).
  const hasValidBinding =
    bindingRec.mode === "router"
      ? Boolean(asNonEmptyString(bindingRec.connectionId))
      : Boolean(asNonEmptyString(bindingRec.provider) && asNonEmptyString(bindingRec.method));
  return !hasValidBinding;
}

/**
 * Extract the AI binding stored in an agent's `runtimeConfig.aiConnection`
 * for write-time route validation.
 */
export function readStoredAiBinding(runtimeConfig: unknown): Record<string, unknown> | null {
  const rec = asRecord(runtimeConfig);
  const aiConnection = rec.aiConnection;
  if (typeof aiConnection === "object" && aiConnection !== null && !Array.isArray(aiConnection)) {
    return aiConnection as Record<string, unknown>;
  }
  return null;
}

/**
 * Assert at write time (agent create/hire/update/rollback/setup-finish) that
 * the resulting agent configuration is allowed under the company's host AI
 * login policy.
 */
export async function assertAgentConfigAllowedForCompany(
  db: Pick<Db, "select">,
  companyId: string,
  input: HostAiLoginClassifierInput,
): Promise<void> {
  const allowed = await companyMayUseHostAiLogin(db, companyId);
  if (allowed) return;
  if (usesHostAiLogin(input)) {
    throw forbidden(HOST_AI_LOGIN_FORBIDDEN_MESSAGE, {
      code: HOST_AI_LOGIN_NOT_ALLOWED_CODE,
    });
  }
}

/**
 * Build blanking entries for every provider-inherited env key currently present
 * on `hostEnv` (plus GH_TOKEN / GITHUB_TOKEN / SSH_AUTH_SOCK), so a local child
 * of a not-allowed company cannot inherit any provider variable from the server
 * process even when an adapter package calls `agentInheritedEnv()` directly.
 */
export function buildHostProviderEnvBlanks(
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const blanks: Record<string, string> = {
    GH_TOKEN: "",
    GITHUB_TOKEN: "",
    SSH_AUTH_SOCK: "",
  };
  for (const key of Object.keys(hostEnv)) {
    if (isAdapterProviderInheritedEnvKey(key)) {
      blanks[key] = "";
    }
  }
  return blanks;
}

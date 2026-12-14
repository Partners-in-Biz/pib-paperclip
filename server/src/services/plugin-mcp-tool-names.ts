import { createHash } from "node:crypto";

/**
 * Maximum MCP tool-name length exposed by `POST /api/mcp/plugin-tools`.
 * Pairs with the adapter's 14-char `pcp-p-<runId8>` server name so the
 * combined `mcp_pcp-p-<runId8>_<toolName>` identifier (19 + 45 = 64) always
 * satisfies `agy`'s `^[a-zA-Z0-9_-]{1,64}$` tool-name validator.
 */
export const MAX_MCP_TOOL_NAME_LEN = 45;

export const MCP_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,45}$/;

export interface McpPluginToolNameMap {
  canonicalToMcp: Map<string, string>;
  mcpToCanonical: Map<string, string>;
}

const PARTNERS_IN_BIZ_PREFIX = "partnersinbiz.";
const TRUNCATED_PREFIX_LEN = 36;
const HASH_SUFFIX_LEN = 8;

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function sha256Prefix(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, HASH_SUFFIX_LEN);
}

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function buildBaseCandidate(canonical: string): string {
  const colonIndex = canonical.indexOf(":");
  const pluginKey = colonIndex >= 0 ? canonical.slice(0, colonIndex) : "";
  const rawTool = colonIndex >= 0 ? canonical.slice(colonIndex + 1) : canonical;

  if (pluginKey.startsWith(PARTNERS_IN_BIZ_PREFIX)) {
    const mod = pluginKey.slice(PARTNERS_IN_BIZ_PREFIX.length);
    return `${sanitizeSegment(mod)}__${sanitizeSegment(rawTool)}`;
  }

  if (pluginKey.length > 0) {
    return `x_${sanitizeSegment(pluginKey)}__${sanitizeSegment(rawTool)}`;
  }

  return `x__${sanitizeSegment(rawTool)}`;
}

/**
 * Build a pure, deterministic, stateless bijective mapping between canonical
 * Paperclip plugin tool names (e.g. `partnersinbiz.cockpit:access-check`) and
 * MCP-safe tool names matching `/^[a-zA-Z0-9_-]{1,45}$/`.
 *
 * Partitioning `partnersinbiz.*` tools first guarantees that installing or
 * granting a third-party plugin never renames an existing `partnersinbiz.*`
 * tool.
 */
export function buildMcpPluginToolNameMap(canonicalNames: Iterable<string>): McpPluginToolNameMap {
  const uniqueNames = new Set<string>(canonicalNames);
  const pibNames: string[] = [];
  const otherNames: string[] = [];

  for (const name of uniqueNames) {
    if (name.startsWith(PARTNERS_IN_BIZ_PREFIX)) {
      pibNames.push(name);
    } else {
      otherNames.push(name);
    }
  }

  pibNames.sort(compareCodeUnits);
  otherNames.sort(compareCodeUnits);

  const canonicalToMcp = new Map<string, string>();
  const mcpToCanonical = new Map<string, string>();

  for (const canonical of [...pibNames, ...otherNames]) {
    const base = buildBaseCandidate(canonical);
    const prefix = base.slice(0, TRUNCATED_PREFIX_LEN);

    let candidate = base.length > MAX_MCP_TOOL_NAME_LEN
      ? `${prefix}_${sha256Prefix(canonical)}`
      : base;

    if (mcpToCanonical.has(candidate)) {
      candidate = `${prefix}_${sha256Prefix(canonical)}`;
      let attempt = 1;
      while (mcpToCanonical.has(candidate)) {
        candidate = `${prefix}_${sha256Prefix(`${canonical}#${attempt}`)}`;
        attempt += 1;
      }
    }

    canonicalToMcp.set(canonical, candidate);
    mcpToCanonical.set(candidate, canonical);
  }

  return { canonicalToMcp, mcpToCanonical };
}

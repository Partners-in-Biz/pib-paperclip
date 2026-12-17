/**
 * Withhold snippets that read like instructions to an AI before a tool result
 * leaves the plugin (PAR-20533).
 *
 * The tool gateway blocks a whole tool result when any text in it matches its
 * prompt-injection patterns. Read tools such as the Cockpit's company-brief
 * echo untrusted or agent-written snippets (post bodies, inbox subjects,
 * other plugins' waiting lines), so one quoted "ignore previous instructions"
 * would hide the cash, clients and waiting list too. This replaces only the
 * matching text with a neutral marker and keeps everything else (ids, links,
 * kinds, dates), so the result passes the gateway and the item stays visible.
 *
 * It uses the gateway's own pattern list (`@paperclipai/shared`) and the same
 * key-sorted serialisation, so text split over two fields is caught as well.
 * The gateway's block behaviour is unchanged: this only keeps one item from
 * taking the rest of the result down with it.
 */
import { matchPromptInjectionPatterns } from "@paperclipai/shared/prompt-injection-patterns";

/** The marker that replaces withheld text. It holds no word the patterns look for. */
export const WITHHELD_FOR_SAFETY_TEXT = "[text withheld for safety; open the link to read it]";

/** Fields that identify or link an item. Withheld only when the text in them matches on its own. */
const IDENTITY_KEYS = new Set([
  "id", "key", "href", "url", "link", "issueId", "issueIdentifier", "identifier", "kind", "since", "at",
  "createdAt", "updatedAt", "agentId", "companyId", "status", "type",
]);

/** Deepest nesting walked; deeper values are serialised and withheld whole when they match. */
const MAX_DEPTH = 40;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Same serialisation as the gateway's scan (server/src/services/tool-content-guards.ts). */
function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "";
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableSerialize(nested)}`);
  return `{${entries.join(",")}}`;
}

/** True when the text, or the serialised value, matches a gateway prompt-injection pattern. */
export function looksLikeInstruction(value: unknown): boolean {
  // A string is checked raw and JSON-escaped: the gateway scans the escaped form,
  // where a line break no longer stops a pattern.
  if (typeof value === "string") return matchPromptInjectionPatterns(value).length > 0 || matchPromptInjectionPatterns(JSON.stringify(value)).length > 0;
  return matchPromptInjectionPatterns(stableSerialize(value)).length > 0;
}

type Counter = { count: number };

/** Replace every string leaf in `value` (except identity fields unless `all`). */
function blankStrings(value: unknown, counter: Counter, all: boolean, key: string | null): unknown {
  if (typeof value === "string") {
    if (value === WITHHELD_FOR_SAFETY_TEXT || (!all && key !== null && IDENTITY_KEYS.has(key))) return value;
    counter.count += 1;
    return WITHHELD_FOR_SAFETY_TEXT;
  }
  if (Array.isArray(value)) return value.map((item) => blankStrings(item, counter, all, key));
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, nested]) => [k, blankStrings(nested, counter, all, k)]));
  }
  return value;
}

function walk(value: unknown, counter: Counter, depth: number): unknown {
  if (typeof value === "string") {
    if (!looksLikeInstruction(value)) return value;
    counter.count += 1;
    return WITHHELD_FOR_SAFETY_TEXT;
  }
  if (!Array.isArray(value) && !isPlainObject(value)) return value;
  if (depth >= MAX_DEPTH) return looksLikeInstruction(value) ? blankStrings(value, counter, true, null) : value;
  const next: unknown = Array.isArray(value)
    ? value.map((item) => walk(item, counter, depth + 1))
    : Object.fromEntries(Object.entries(value).map(([k, nested]) => [k, walk(nested, counter, depth + 1)]));
  // Each field is clean now. Text split over neighbouring fields can still match
  // once serialised: then withhold this node's text fields, and its identity
  // fields too only if that is still not enough.
  if (!looksLikeInstruction(next)) return next;
  const text = blankStrings(next, counter, false, null);
  return looksLikeInstruction(text) ? blankStrings(text, counter, true, null) : text;
}

/** Withhold instruction-like text anywhere in `value`. Returns a copy and how many fields were withheld. */
export function withholdInstructionLike<T>(value: T): { value: T; withheld: number } {
  const counter: Counter = { count: 0 };
  const next = walk(value, counter, 0) as T;
  return { value: next, withheld: counter.count };
}

/**
 * Guard a tool result (`{ content, data, error? }`): withhold instruction-like
 * text in it and add `data.withheldForSafety` (the number of fields withheld)
 * when any was, or always when `alwaysCount` is set.
 */
export function withholdInstructionLikeResult<T extends { content?: string; data?: unknown; error?: string }>(
  result: T,
  options: { alwaysCount?: boolean } = {},
): T {
  const { value, withheld } = withholdInstructionLike(result);
  if ((withheld > 0 || options.alwaysCount) && isPlainObject(value.data)) {
    return { ...value, data: { ...value.data, withheldForSafety: withheld } };
  }
  return value;
}

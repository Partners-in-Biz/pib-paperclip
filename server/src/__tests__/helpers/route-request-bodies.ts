import { randomUUID } from "node:crypto";
import { z, type ZodType } from "zod";

/**
 * Request bodies for the partner-share cross-tenant matrix (PAR-16449, plan PAR-16416 section 6, N10).
 * A mutating route that stops at validation never reaches its company gate, so the matrix would prove
 * nothing for it. The matrix wraps `validate(...)` to learn each route's zod schema on the first call
 * (keyed by the `x-matrix-operation` request header) and builds a body that passes it, filling id
 * fields with the host's ids.
 */

export const MATRIX_OPERATION_HEADER = "x-matrix-operation";

const learned = new Map<string, ZodType>();

/** Schemas named by `validate(...)`, by inventory operation, as the matrix requests reached them. */
export const learnedRouteSchemas: ReadonlyMap<string, ZodType> = learned;

/** Called by the wrapped `validate` middleware before the real one parses the body. */
export function recordRouteSchema(headers: Record<string, unknown>, schema: ZodType) {
  const operation = headers[MATRIX_OPERATION_HEADER];
  if (typeof operation === "string" && !learned.has(operation)) learned.set(operation, schema);
}

/** The JSON Schema keywords `z.toJSONSchema` emits that the generator reads. */
interface JsonSchema {
  $ref?: string; $defs?: Record<string, JsonSchema>; definitions?: Record<string, JsonSchema>;
  const?: unknown; enum?: unknown[]; anyOf?: JsonSchema[]; oneOf?: JsonSchema[]; allOf?: JsonSchema[];
  type?: string | string[]; format?: string; pattern?: string; minLength?: number; maxLength?: number;
  minimum?: number; maximum?: number; exclusiveMinimum?: number; exclusiveMaximum?: number;
  properties?: Record<string, JsonSchema>; required?: string[]; minProperties?: number;
  additionalProperties?: JsonSchema | boolean; propertyNames?: { enum?: string[]; const?: string };
  items?: JsonSchema | boolean; prefixItems?: JsonSchema[]; minItems?: number; maxItems?: number;
}
/** Which optional fields a candidate fills: host-id fields only, none, or all (for "one of" refinements). */
type Optional = "ids" | "none" | "all";
type Ctx = { root: JsonSchema; ids: Record<string, string>; variant: number; optional: Optional; counter: number };

const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const ALIASES: Record<string, string> = { task: "issue", parentIssue: "issue", heartbeatRun: "run", principal: "user" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The host id for a field such as `companyId`, `assigneeAgentId` or `taskId`, if one is seeded. */
export function hostIdForKey(key: string, ids: Record<string, string>): string | undefined {
  const base = /^(.*?)Ids?$/.exec(key)?.[1];
  if (!base) return undefined;
  if (ids[base]) return ids[base];
  if (ALIASES[base]) return ids[ALIASES[base]];
  // Longest seeded entity whose name ends the key: `assigneeAgentId` -> agent.
  const entity = Object.keys(ids).sort((a, b) => b.length - a.length).find((name) => base.endsWith(capitalize(name)));
  return entity ? ids[entity] : undefined;
}

const PATTERN_CANDIDATES = ["mx", "mx-value", "mx_value", "MX_VALUE", "a", "abc", "x1", "1", "v1", "#000000",
  "mx.value", "mx/value", "2026-01-01", "00:00", "mx@example.test", "https://example.test/mx", "+12025550123", "en"];

/** One string that a simple pattern accepts: classes, escapes, groups with `|`, and quantifiers. */
export function sampleFromPattern(pattern: string): string {
  let index = 0;
  const atom = (): string => {
    const char = pattern[index++]!;
    if (char === "\\") {
      const escaped = pattern[index++]!;
      return ({ d: "0", w: "a", s: " ", D: "a", W: "-", S: "a" } as Record<string, string>)[escaped] ?? escaped;
    }
    if (char === "[") {
      const end = pattern.indexOf("]", index + 1);
      const body = pattern.slice(index, end);
      index = end + 1;
      if (body.startsWith("^")) return body.includes("a") ? "0" : "a";
      return body.startsWith("\\") ? atomOf(body) : body[0]!;
    }
    if (char === "(") {
      if (pattern.startsWith("?:", index) || pattern.startsWith("?=", index)) index += 2;
      let out = "", depth = 0, skipping = false;
      while (index < pattern.length) {
        if (pattern[index] === ")" && depth === 0) { index += 1; break; }
        if (pattern[index] === "|" && depth === 0) { skipping = true; index += 1; continue; }
        if (skipping) { depth += pattern[index] === "(" ? 1 : pattern[index] === ")" ? -1 : 0; index += 1; continue; }
        out += quantified();
      }
      return out;
    }
    if (char === ".") return "a";
    return char === "^" || char === "$" ? "" : char;
  };
  const atomOf = (body: string) => ({ d: "0", w: "a" } as Record<string, string>)[body[1]!] ?? body[1]!;
  const quantified = (): string => {
    const value = atom();
    const next = pattern[index];
    if (next === "{") {
      const end = pattern.indexOf("}", index);
      const min = Number(pattern.slice(index + 1, end).split(",")[0]);
      index = end + 1;
      if (pattern[index] === "?") index += 1;
      return value.repeat(min);
    }
    if (next === "+" || next === "*" || next === "?") {
      index += pattern[index + 1] === "?" ? 2 : 1;
      return next === "+" ? value : "";
    }
    return value;
  };
  let out = "";
  while (index < pattern.length && pattern[index] !== "|") out += quantified();
  return out;
}

function resolveRef(ref: string, ctx: Ctx): JsonSchema {
  if (ref === "#") return ctx.root;
  const name = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref)?.[1];
  const target = name ? (ctx.root.$defs ?? ctx.root.definitions)?.[decodeURIComponent(name)] : undefined;
  if (!target) throw new Error(`unresolved $ref ${ref}`);
  return target;
}

function pick<T>(options: T[], ctx: Ctx, salt: number): T {
  return options[(ctx.variant + salt) % options.length]!;
}

function stringValue(schema: JsonSchema, key: string, ctx: Ctx): string {
  const hostId = hostIdForKey(key, ctx.ids);
  const format = schema.format;
  const min = schema.minLength ?? 0;
  const max = schema.maxLength ?? Infinity;
  const fits = (value: string) => value.length >= min && value.length <= max
    && (!schema.pattern || new RegExp(schema.pattern, "u").test(value));
  const formats: Record<string, () => string> = {
    uuid: () => (hostId && UUID.test(hostId) ? hostId : randomUUID()),
    guid: () => randomUUID(),
    email: () => "mx@example.test",
    uri: () => "https://example.test/mx",
    url: () => "https://example.test/mx",
    "date-time": () => new Date().toISOString(),
    date: () => new Date().toISOString().slice(0, 10),
    time: () => "00:00:00",
    duration: () => "P1D",
    ipv4: () => "127.0.0.1",
    ipv6: () => "::1",
  };
  if (format === "uri" || format === "url") return pick(["https://example.test/mx", "https://github.com/mx/mx"], ctx, 0);
  if (format && formats[format]) return formats[format]();
  const pattern = schema.pattern;
  const sampled = pattern ? (() => { try { return [sampleFromPattern(pattern)]; } catch { return []; } })() : [];
  const urls = /ur[il]$/i.test(key) ? ["https://github.com/mx/mx", "https://example.test/mx"] : [];
  const candidates = [...(hostId ? [hostId] : []), ...urls, ...PATTERN_CANDIDATES, ...sampled];
  const found = candidates.find(fits);
  if (found) return found;
  return "m".repeat(Math.max(min, 1)).slice(0, Number.isFinite(max) ? max : undefined);
}

function numberValue(schema: JsonSchema, integer: boolean, ctx: Ctx): number {
  // Increasing values, so pairs such as `start` and `end` come out in order.
  let value = 1 + ctx.counter++;
  if (typeof schema.minimum === "number") value = Math.max(value, schema.minimum);
  if (typeof schema.exclusiveMinimum === "number") value = Math.max(value, schema.exclusiveMinimum + (integer ? 1 : 0.5));
  if (typeof schema.maximum === "number") value = Math.min(value, schema.maximum);
  if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) value = schema.exclusiveMaximum - 1;
  return integer ? Math.ceil(value) : value;
}

function generate(schema: JsonSchema | boolean, key: string, ctx: Ctx, depth: number): unknown {
  if (schema === true || schema === false) return hostIdForKey(key, ctx.ids) ?? "mx";
  if (depth > 12) return undefined;
  if (schema.$ref) return generate(resolveRef(schema.$ref, ctx), key, ctx, depth + 1);
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum)) return pick(schema.enum, ctx, depth);
  const union = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(union)) {
    const options = union.filter((option) => option.type !== "null");
    return generate(pick(options.length ? options : union, ctx, depth), key, ctx, depth + 1);
  }
  if (Array.isArray(schema.allOf)) {
    const parts = schema.allOf.map((part) => generate(part, key, ctx, depth + 1));
    return parts.every((part) => part && typeof part === "object" && !Array.isArray(part))
      ? Object.assign({}, ...parts) : parts[0];
  }
  const type = Array.isArray(schema.type) ? schema.type.find((entry) => entry !== "null") ?? "null" : schema.type;
  switch (type) {
    case "object": {
      const body: Record<string, unknown> = {};
      const required = new Set<string>(schema.required ?? []);
      for (const [name, property] of Object.entries(schema.properties ?? {})) {
        if (!required.has(name) && ctx.optional !== "all" && !(ctx.optional === "ids" && hostIdForKey(name, ctx.ids))) continue;
        const value = generate(property, name, ctx, depth + 1);
        if (value !== undefined) body[name] = value;
      }
      if ((schema.minProperties ?? 0) > Object.keys(body).length && schema.additionalProperties) {
        const name = schema.propertyNames?.enum?.[0] ?? schema.propertyNames?.const ?? "mx";
        body[name] = generate(schema.additionalProperties, name, ctx, depth + 1);
      }
      return body;
    }
    case "array": {
      const singular = key.replace(/s$/, "");
      if (Array.isArray(schema.prefixItems)) {
        return schema.prefixItems.map((item) => generate(item, singular, ctx, depth + 1));
      }
      const count = Math.max(schema.minItems ?? 0, ctx.optional === "ids" && hostIdForKey(singular, ctx.ids) ? 1 : 0);
      return Array.from({ length: Math.min(count, schema.maxItems ?? count) },
        () => generate(schema.items ?? true, singular, ctx, depth + 1));
    }
    case "string": return stringValue(schema, key, ctx);
    case "integer": return numberValue(schema, true, ctx);
    case "number": return numberValue(schema, false, ctx);
    case "boolean": return pick([false, true], ctx, depth);
    case "null": return null;
    default: return hostIdForKey(key, ctx.ids) ?? (Object.keys(schema).length ? undefined : "mx");
  }
}

/** The sub-schema at `path` (object keys and array indexes), through refs and unions. */
function schemaAt(schema: JsonSchema, path: PropertyKey[], ctx: Ctx): JsonSchema | undefined {
  let current: JsonSchema | undefined = schema;
  for (const segment of path) {
    while (current && (current.$ref || current.anyOf || current.oneOf || current.allOf)) {
      if (current.$ref) { current = resolveRef(current.$ref, ctx); continue; }
      const options: JsonSchema[] = current.anyOf ?? current.oneOf ?? current.allOf ?? [];
      current = options.find((option) => (option.$ref ? resolveRef(option.$ref, ctx) : option).properties?.[segment as string]
        || typeof segment === "number") ?? options[0];
      if (current?.$ref) current = resolveRef(current.$ref, ctx);
    }
    const next: JsonSchema | boolean | undefined = typeof segment === "number"
      ? (current?.prefixItems?.[segment] ?? current?.items) : current?.properties?.[segment as string];
    current = typeof next === "object" ? next : undefined;
  }
  return current;
}

/** Adds each optional field a refinement names (`title: Provide a title`) to `body`, from its sub-schema. */
function repair(body: unknown, issues: Array<{ path: PropertyKey[] }>, ctx: Ctx): boolean {
  let changed = false;
  for (const issue of issues) {
    if (issue.path.length === 0) continue;
    const parentPath = issue.path.slice(0, -1);
    const parent = parentPath.reduce<unknown>((value, segment) =>
      (value && typeof value === "object" ? (value as Record<string, unknown>)[segment as string] : undefined), body);
    const key = String(issue.path[issue.path.length - 1]);
    if (!parent || typeof parent !== "object" || (parent as Record<string, unknown>)[key] !== undefined) continue;
    const sub = schemaAt(ctx.root, issue.path, ctx);
    if (!sub) continue;
    (parent as Record<string, unknown>)[key] = generate(sub, key, ctx, 1);
    changed = true;
  }
  return changed;
}

export type GeneratedBody = { ok: true; body: unknown } | { ok: false; error: string };

/**
 * A body that `schema` accepts, with host ids in id fields. Tries host ids in optional id fields first, then
 * required fields only, then every field, over a few union choices; the schema itself checks each candidate.
 */
export async function generateBody(schema: ZodType, ids: Record<string, string>): Promise<GeneratedBody> {
  let root: JsonSchema;
  try {
    root = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as unknown as JsonSchema;
  } catch (error) {
    return { ok: false, error: `toJSONSchema: ${(error as Error).message}` };
  }
  let lastError = "no candidate";
  for (const optional of ["ids", "none", "all"] as const) {
    for (let variant = 0; variant < 6; variant += 1) {
      const ctx: Ctx = { root, ids, variant, optional, counter: 0 };
      let body: unknown;
      try {
        body = generate(root, "", ctx, 0);
        // Up to three rounds of filling the optional fields a refinement asks for.
        for (let round = 0; round < 4; round += 1) {
          const parsed = await schema.safeParseAsync(body);
          if (parsed.success) return { ok: true, body };
          lastError = parsed.error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
          if (round === 3 || !repair(body, parsed.error.issues, ctx)) break;
        }
      } catch (error) {
        return { ok: false, error: (error as Error).message };
      }
    }
  }
  return { ok: false, error: lastError };
}

/** A fixture body: generated from `schema`, then `overrides` on top; throws unless the schema accepts it. */
export async function bodyFromSchema(schema: ZodType, ids: Record<string, string>, overrides: Record<string, unknown> = {}) {
  const generated = await generateBody(schema, ids);
  const body = { ...(generated.ok ? generated.body as Record<string, unknown> : {}), ...overrides };
  const parsed = await schema.safeParseAsync(body);
  if (!parsed.success) throw new Error(`fixture rejected by its schema: ${parsed.error.issues[0]?.message}`);
  return body;
}

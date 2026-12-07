/**
 * Wake-actor lint (PAR-17088). A wake caused by a person or by an agent run must name who caused it: the host
 * turns a wake with no actor into a `plugin_job` system wake that runs as the standing agent service.
 *
 * This flags a wake sink (`requestWakeup`, `requestWakeups`, `wakeIssue`, `wakeIssueWhenIdle`, `createWorkIssue`)
 * that sits lexically inside a route or action handler and whose arguments name no actor. Handlers are the
 * functions passed to `guard.action(...)`, `guard.apiRoute(...)`, `guard.handleApiRequest(...)`,
 * `ctx.actions.register(...)`, and the `onApiRequest` of a plugin object. Jobs, events and helper functions are
 * not handlers: a wake that a helper sends for a person is a call the helper's caller must attribute, and the
 * contract scan reads the call site, not the helper.
 *
 * It is a hand-written scanner, not a TypeScript parse: strings, template text, comments and regex literals are
 * blanked first, so a sink named inside them is not read. Braces and parentheses are matched on that masked text.
 */

/** Names that count as an actor on a wake sink's arguments. */
const ACTOR_TOKEN = /\b(?:actor|actorUserId|actorRunId|actorAgentId|actingUserId)\b/;

const WAKE_SINK = /\b(requestWakeups?|wakeIssueWhenIdle|wakeIssue|createWorkIssue)\s*\(/g;

/** Registration calls whose arguments are a route or action handler. */
const HANDLER_CALLS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "guard.action", pattern: /\.action\s*\(/g },
  { label: "guard.apiRoute", pattern: /\.apiRoute\s*\(/g },
  { label: "guard.handleApiRequest", pattern: /\.handleApiRequest\s*\(/g },
  { label: "ctx.actions.register", pattern: /\bactions\s*\.\s*register\s*\(/g },
];

/** An `onApiRequest` property or method: its enclosing object literal is the handler's container. */
const ON_API_REQUEST = /\bonApiRequest\s*[:(]/g;

/** Keywords after which a `/` opens a regex literal rather than dividing. */
const REGEX_AFTER_WORD = /(?:^|[^\w$.])(?:return|typeof|case|do|else|in|of|void|yield|await|throw|delete|new)$/;

export interface WakeActorFinding {
  /** The label passed to `findUnattributedWakes` (a path, for the contract scan). */
  file: string;
  /** 1-based line of the sink call. */
  line: number;
  /** 1-based column of the sink name. */
  column: number;
  /** The sink: `requestWakeup`, `requestWakeups`, `wakeIssue`, `wakeIssueWhenIdle` or `createWorkIssue`. */
  call: string;
  /** The registration the sink sits in: `guard.action`, `guard.apiRoute`, `guard.handleApiRequest`, `ctx.actions.register` or `onApiRequest`. */
  handler: string;
  /** The trimmed source line of the sink. */
  excerpt: string;
}

/**
 * The source with every string, template text, comment and regex literal replaced by spaces (newlines kept), so
 * offsets and line numbers match the original. Code inside a template `${...}` stays code.
 */
export function maskSource(src: string): string {
  const out = Array.from(src);
  const n = src.length;
  const blank = (from: number, to: number) => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== "\n") out[k] = " ";
  };
  // The depth of `{` at which each open template interpolation started; its closing `}` returns to template text.
  const interpolations: number[] = [];
  let depth = 0;
  let prev = ""; // last significant code character
  let i = 0;

  // Reads template text from i (just after a backtick or a closing `}`) until the closing backtick or a `${`.
  const template = () => {
    const start = i;
    while (i < n) {
      if (src[i] === "\\") {
        i += 2;
        continue;
      }
      if (src[i] === "`") {
        blank(start, i);
        blank(i, i + 1);
        i++;
        prev = "`";
        return;
      }
      if (src[i] === "$" && src[i + 1] === "{") {
        blank(start, i);
        blank(i, i + 2);
        interpolations.push(depth);
        i += 2;
        prev = "{";
        return;
      }
      i++;
    }
    blank(start, n);
  };

  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      const start = i;
      while (i < n && src[i] !== "\n") i++;
      blank(start, i);
      continue;
    }
    if (c === "/" && next === "*") {
      const start = i;
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      blank(start, i);
      continue;
    }
    if (c === "'" || c === '"') {
      const start = i;
      i++;
      while (i < n && src[i] !== c && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
      i++;
      blank(start, Math.min(i, n));
      prev = "x";
      continue;
    }
    if (c === "`") {
      blank(i, i + 1);
      i++;
      template();
      continue;
    }
    if (c === "/" && (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev) || REGEX_AFTER_WORD.test(src.slice(Math.max(0, i - 12), i)))) {
      const start = i;
      i++;
      let inClass = false;
      while (i < n && src[i] !== "\n" && (src[i] !== "/" || inClass)) {
        if (src[i] === "\\") i++;
        else if (src[i] === "[") inClass = true;
        else if (src[i] === "]") inClass = false;
        i++;
      }
      i++;
      while (i < n && /[a-z]/i.test(src[i])) i++;
      blank(start, Math.min(i, n));
      prev = "x";
      continue;
    }
    if (c === "{") depth++;
    if (c === "}") {
      if (interpolations.length > 0 && interpolations[interpolations.length - 1] === depth) {
        interpolations.pop();
        blank(i, i + 1);
        i++;
        template();
        continue;
      }
      depth--;
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out.join("");
}

/** The index of the bracket that closes the one at `open`, on masked text; -1 when unbalanced. */
function closingIndex(masked: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let k = open; k < masked.length; k++) {
    const ch = masked[k];
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === ")" || ch === "}" || ch === "]") {
      if (stack.pop() !== ch) return -1;
      if (stack.length === 0) return k;
    }
  }
  return -1;
}

/** The index of the `{` that opens the object literal enclosing `at`; -1 at the top level. */
function enclosingOpenBrace(masked: string, at: number): number {
  let level = 0;
  for (let k = at - 1; k >= 0; k--) {
    const ch = masked[k];
    if (ch === "}" || ch === ")" || ch === "]") level++;
    else if (ch === "(" || ch === "[") {
      if (level === 0) return -1;
      level--;
    } else if (ch === "{") {
      if (level === 0) return k;
      level--;
    }
  }
  return -1;
}

interface Region {
  label: string;
  start: number;
  end: number;
}

function handlerRegions(masked: string): Region[] {
  const regions: Region[] = [];
  for (const { label, pattern } of HANDLER_CALLS) {
    for (const m of masked.matchAll(pattern)) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const close = closingIndex(masked, open);
      if (close > 0) regions.push({ label, start: open, end: close });
    }
  }
  for (const m of masked.matchAll(ON_API_REQUEST)) {
    const at = m.index ?? 0;
    const open = enclosingOpenBrace(masked, at);
    const close = open >= 0 ? closingIndex(masked, open) : -1;
    if (close > 0) regions.push({ label: "onApiRequest", start: open, end: close });
  }
  return regions;
}

/**
 * Findings for one source file's text: every wake sink inside a route or action handler whose arguments name no
 * actor. `file` is a label copied onto each finding; the scan reads `source` alone.
 */
export function findUnattributedWakes(source: string, file = "<source>"): WakeActorFinding[] {
  const masked = maskSource(source);
  const lineStarts = [0];
  for (let k = 0; k < source.length; k++) if (source[k] === "\n") lineStarts.push(k + 1);
  const regions = handlerRegions(masked);
  const seen = new Set<number>();
  const findings: WakeActorFinding[] = [];
  for (const region of regions) {
    for (const m of masked.slice(region.start, region.end + 1).matchAll(WAKE_SINK)) {
      const at = region.start + (m.index ?? 0);
      if (seen.has(at)) continue;
      // A definition of the sink (`function wakeIssue(`) is not a call.
      if (/\bfunction\s+$/.test(masked.slice(Math.max(0, at - 12), at))) continue;
      seen.add(at);
      const open = at + m[0].length - 1;
      const close = closingIndex(masked, open);
      const args = masked.slice(open, close < 0 ? masked.length : close + 1);
      if (ACTOR_TOKEN.test(args)) continue;
      const lineIndex = lineStarts.filter((start) => start <= at).length - 1;
      const lineStart = lineStarts[lineIndex];
      const lineEnd = source.indexOf("\n", lineStart);
      findings.push({
        file,
        line: lineIndex + 1,
        column: at - lineStart + 1,
        call: m[1],
        handler: region.label,
        excerpt: source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd).trim(),
      });
    }
  }
  return findings.sort((a, b) => a.line - b.line || a.column - b.column);
}

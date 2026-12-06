/**
 * PAR-16742: the host-command guard in `workspace-runtime.ts` can only read the
 * organization policy when the caller passes a database handle. A call without
 * one is logged, not refused (unit fixtures rely on that), so this test pins
 * that every production call of a host-command entry point passes `db`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const serverSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Functions that can start a workspace provision, cleanup, job, runtime provision or runtime service. */
const HOST_COMMAND_ENTRY_POINTS = [
  "realizeExecutionWorkspace",
  "ensurePersistedExecutionWorkspaceAvailable",
  "cleanupExecutionWorkspaceArtifacts",
  "runWorkspaceJobForControl",
  "startRuntimeServicesForWorkspaceControl",
  "ensureRuntimeServicesForRun",
  "startLocalRuntimeService",
  "provisionExecutionWorktree",
] as const;

/**
 * Calls whose argument is not an object literal, so `db` cannot be read at the
 * call site. Each one forwards an input that already carries the caller's `db`.
 * Adding one here needs a reviewer to confirm that.
 */
const FORWARDED_INPUT_CALLS = new Set<string>([
  // `startInput.db` is `persistenceDb`, which defaults to the caller's `input.db`.
  "services/workspace-runtime.ts:startLocalRuntimeService(startInput",
]);

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      out.push(...listSourceFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/** Returns the index just past the bracket that closes the one at `open`, skipping strings and comments. */
function matchBracket(text: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "/" && text[i + 1] === "/") {
      i = text.indexOf("\n", i);
      if (i < 0) return text.length;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i) + 1;
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      for (i += 1; i < text.length && text[i] !== ch; i += 1) {
        if (text[i] === "\\") i += 1;
      }
      continue;
    }
    if (pairs[ch]) stack.push(pairs[ch]!);
    else if (ch === ")" || ch === "}" || ch === "]") {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
  }
  return text.length;
}

/** Top-level property names of an object literal (`{ a, b: 1, ...c }`). */
function topLevelKeys(objectLiteral: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let segment = "";
  const flush = () => {
    const match = /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(segment);
    if (match) keys.push(match[1]!);
    segment = "";
  };
  for (let i = 1; i < objectLiteral.length - 1; i += 1) {
    const ch = objectLiteral[i]!;
    if (ch === "\"" || ch === "'" || ch === "`") {
      const end = matchQuote(objectLiteral, i);
      segment += objectLiteral.slice(i, end);
      i = end - 1;
      continue;
    }
    if (ch === "/" && objectLiteral[i + 1] === "/") {
      const end = objectLiteral.indexOf("\n", i);
      i = end < 0 ? objectLiteral.length : end;
      continue;
    }
    if (ch === "(" || ch === "{" || ch === "[") depth += 1;
    if (ch === ")" || ch === "}" || ch === "]") depth -= 1;
    if (ch === "," && depth === 0) flush();
    else segment += ch;
  }
  flush();
  return keys;
}

function matchQuote(text: string, open: number): number {
  const quote = text[open];
  let i = open + 1;
  for (; i < text.length && text[i] !== quote; i += 1) {
    if (text[i] === "\\") i += 1;
  }
  return i + 1;
}

function findCallSites() {
  const literalWithoutDb: string[] = [];
  const forwarded: string[] = [];
  let literalCount = 0;
  const callPattern = new RegExp(`(?<![\\w$.])(${HOST_COMMAND_ENTRY_POINTS.join("|")})\\(`, "g");
  for (const file of listSourceFiles(serverSrc)) {
    const text = fs.readFileSync(file, "utf8");
    const relative = path.relative(serverSrc, file).split(path.sep).join("/");
    for (const match of text.matchAll(callPattern)) {
      const before = text.slice(Math.max(0, match.index - 20), match.index);
      if (/function\s*\*?\s*$/.test(before)) continue;
      const openParen = match.index + match[0].length - 1;
      let argStart = openParen + 1;
      while (/\s/.test(text[argStart] ?? "")) argStart += 1;
      if (text[argStart] !== "{") {
        const argHead = /^[\w$.]+/.exec(text.slice(argStart))?.[0] ?? text.slice(argStart, argStart + 20);
        forwarded.push(`${relative}:${match[1]}(${argHead}`);
        continue;
      }
      literalCount += 1;
      const literal = text.slice(argStart, matchBracket(text, argStart));
      if (!topLevelKeys(literal).includes("db")) {
        const line = text.slice(0, match.index).split("\n").length;
        literalWithoutDb.push(`${relative}:${line} ${match[1]}`);
      }
    }
  }
  return { literalWithoutDb, forwarded, literalCount };
}

describe("host-command entry points receive a database handle (PAR-16742)", () => {
  it("passes db at every production call site", () => {
    const { literalWithoutDb, forwarded, literalCount } = findCallSites();
    // Guard against the scan silently matching nothing.
    expect(literalCount).toBeGreaterThanOrEqual(15);
    expect(literalWithoutDb).toEqual([]);
    expect([...new Set(forwarded)].sort()).toEqual([...FORWARDED_INPUT_CALLS].sort());
  });

  it("finds a call site that omits db", () => {
    const sample = "{\n  base,\n  // db is missing here\n  issue: { id: 'x', db: 1 },\n  agent,\n}";
    expect(topLevelKeys(sample)).toEqual(["base", "issue", "agent"]);
    expect(topLevelKeys("{ db, ...rest }")).toEqual(["db", "rest"]);
    expect(topLevelKeys("{ db: tx as unknown as Db, base }")).toEqual(["db", "base"]);
  });
});

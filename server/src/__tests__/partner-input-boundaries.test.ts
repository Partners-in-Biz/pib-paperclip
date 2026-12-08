import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PLUGIN_DATABASE_CORE_READ_TABLES, partnerTextProblem } from "@paperclipai/shared";
import { assertPartnerPlainText, partnerPlainTextProblem } from "../services/partner-input.js";

/**
 * M4 stage 4 (PAR-16432; plan PAR-16416 5.9): the plain-text check partner
 * writes go through, and the structural proofs that no code path outside a
 * fixed list can read the two partner-input tables.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("partner plain-text check", () => {
  const cases: Array<[string, "control" | "zero_width" | "bidi", string[]]> = [
    ["control characters other than newline and tab", "control",
      ["\u0000", "\u0007", "\u0008", "\u000B", "\u000C", "\r", "\u001B", "\u007F", "\u0085", "\u009F", "\u2028", "\u2029"]],
    ["zero-width characters", "zero_width", ["\u200B", "\u200C", "\u200D", "\u2060", "\u2063", "\uFEFF"]],
    ["bidirectional override characters", "bidi", ["\u200E", "\u200F", "\u202A", "\u202B", "\u202C", "\u202D", "\u202E", "\u2066", "\u2067", "\u2068", "\u2069", "\u061C"]],
  ];
  it.each(cases)("refuses %s with 422", (_label, kind, chars) => {
    for (const ch of chars) {
      const text = `Please do${ch} this`;
      expect(partnerPlainTextProblem(text), JSON.stringify(ch)).toMatchObject({ kind });
      expect(() => assertPartnerPlainText({ body: text }), JSON.stringify(ch)).toThrow(expect.objectContaining({ status: 422 }));
    }
  });

  it("accepts newline, tab, markdown-looking text and other languages", () => {
    for (const text of ["Line one\nLine two\twith a tab", "<!-- a comment --> [link](https://example.test) **bold**", "Afrikaans: môre, naïef", "日本語のテキスト", "Emoji 👍🏽"]) {
      expect(partnerPlainTextProblem(text), text).toBeNull();
    }
    expect(() => assertPartnerPlainText({ title: "Fine", description: null, priority: "high" })).not.toThrow();
  });

  it("refuses exactly the characters the shared schema refuses", () => {
    const differ: string[] = [];
    for (let code = 0; code <= 0xffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const ch = String.fromCharCode(code);
      if ((partnerPlainTextProblem(ch) === null) !== (partnerTextProblem(ch) === null)) differ.push(code.toString(16));
    }
    expect(differ).toEqual([]);
  });
});

describe("partner input tables stay out of every agent path", () => {
  it("plugins cannot read the partner-input tables or the shared copies by SQL", () => {
    const readable = PLUGIN_DATABASE_CORE_READ_TABLES as readonly string[];
    for (const table of ["issue_partner_comments", "project_partner_task_requests", "issue_external_shares"]) {
      expect(readable, table).not.toContain(table);
    }
  });

  /**
   * Plan 5.9 "Future drift": the schema symbols and the table names (a raw `sql` query does not import the
   * symbol) may appear only in these files. A new reader must be added here on purpose, in review.
   */
  const ALLOWED = new Set([
    "packages/db/src/schema/index.ts",
    "packages/db/src/schema/issue_partner_comments.ts",
    "packages/db/src/schema/project_partner_task_requests.ts",
    "packages/db/src/migrations/0465_partner_shared_projects.sql",
    "packages/db/src/migrations/0467_partner_input_agent_author.sql",
    // The host routes of B4a (people only, never an agent) and the partner writes of B4b and B5 (the partner's
    // people and agents; a host agent never reaches them).
    "server/src/services/partner-input.ts",
  ]);
  const NEEDLE = /\b(issuePartnerComments|projectPartnerTaskRequests|issue_partner_comments|project_partner_task_requests)\b/;
  const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".turbo", "coverage", "__tests__", "__fixtures__"]);
  const SCANNED = /\.(ts|tsx|mts|cts|js|mjs|cjs|sql)$/;
  const isTest = (file: string) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);

  function walk(dir: string, out: string[]) {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
      const full = path.join(dir, name);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full, out);
      else if (SCANNED.test(name) && !isTest(name)) out.push(full);
    }
    return out;
  }

  it("only the fixed list of files in server/src and packages/* names either table", () => {
    const files = [...walk(path.join(REPO_ROOT, "server/src"), []), ...walk(path.join(REPO_ROOT, "packages"), [])];
    // The walk must reach the places that matter, or the test proves nothing.
    const relative = files.map((file) => path.relative(REPO_ROOT, file).split(path.sep).join("/"));
    expect(relative).toContain("server/src/services/execution-continuation.ts");
    expect(relative).toContain("packages/adapter-utils/src/server-utils.ts");
    expect(relative.some((file) => /^packages\/plugins\/[^/]+\/migrations\/.+\.sql$/.test(file))).toBe(true);
    const found = relative.filter((file) => NEEDLE.test(readFileSync(path.join(REPO_ROOT, file), "utf8")));
    expect(found.filter((file) => !ALLOWED.has(file)).sort()).toEqual([]);
    // A stale row on the list is a reader that moved: fail so the list stays exact.
    expect([...ALLOWED].filter((file) => !found.includes(file)).sort()).toEqual([]);
  });
});

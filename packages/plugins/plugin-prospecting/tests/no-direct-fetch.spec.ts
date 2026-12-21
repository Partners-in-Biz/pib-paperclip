/**
 * W2-07 (PAR-21558, plan PAR-21470 17.11 V6): the polite fetcher is the only outbound HTTP path for native sources.
 * Structural: no Prospecting `src` file calls global `fetch` or imports `node:http`, `node:https`, `node:net`, `node:tls`,
 * `node:dgram` or `undici`, and only `src/fetcher.ts` calls `ctx.http.fetch`. Comments and strings are ignored, and the
 * checker is proven against planted samples, so a pass is not an empty scan.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|mts|cts|js|mjs)$/.test(name) ? [path] : [];
  });
}

/** Comments out; string contents blanked, except module specifiers (kept so imports are still seen). */
function codeOnly(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1")
    .replace(/(\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(["'])([^"']*)\2/g, (_m, lead: string, q: string, spec: string) => `${lead}${q}@@${spec}@@${q}`)
    .replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, (m) => (m.includes("@@") ? m : '""'));
}

const NETWORK_MODULES = /@@(node:)?(http|https|http2|net|tls|dgram|undici)(\/[^@]*)?@@/;

export function directNetworkUse(text: string): string[] {
  const code = codeOnly(text);
  const found: string[] = [];
  // A call to the global fetch: not a member call (ctx.http.fetch, obj.fetch), not a declaration, not `typeof fetch`.
  if (/(?<![.\w$])fetch\s*\(/.test(code.replace(/\b(function|async)\s+fetch\s*\(/g, ""))) found.push("global fetch()");
  if (/\b(globalThis|window|self|global)\s*(\.\s*fetch\b|\[\s*""\s*\])/.test(code)) found.push("globalThis.fetch");
  if (NETWORK_MODULES.test(code)) found.push("network module import");
  return found;
}

const callsHostFetch = (text: string) => /\.http\s*\.\s*fetch\s*\(/.test(codeOnly(text));

describe("no direct network access in Prospecting src", () => {
  const files = sourceFiles(SRC);

  it("scans the real tree (fetcher, policy and the adapters are in it)", () => {
    const names = files.map((f) => relative(SRC, f));
    expect(names).toEqual(expect.arrayContaining(["fetcher.ts", "robots.ts", "policy.ts", "worker.ts", join("adapters", "csv.ts")]));
  });

  it("no src file calls global fetch or imports node:http, node:net or undici", () => {
    const offenders = files.flatMap((file) => directNetworkUse(readFileSync(file, "utf8")).map((what) => `${relative(SRC, file)}: ${what}`));
    expect(offenders).toEqual([]);
  });

  it("only fetcher.ts calls ctx.http.fetch", () => {
    expect(files.filter((file) => callsHostFetch(readFileSync(file, "utf8"))).map((f) => relative(SRC, f))).toEqual(["fetcher.ts"]);
  });

  it("the checker catches every planted form and ignores comments, strings, types and member calls", () => {
    for (const planted of [
      `const r = await fetch("https://x.test");`,
      `return fetch(url, { method: "GET" });`,
      `await globalThis.fetch(u);`,
      `const f = globalThis["fetch"]; f(u);`,
      `import { request } from "node:http";`,
      `import https from "https";`,
      `import * as net from "node:net";`,
      `import { fetch as f } from "undici";`,
      `const http = await import("node:http");`,
      `const tls = require("node:tls");`,
      `import { Agent } from "undici/lib/agent";`,
    ]) expect(directNetworkUse(planted), planted).not.toEqual([]);
    for (const clean of [
      `// fetch("https://x.test") in a comment`,
      `/* import http from "node:http" */`,
      `const note = "do not fetch(anything) here";`,
      `let impl: typeof fetch;`,
      `await ctx.http.fetch(url, init);`,
      `await this.transport.fetch(url);`,
      `async fetch(): Promise<void> {}`,
      `import { createHash } from "node:crypto";`,
      `import { NAMESPACE } from "./namespace.js";`,
    ]) expect(directNetworkUse(clean), clean).toEqual([]);
  });
});

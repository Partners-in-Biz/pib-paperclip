/**
 * Cross-plugin contract (PAR-17088): every wake a route or action handler causes names who caused it.
 *
 * Core treats a `requestWakeup` with no actor as a plugin job and runs it as the standing agent service. A wake a
 * person's click or an agent's tool call caused must pass `actorUserId`, or `actorRunId` + `actorAgentId`. This scans
 * every plugin's source (and the kit's own, minus tests) with the kit lint and expects no unattributed wake.
 *
 * Run with `npx vitest run --config vitest.contract.config.ts`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findUnattributedWakes, type WakeActorFinding } from "../src/lint/wake-actor.js";

const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGINS_ROOT = path.resolve(KIT_ROOT, "..");

/**
 * Known, deliberate exceptions. Keep this empty: a wake a route or action handler causes must name its actor.
 * An entry names the file (relative to packages/plugins), the wake call and the reason it is a job and not a person's act.
 */
const ALLOWLIST: ReadonlyArray<{ file: string; call: string; reason: string }> = [
  // (none)
];

/** Every `.ts` source under `dir`, recursively, skipping tests and declaration files. */
function sourcesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules" || name === "tests" || name === "test" || name === "dist") continue;
      out.push(...sourcesUnder(full));
      continue;
    }
    if (!name.endsWith(".ts") || name.endsWith(".d.ts") || /\.(test|spec)\.ts$/.test(name)) continue;
    out.push(full);
  }
  return out;
}

function handlerSourceFiles(): string[] {
  const pluginSrcs = readdirSync(PLUGINS_ROOT)
    .filter((name) => name.startsWith("plugin-") && statSync(path.join(PLUGINS_ROOT, name)).isDirectory())
    .map((name) => path.join(PLUGINS_ROOT, name, "src"))
    .filter((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory());
  return [...pluginSrcs.flatMap(sourcesUnder), ...sourcesUnder(path.join(KIT_ROOT, "src"))];
}

const HANDLER_REGISTRATION = /\bguard\.action\(|\bctx\.actions\.register\(|\bguard\.apiRoute\(|\bguard\.handleApiRequest\(|\bonApiRequest\b/;

describe("wake-actor contract (PAR-17088)", () => {
  const files = handlerSourceFiles();

  it("scans enough sources that it cannot pass vacuously", () => {
    // Every plugin's src plus the kit's: far more than 50 files. A scan that found fewer means the glob broke.
    expect(files.length).toBeGreaterThan(50);
    // And it really sees route/action handlers: a scan that finds none would also pass with zero findings.
    const handlerFiles = files.filter((file) => HANDLER_REGISTRATION.test(readFileSync(file, "utf8")));
    expect(handlerFiles.length).toBeGreaterThan(10);
  });

  it("finds no route or action wake that names no actor", () => {
    const findings: WakeActorFinding[] = [];
    for (const file of files) {
      const label = path.relative(PLUGINS_ROOT, file);
      findings.push(...findUnattributedWakes(readFileSync(file, "utf8"), label));
    }
    // `f.file` is the label given above: the path relative to packages/plugins.
    const allowed = (f: WakeActorFinding) => ALLOWLIST.some((a) => a.file === f.file && a.call === f.call);
    const open = findings.filter((f) => !allowed(f));
    const report = open.map((f) => `${f.file}:${f.line} ${f.call} in ${f.handler}: ${f.excerpt}`);
    expect(report).toEqual([]);
  });
});

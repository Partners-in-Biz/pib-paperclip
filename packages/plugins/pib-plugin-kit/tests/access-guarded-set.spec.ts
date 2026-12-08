/**
 * PAR-16697 stage 3 (plan revision 4, "Verification"): the set of plugins that call `createAccessGuard` equals
 * `GUARDED_PLUGINS`, so a 16th plugin cannot sit unguarded unnoticed, and a listed plugin cannot lose its guard.
 *
 * A plugin's key is its `PLUGIN_ID` (or `PLUGIN_KEY`) literal in `src/`, or the kit constant it names
 * (`COCKPIT_PLUGIN`, `SETUP_PLUGIN`); the guard call must pass one of those as `pluginKey`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COCKPIT_PLUGIN } from "../src/cockpit.js";
import { GUARDED_PLUGINS } from "../src/guarded-plugins.js";
import { SETUP_PLUGIN } from "../src/setup.js";

const PLUGINS = fileURLToPath(new URL("../..", import.meta.url));
const KIT_CONSTANTS: Readonly<Record<string, string>> = { COCKPIT_PLUGIN, SETUP_PLUGIN };

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    if (["node_modules", "dist", "tests", "test", "ui"].includes(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.(spec|test)\.tsx?$/.test(name) ? [path] : [];
  });

/** Every plugin folder but the kit, with its source files. */
function pluginFolders(): Array<{ dir: string; files: string[] }> {
  return readdirSync(PLUGINS)
    .filter((d) => d !== "pib-plugin-kit" && statSync(join(PLUGINS, d)).isDirectory())
    .flatMap((d) => {
      try {
        return statSync(join(PLUGINS, d, "src")).isDirectory() ? [{ dir: d, files: sources(join(PLUGINS, d, "src")) }] : [];
      } catch {
        return [];
      }
    });
}

/** The plugin's key: the one `PLUGIN_ID` / `PLUGIN_KEY` it declares, as a literal or a kit constant. */
function pluginKeyOf(files: string[]): string | null {
  const keys = new Set<string>();
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/export const PLUGIN_(?:ID|KEY)\s*=\s*(?:"([^"]+)"|([A-Z_]+))\s*;/g)) {
      const key = m[1] ?? KIT_CONSTANTS[m[2]!];
      if (key) keys.add(key);
    }
  }
  return keys.size === 1 ? [...keys][0]! : null;
}

function guardCallers(): Map<string, string> {
  const found = new Map<string, string>();
  for (const { dir, files } of pluginFolders()) {
    const calls = files.filter((f) => /\bcreateAccessGuard\(/.test(readFileSync(f, "utf8")));
    if (calls.length) found.set(dir, pluginKeyOf(files) ?? `${dir} (no single PLUGIN_ID)`);
  }
  return found;
}

describe("the guarded plugins are exactly the plugins that call createAccessGuard", () => {
  it("equals GUARDED_PLUGINS", () => {
    const callers = guardCallers();
    expect([...callers.values()].sort()).toEqual([...GUARDED_PLUGINS].sort());
  });

  it("each call passes the plugin's own key as pluginKey", () => {
    for (const { dir, files } of pluginFolders()) {
      for (const f of files) {
        const text = readFileSync(f, "utf8");
        for (const m of text.matchAll(/createAccessGuard\([^,]+,\s*\{\s*pluginKey:\s*([A-Za-z_.]+)/g)) {
          expect(["PLUGIN_ID", "PLUGIN_KEY"], `${dir}: ${f}`).toContain(m[1]);
        }
      }
    }
  });

  it("finds the folders it scans (the scan itself is not empty)", () => {
    expect(guardCallers().size).toBeGreaterThanOrEqual(15);
  });
});

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { assertPluginAccess } from "@partnersinbiz/pib-plugin-kit/access-testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { ACCESS_TABLE } from "../src/access-table.js";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
  });

describe("Live access guard", () => {
  it("every action and tool goes through the guard and the table", async () => {
    const harness = createTestHarness({ manifest });
    await assertPluginAccess({ harness, setup: plugin.definition.setup, manifest, table: ACCESS_TABLE, srcDir: SRC });
  });

  it("only src/ui/actions.ts imports usePluginAction", () => {
    const direct = files(join(SRC, "ui"))
      .filter((f) => relative(SRC, f) !== join("ui", "actions.ts"))
      .filter((f) => /\busePluginAction\b/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f));
    expect(direct).toEqual([]);
  });

  it("each manifest slot's export renders inside the access gate", () => {
    const index = readFileSync(join(SRC, "ui", "index.tsx"), "utf8");
    for (const slot of manifest.ui?.slots ?? []) {
      const body = index.match(new RegExp(`export function ${slot.exportName}\\([^)]*\\)[^]*?\\n}\\n`))?.[0] ?? "";
      expect(body, slot.exportName).toMatch(/useAccess\(useAccessMe\(\), /);
      expect(body, slot.exportName).toMatch(/<AccessGate state=\{access\} kind="(widget|page)">/);
    }
  });
});

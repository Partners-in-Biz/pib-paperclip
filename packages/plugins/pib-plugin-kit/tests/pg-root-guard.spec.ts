import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The deploy runner tests as root with CI=1, and Postgres refuses to start as root. A plugin spec that does not allow
 * for that passes PR CI and then gets the deploy refused (PAR-9296, PAR-22622). PR CI runs the kit on every plugin
 * change, so this scan of every plugin's tests runs with it.
 */
const PLUGINS = fileURLToPath(new URL("../../", import.meta.url));

/** Loads embedded Postgres unguarded, but only for specs that skip on the guarded `embeddedAvailable()`. */
const SAFE = new Set(["plugin-crm-telephony/tests/helpers/host-db.ts"]);

const files = readdirSync(PLUGINS, { withFileTypes: true })
  .filter((dir) => dir.isDirectory())
  .flatMap((dir) => {
    const tests = join(PLUGINS, dir.name, "tests");
    let names: string[];
    try {
      names = readdirSync(tests, { recursive: true, encoding: "utf8" });
    } catch {
      return [];
    }
    return names.filter((name) => /\.tsx?$/.test(name)).map((name) => join(tests, name));
  })
  .map((path) => ({ name: relative(PLUGINS, path), text: readFileSync(path, "utf8") }))
  .filter((file) => file.name !== "pib-plugin-kit/tests/pg-root-guard.spec.ts");

describe("plugin Postgres tests as root", () => {
  it("every file that loads embedded Postgres checks getuid", () => {
    const unguarded = files
      .filter((file) => /embedded-postgres\/dist|new EmbeddedPostgres/.test(file.text))
      .filter((file) => !file.text.includes("getuid") && !SAFE.has(file.name))
      .map((file) => file.name);
    expect(unguarded).toEqual([]);
  });

  it("only the kit helper starts embedded Postgres, so every spec gets its retry and log (PAR-22817)", () => {
    const own = files
      .filter((file) => /new\s+\w*EmbeddedPostgres\b|\.initialise\(\)/.test(file.text))
      .filter((file) => file.name !== "pib-plugin-kit/tests/helpers/start-pg.ts")
      .map((file) => file.name);
    expect(own, "use startEmbeddedPg from @partnersinbiz/pib-plugin-kit/pg-testing").toEqual([]);
  });

  it("no spec requires Postgres under CI without excluding root", () => {
    const asserts = files.flatMap((file) =>
      file.text
        .split("\n")
        .map((line, i, lines) => ({ at: `${file.name}:${i + 1}`, line, next: lines.slice(i, i + 3).join("\n") }))
        .filter(({ line, next }) => /process\.env\.CI\b(?!\s*=[^=])/.test(line) && /expect\(\w*available\b/i.test(next))
        .filter(({ line }) => !line.includes("getuid"))
        .map(({ at }) => at),
    );
    expect(asserts).toEqual([]);
  });
});

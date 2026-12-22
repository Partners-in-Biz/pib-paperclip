import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PIB_PLUGINS, isGuardedPlugin } from "@partnersinbiz/pib-plugin-kit";
import manifest, { CAPABILITIES } from "../src/manifest.js";
import { NAMESPACE, PLUGIN_ID, PLUGIN_VERSION } from "../src/namespace.js";
import { splitSqlStatements, validateMigrationStatement } from "./helpers/sql-guard.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
type SafeParse = { safeParse(value: unknown): { success: true } | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } } };

/** The host's own manifest schema (read-only, loaded at runtime so tsc keeps its rootDir). */
async function hostManifestSchema(): Promise<SafeParse> {
  const url = new URL("../../../shared/src/validators/plugin.ts", import.meta.url).href;
  return ((await import(/* @vite-ignore */ url)) as { pluginManifestV1Schema: SafeParse }).pluginManifestV1Schema;
}

describe("Prospecting manifest 0.25.0", () => {
  it("passes the host manifest validator", async () => {
    const result = (await hostManifestSchema()).safeParse(manifest);
    expect(result.success ? [] : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`)).toEqual([]);
  });

  it("is the kit's PIB_PLUGINS.prospecting, a guarded plugin, at one version everywhere", () => {
    expect(PLUGIN_ID).toBe(PIB_PLUGINS.prospecting);
    expect(isGuardedPlugin(PLUGIN_ID)).toBe(true);
    expect([manifest.version, PLUGIN_VERSION, pkg.version]).toEqual(["0.25.0", "0.25.0", "0.25.0"]);
  });

  it("declares exactly the wave 1 capabilities: outbound HTTP and secrets only for the scorer; no webhooks, routes, mail or CRM writes", () => {
    expect([...manifest.capabilities].sort()).toEqual([...CAPABILITIES].sort());
    expect(manifest.capabilities).toEqual(expect.arrayContaining(["events.subscribe", "jobs.schedule", "skills.managed", "http.outbound", "secrets.read-ref"]));
    for (const banned of ["webhooks.receive", "api.routes.register"]) expect(manifest.capabilities).not.toContain(banned);
  });

  it("declares the purge job, the queued native run job (W2-08), the spend sweeper (W2-16) and the email finder (W2-13)", () => {
    expect(manifest.jobs?.map((j) => [j.jobKey, j.schedule])).toEqual([["decisions-spend-rollup", "15 1 * * *"], ["purge-candidates", "20 2 * * *"], ["run-native-sources", "* * * * *"], ["sweep-spend-reservations", "*/5 * * * *"], ["find-emails", "*/10 * * * *"]]);
  });

  it("the Companies House key is a secret-ref field only (W2-08)", () => {
    const props = (manifest.instanceConfigSchema as { properties: Record<string, { properties?: Record<string, { format?: string; type?: string }> }> }).properties;
    expect(props.companiesHouse?.properties?.apiKey).toMatchObject({ format: "secret-ref" });
    expect(props.companiesHouse?.properties?.apiKey?.type).toBeUndefined();
  });

  it("the MillionVerifier key is a secret-ref field only (W2-13)", () => {
    const props = (manifest.instanceConfigSchema as { properties: Record<string, { properties?: Record<string, { format?: string; type?: string }> }> }).properties;
    expect(props.millionVerifier?.properties?.apiKey).toMatchObject({ format: "secret-ref" });
    expect(props.millionVerifier?.properties?.apiKey?.type).toBeUndefined();
  });

  it("every migration statement passes the host's migration guard and stays in the namespace", () => {
    const dir = new URL("../migrations/", import.meta.url);
    const files = readdirSync(dir).sort();
    expect(files).toEqual(["001_prospecting.sql", "002_prospecting.sql", "003_prospecting.sql", "004_prospecting.sql", "005_prospecting.sql"]);
    for (const file of files) {
      const sql = readFileSync(new URL(file, dir), "utf8");
      for (const statement of splitSqlStatements(sql)) validateMigrationStatement(statement, NAMESPACE);
    }
  });
});

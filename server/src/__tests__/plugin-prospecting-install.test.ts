// PAR-20827 (W1-11): Prospecting 0.1.0 installs beside Campaigns through the host's production migration path, and
// uninstalling it (soft and hard) leaves Campaigns' plugin row, migrations and namespace exactly as they were.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, pluginMigrations, plugins } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { derivePluginDatabaseNamespace, pluginDatabaseService } from "../services/plugin-database.js";
import { pluginRegistryService } from "../services/plugin-registry.js";
// Real manifests by relative path, as plugin-core-read-manifests.test.ts does: server/package.json does not change.
import campaigns from "../../../packages/plugins/plugin-campaigns/src/manifest.js";
import prospecting from "../../../packages/plugins/plugin-prospecting/src/manifest.js";

const pluginsRoot = fileURLToPath(new URL("../../../packages/plugins/", import.meta.url));
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("Prospecting install and uninstall beside Campaigns", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-prospecting-install-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function install(manifest: PaperclipPluginManifestV1, dir: string, installOrder: number): Promise<string> {
    const id = randomUUID();
    await db.insert(plugins).values({
      id, pluginKey: manifest.id, packageName: `@partnersinbiz/${dir}`, version: manifest.version, apiVersion: manifest.apiVersion,
      categories: manifest.categories, manifestJson: manifest, status: "installed", installOrder,
    });
    await pluginDatabaseService(db).applyMigrations(id, manifest, path.join(pluginsRoot, dir));
    return id;
  }

  const tables = async (namespace: string) =>
    Array.from(await db.execute(sql`SELECT table_name FROM information_schema.tables WHERE table_schema = ${namespace} ORDER BY table_name`) as Iterable<{ table_name: string }>).map((r) => r.table_name);
  const applied = async (pluginId: string) =>
    (await db.select().from(pluginMigrations).where(and(eq(pluginMigrations.pluginId, pluginId), eq(pluginMigrations.status, "applied")))).map((m) => m.migrationKey).sort();

  it("applies 001_prospecting.sql with the production validator, and an uninstall leaves Campaigns untouched", async () => {
    const campaignsId = await install(campaigns, "plugin-campaigns", 1);
    const campaignsNs = derivePluginDatabaseNamespace(campaigns.id, campaigns.database?.namespaceSlug);
    const campaignsBefore = { tables: await tables(campaignsNs), migrations: await applied(campaignsId) };
    expect(campaignsBefore.tables).toContain("campaigns");

    const prospectingId = await install(prospecting, "plugin-prospecting", 2);
    const ns = derivePluginDatabaseNamespace(prospecting.id, prospecting.database?.namespaceSlug);
    expect(ns).toBe("plugin_prospecting_8ed884ee55");
    // 002 (PAR-20840) only adds candidates columns and an index, so the table list stays as 001 left it.
    expect(await applied(prospectingId)).toEqual(["001_prospecting.sql", "002_prospecting.sql"]);
    expect(await tables(ns)).toEqual(["candidates", "crm_companies", "crm_contacts", "icps", "source_runs", "suppressed_addresses", "suppressed_domains", "tombstones"]);
    const index = Array.from(await db.execute(sql`SELECT indexdef FROM pg_indexes WHERE schemaname = ${ns} AND indexname = 'candidates_icp_email'`) as Iterable<{ indexdef: string }>);
    expect(index[0]?.indexdef).toMatch(/UNIQUE INDEX candidates_icp_email .*\(icp_id, lower\(email\)\)/);

    // Soft uninstall (the default), then a hard one: Campaigns' row, migrations and tables stay as they were.
    await pluginRegistryService(db).uninstall(prospectingId);
    expect((await db.select().from(plugins).where(eq(plugins.id, prospectingId)))[0]?.status).toBe("uninstalled");
    await pluginRegistryService(db).uninstall(prospectingId, true);
    expect(await db.select().from(plugins).where(eq(plugins.id, prospectingId))).toEqual([]);
    expect((await db.select().from(plugins).where(eq(plugins.id, campaignsId)))[0]?.status).toBe("installed");
    expect({ tables: await tables(campaignsNs), migrations: await applied(campaignsId) }).toEqual(campaignsBefore);
  }, 60_000);
});

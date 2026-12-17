/**
 * Access guard, native Plugin Settings schema, and UI hook hygiene for Books & KDP.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { assertPluginAccess } from "@partnersinbiz/pib-plugin-kit/access-testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { BOOKS_ACCESS_TABLE } from "../src/access-table.js";
import { NAMESPACE } from "../src/namespace.js";
import { instanceConfigSchema, loadBooksSettings, mergeConnectorWithSettings } from "../src/config.js";

const SRC = fileURLToPath(new URL("../src", import.meta.url));
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
  });

describe("Books & KDP access guard & native settings", () => {
  it("every action, tool and API route goes through the guard and the table; switch off passes, enforce refuses", async () => {
    const harness = createTestHarness({ manifest });
    await assertPluginAccess({
      harness,
      setup: plugin.definition.setup,
      onApiRequest: plugin.definition.onApiRequest!,
      manifest,
      table: BOOKS_ACCESS_TABLE,
      srcDir: SRC,
    });
  });

  it("decide-ad-proposal records the decider from the kit's one reader: never the person core still sends for a none or agent_service run (PAR-17089)", async () => {
    const CO = "b0000000-0000-4000-8000-000000000001";
    const OWNER = "b0000000-0000-4000-8000-000000000011";
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);
    const deciders: unknown[] = [];
    // The proposal update is the one write; no row comes back, so the action ends "Proposal not found." after it.
    (harness.ctx as { db: unknown }).db = {
      namespace: NAMESPACE,
      execute: async (sql: string, params?: unknown[]) => {
        if (/amazon_ad_proposals/.test(sql)) deciders.push(params?.[3]);
        return { rowCount: 0 };
      },
      query: async () => [],
    };
    const decide = (actor: Record<string, unknown>) =>
      harness.performAction("decide-ad-proposal", { companyId: CO, proposalId: "p-1", decision: "approved" }, { companyId: CO, actor: actor as never }).catch(() => undefined);
    const sent = (kind: string, people: string[]) => ({ onBehalfOfUserId: OWNER, onBehalfOfRestricted: false, onBehalfOfKind: kind, onBehalfOfOrigin: null, onBehalfOfPeople: people });
    await decide({ type: "agent", agentId: "a-1", runId: "r-1", ...sent("none", [OWNER]) });
    await decide({ type: "agent", agentId: "a-1", runId: "r-1", ...sent("agent_service", []) });
    await decide({ type: "user", userId: OWNER, ...sent("person", [OWNER]) });
    expect(deciders).toEqual(["board", "board", OWNER]);
  });

  it("only src/ui/actions.ts imports usePluginAction; no page file calls usePluginData", () => {
    const uiFiles = files(join(SRC, "ui"));
    const directAction = uiFiles
      .filter((f) => relative(SRC, f) !== join("ui", "actions.ts"))
      .filter((f) => /\busePluginAction\b/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f));
    const directData = uiFiles
      .filter((f) => /\busePluginData\b/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f));
    expect(directAction).toEqual([]);
    expect(directData).toEqual([]);
  });

  it("declares instanceConfigSchema with secret pickers for Keepa/Rainforest and Amazon Ads LWA", () => {
    const schema = instanceConfigSchema();
    expect(manifest.instanceConfigSchema).toEqual(schema);
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    expect(props.kdp).toBeDefined();
    expect(props.research).toBeDefined();
    expect(props.amazonAds).toBeDefined();

    const merged = mergeConnectorWithSettings(
      {
        companyId: "co-1",
        kdpAccountLabel: "",
        defaultMarketplace: "US",
        researchProvider: "manual",
        researchApiKeyRef: "",
        amazonAdsProfileId: "",
        amazonAdsClientId: "",
        amazonAdsRefreshTokenRef: "",
        amazonAdsRegion: "NA",
        browserAssistEnabled: true,
        autoRankSync: false,
        dailyPublishCap: 3,
        lastRoyaltySyncAt: null,
        lastRankSyncAt: null,
        updatedAt: "2026-12-09T00:00:00Z",
      },
      {
        saved: true,
        studioGenerateFromBooks: false,
        kdp: { accountLabel: "PiB KDP", defaultMarketplace: "UK", browserAssistEnabled: true, dailyPublishCap: 2 },
        research: { provider: "keepa", apiKeyRef: "sec_keepa", autoRankSync: true },
        amazonAds: { region: "EU", profileId: "12345", clientId: "amzn1.client", clientSecretRef: "sec_cs", refreshTokenRef: "sec_rt" },
      },
    );
    expect(merged.kdpAccountLabel).toBe("PiB KDP");
    expect(merged.defaultMarketplace).toBe("UK");
    expect(merged.researchProvider).toBe("keepa");
    expect(merged.researchApiKeyRef).toBe("sec_keepa");
    expect(merged.amazonAdsRegion).toBe("EU");
    expect(merged.amazonAdsProfileId).toBe("12345");
    expect(merged.amazonAdsClientSecretRef).toBe("sec_cs");
    expect(merged.amazonAdsRefreshTokenRef).toBe("sec_rt");
    expect(merged.autoRankSync).toBe(true);
    expect(merged.dailyPublishCap).toBe(2);
  });
});

describe("studioGenerateFromBooks switch (PAR-20679)", () => {
  it("the actions that move money take the approve tier", () => {
    expect(BOOKS_ACCESS_TABLE["studio.generate"]).toEqual(BOOKS_ACCESS_TABLE["decide-ad-proposal"]);
    expect(BOOKS_ACCESS_TABLE["studio.estimate"]).not.toEqual(BOOKS_ACCESS_TABLE["studio.generate"]);
  });

  const withConfig = (value: unknown) => ({ config: { get: async () => value } }) as never;
  it("is a boolean setting, off by default; only a saved true turns it on", async () => {
    expect((instanceConfigSchema().properties as Record<string, { type?: string; default?: unknown }>).studioGenerateFromBooks).toMatchObject({ type: "boolean", default: false });
    expect((await loadBooksSettings(withConfig(null))).studioGenerateFromBooks).toBe(false);
    expect((await loadBooksSettings(withConfig({}))).studioGenerateFromBooks).toBe(false);
    expect((await loadBooksSettings(withConfig({ studioGenerateFromBooks: "true" }))).studioGenerateFromBooks).toBe(false);
    expect((await loadBooksSettings(withConfig({ studioGenerateFromBooks: true }))).studioGenerateFromBooks).toBe(true);
  });
});

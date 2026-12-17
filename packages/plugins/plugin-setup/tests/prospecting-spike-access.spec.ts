/**
 * SPIKE W1-02 (PAR-20817, never merged): what the kit entry `PIB_PLUGINS.prospecting` does to Setup's access switch.
 * Every other guarded plugin has confirmed rev 3; Prospecting is not installed, so it never reports.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { describe, expect, it } from "vitest";
import { ACCESS_PEERS, unconfirmedPlugins } from "../src/access-sync.js";

describe("W1-02: a PIB_PLUGINS entry joins GUARDED_PLUGINS", () => {
  it("an uninstalled Prospecting holds every company's enforce switch", async () => {
    const rows = ACCESS_PEERS.filter((k) => k !== "partnersinbiz.prospecting").map((k) => ({ company_id: "co", plugin_key: k, rev: 3, synced_at: new Date().toISOString() }));
    const ctx = { db: { namespace: "s", query: async () => rows } } as unknown as PluginContext;
    const missing = await unconfirmedPlugins(ctx, "co", 3);
    console.log(`[W1-02 setup] ACCESS_PEERS=${ACCESS_PEERS.length} unconfirmed=${JSON.stringify(missing)}`);
    expect(missing).toEqual(["partnersinbiz.prospecting"]);
  });
});

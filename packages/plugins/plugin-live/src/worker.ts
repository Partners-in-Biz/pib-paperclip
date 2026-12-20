import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import { createAccessGuard } from "@partnersinbiz/pib-plugin-kit";
import { ACCESS_TABLE } from "./access-table.js";
import { PLUGIN_ID } from "./namespace.js";
import { LIVE_TOOLS } from "./tools.js";

const NOT_BUILT = "Live Build View is not available yet: the gateway and the worker handlers are still being built (PAR-21208).";

const plugin = definePlugin({
  async setup(ctx) {
    // Every action and tool goes through the access guard; it also receives the grants Setup sends.
    const guard = createAccessGuard(ctx, { pluginKey: PLUGIN_ID, table: ACCESS_TABLE });
    // T6a scaffold: the keys exist so registration and the access table are proven; T6b writes the handlers.
    guard.action("live.token", async () => ({ ok: false, error: NOT_BUILT }));
    for (const tool of LIVE_TOOLS) {
      const { name, ...declaration } = tool;
      guard.tool(name, declaration, async () => ({ error: NOT_BUILT }));
    }
  },

  async onHealth() {
    // No gateway call here: the gateway is dark until Stage A.
    return { status: "ok", message: "Live Build View scaffold" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);

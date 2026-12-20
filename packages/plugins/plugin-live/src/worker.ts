import { definePlugin, runWorker } from "@paperclipai/plugin-sdk";
import { setupLive } from "./worker/setup.js";

const plugin = definePlugin({
  async setup(ctx) {
    // Every action and tool goes through the access guard (src/worker/setup.ts); it also receives the grants Setup sends.
    setupLive(ctx);
  },

  async onHealth() {
    // No gateway call here: the gateway is dark until Stage A.
    return { status: "ok", message: "Live Build View worker" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);

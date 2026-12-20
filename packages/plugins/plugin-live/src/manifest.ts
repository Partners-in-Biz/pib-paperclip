import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { instanceConfigSchema } from "./config.js";
import { PLUGIN_ID, PLUGIN_VERSION } from "./namespace.js";
import { LIVE_TOOLS } from "./tools.js";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Live Build View",
  description: "Watch an agent's build live on the task, pin what you want changed, and the agent picks it up.",
  author: "Partners in Biz",
  categories: ["ui", "automation"],
  instanceConfigSchema,
  // Stop-first: a new plugin with new capabilities (PIB-GUIDE). Streams and actions need no capability of their own.
  capabilities: [
    // The access guard: it reads the caller's role, keeps grants in plugin state and takes them from Setup by event and confirms them (events.emit).
    "access.members.read",
    "plugin.state.read",
    "plugin.state.write",
    // The plan's list (PAR-21208 rev 5, T6a).
    "events.subscribe",
    "events.emit",
    "issue.comments.create",
    "issue.attachments.write",
    "issues.read",
    "secrets.read-ref",
    // T6b: the task's execution workspace path, where the preview starts (agent.run.started).
    "execution.workspaces.read",
    // Tools (live_note, live_pending_pins, live_ack_pin).
    "agent.tools.register",
    // Slots: the task card (taskDetailView) and the Stage page.
    "ui.detailTab.register",
    "ui.page.register",
  ],
  tools: LIVE_TOOLS,
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  ui: {
    slots: [
      {
        type: "taskDetailView",
        id: "live-task-card",
        displayName: "Live preview",
        exportName: "LiveTaskCard",
        entityTypes: ["issue"],
      },
      {
        type: "page",
        id: "live-stage",
        displayName: "Live Stage",
        exportName: "LiveStagePage",
        routePath: "live",
      },
    ],
  },
};

export default manifest;

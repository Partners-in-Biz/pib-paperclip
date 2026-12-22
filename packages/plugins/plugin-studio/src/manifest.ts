import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { DECISIONS_ROLLUP_JOB } from "@partnersinbiz/pib-plugin-kit";
import { instanceConfigSchema } from "./config.js";
import { NAMESPACE_SLUG, PLUGIN_ID, STUDIO_ASSET_CARD, STUDIO_CANVAS_CARD, STUDIO_EDIT_CARD, STUDIO_GENERATE_CARD, STUDIO_MEDIA_CARD } from "./namespace.js";
import { STUDIO_TOOLS } from "./tools.js";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.1.122",
  displayName: "Studio",
  description: "Creative assets and image and video generation for people and agents. Every file is saved to private storage and tied to a company, client, project and task. Credits are tracked per client, under monthly caps a company owner sets.",
  author: "Partners in Biz",
  categories: ["automation", "ui"],
  instanceConfigSchema: instanceConfigSchema(),
  capabilities: [
    "companies.read",
    "access.members.read",
    "database.namespace.migrate",
    "database.namespace.read",
    "database.namespace.write",
    "agent.tools.register",
    "projects.read",
    "issues.read",
    // PAR-15533: read the private board-chat thread this tool call's own run is bound to.
    "issues.read.run-bound-private",
    "issue.attachments.read",
    "issue.comments.create",
    "issues.wakeup",
    "issues.create",
    "agents.read",
    "secrets.read-ref",
    "plugin.state.read",
    "plugin.state.write",
    "http.outbound",
    "jobs.schedule",
    "events.subscribe",
    "events.emit",
    // PAR-16292: report each credit ledger row to the company finance ledger.
    "finance.events.create",
    "ui.page.register",
    "ui.sidebar.register",
    "ui.detailTab.register",
    // PAR-21341: the brand palette panel applies the board's client colours as the board theme (core PAR-21340).
    "canvas.theme.write",
  ],
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  database: {
    namespaceSlug: NAMESPACE_SLUG,
    migrationsDir: "migrations",
    coreReadTables: ["heartbeat_runs"],
  },
  tools: STUDIO_TOOLS,
  jobs: [
    { ...DECISIONS_ROLLUP_JOB },
    {
      jobKey: "process-queue",
      displayName: "Process generations",
      description: "Submits queued generations, checks running ones and saves finished files.",
      schedule: "* * * * *",
    },
    {
      jobKey: "process-renders",
      displayName: "Process video renders",
      description: "Starts the next queued video render, keeps the running one alive and recovers renders a stopped worker left behind.",
      schedule: "* * * * *",
    },
    {
      jobKey: "sync-finance",
      displayName: "Report spend to Finance",
      description: "Sends new credit ledger rows to the company's finance ledger, oldest first, 50 at a time.",
      schedule: "* * * * *",
    },
    {
      jobKey: "sweep-local-files",
      displayName: "Remove local copies",
      description: "Removes the local copies of assets that agents opened more than a day ago.",
      schedule: "23 * * * *",
    },
  ],
  ui: {
    slots: [
      { type: "page", id: "studio-page", displayName: "Studio", exportName: "StudioPage", routePath: "studio" },
      { type: "page", id: "studio-canvas", displayName: "Studio canvas", exportName: "StudioCanvasPage", routePath: "studio-canvas" },
      { type: "page", id: "studio-editor", displayName: "Studio video editor", exportName: "StudioEditorPage", routePath: "studio-editor" },
      { type: "sidebar", id: "studio-sidebar", displayName: "Studio", exportName: "StudioSidebar", order: 42 },
      // Planning Canvas (PAR-14280): the card of an embed node { plugin: PLUGIN_ID, type: "studio-media" }, and the
      // board's library panel. Both need only ui.sidebar.register (plan PAR-14257 C).
      { type: "canvasNode", id: STUDIO_MEDIA_CARD, displayName: "Studio media", exportName: "StudioCanvasCard" },
      // The generate card (PAR-14281): model, estimate and confirm, queue state; the output is its own studio-media card.
      { type: "canvasNode", id: STUDIO_GENERATE_CARD, displayName: "Studio generate", exportName: "StudioGenerateCard" },
      { type: "canvasNode", id: STUDIO_ASSET_CARD, displayName: "Studio asset", exportName: "StudioAssetCard", entityCard: { kind: "asset", search: true, related: false } },
      { type: "canvasNode", id: STUDIO_CANVAS_CARD, displayName: "Studio canvas", exportName: "StudioBoardCard", entityCard: { kind: "studio", search: true, related: false } },
      { type: "canvasNode", id: STUDIO_EDIT_CARD, displayName: "Video edit", exportName: "StudioVideoEditCard", entityCard: { kind: "edit", search: true, related: false } },
      { type: "canvasPanel", id: "studio-board-library", displayName: "Studio library", exportName: "StudioBoardLibrary" },
      // PAR-21341: the board's client colours as the board theme. Core resolves the board for `board-brand-palette`.
      { type: "canvasPanel", id: "studio-brand-palette", displayName: "Brand colours", exportName: "StudioBrandPalette", boardActions: ["board-brand-palette"] },
      {
        type: "taskSidePanelTab",
        id: "studio-task-library",
        displayName: "Studio",
        exportName: "StudioTaskLibrary",
        entityTypes: ["issue"],
        sidePanelTab: { visibilityDataKey: "task.studio.tab-visible" },
      },
    ],
  },
};

export default manifest;

import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { COCKPIT_ROUTE, SETUP_STATUS_ROUTE } from "@partnersinbiz/pib-plugin-kit";
import { instanceConfigSchema } from "./config.js";
import { BOOKS_PROJECT_KEY, PLUGIN_ID, PLUGIN_VERSION } from "./namespace.js";
import { SKILLS } from "./skills.js";
import { BOOKS_TOOLS } from "./tools.js";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Books & KDP",
  description:
    "Manage an agent-operated Amazon KDP publishing empire: imprints, series & read-through funnels, box-set bundles, live Amazon keyword & BSR research, Nano Banana 3 comic & illustrated storyboards, KDP cover/spine calculator, compliance preflight, pib-browser KDP draft staging, Amazon Ads optimization proposals, Planning Canvas cards, and Real ACoS P&L.",
  author: "Partners in Biz",
  categories: ["connector", "automation", "ui"],
  instanceConfigSchema: instanceConfigSchema(),
  capabilities: [
    "companies.read",
    "access.members.read",
    "database.namespace.migrate",
    "database.namespace.read",
    "database.namespace.write",
    "agent.tools.register",
    "skills.managed",
    "projects.managed",
    "projects.read",
    "issues.read",
    "issues.create",
    "issues.update",
    "secrets.read-ref",
    "jobs.schedule",
    "plugin.state.read",
    "plugin.state.write",
    "events.subscribe",
    "events.emit",
    "api.routes.register",
    "ui.page.register",
    "ui.sidebar.register",
  ],
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  database: { namespaceSlug: "books", migrationsDir: "migrations", coreReadTables: ["heartbeat_runs"] },
  tools: BOOKS_TOOLS,
  jobs: [
    {
      jobKey: "sync-kdp-ranks",
      displayName: "Sync KDP BSR & review ranks",
      description: "Daily read-only check of published catalog ASINs via configured Keepa/Rainforest research provider and managed skill sync.",
      schedule: "15 6 * * *",
    },
  ],
  apiRoutes: [
    { ...SETUP_STATUS_ROUTE },
    { ...COCKPIT_ROUTE },
  ],
  projects: [
    {
      projectKey: BOOKS_PROJECT_KEY,
      displayName: "Books & KDP Publishing",
      description: "Managed publishing pipeline for PiB's own imprints, series, comics, illustrated books, translations, and box-set bundles.",
      status: "in_progress",
      color: "#d97706",
    },
  ],
  skills: SKILLS.map((skill) => ({
    skillKey: skill.skillKey,
    displayName: skill.displayName,
    slug: skill.slug,
    description: skill.description,
    markdown: skill.markdown,
    files: skill.files,
  })),
  ui: {
    slots: [
      { type: "page", id: "books-page", displayName: "Books & KDP", exportName: "BooksPage", routePath: "books" },
      { type: "sidebar", id: "books-sidebar", displayName: "Books & KDP", exportName: "BooksSidebar", order: 46 },
      // Planning Canvas: the card of an embed node { plugin, type: <slot id>, assetId: <record id> }.
      { type: "canvasNode", id: "card-book", displayName: "Book", exportName: "BookCanvasCard", entityCard: { kind: "book", search: true, related: true } },
      { type: "canvasNode", id: "card-series", displayName: "Series", exportName: "SeriesCanvasCard", entityCard: { kind: "series", search: true, related: true } },
      { type: "canvasNode", id: "card-niche", displayName: "Niche research", exportName: "NicheCanvasCard", entityCard: { kind: "niche", search: true, related: false } },
      { type: "canvasNode", id: "card-pen-name", displayName: "Pen name", exportName: "PenNameCanvasCard", entityCard: { kind: "pen-name", search: true, related: true } },
    ],
  },
};

export default manifest;

import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { PROSPECTING_TOOLS } from "./tools.js";
import { NAMESPACE_SLUG, PLUGIN_ID, PLUGIN_VERSION } from "./namespace.js";

/**
 * Every capability wave 1 needs is declared here, in the stop-first release (W1-11), so the tickets after it
 * (tools W1-12, adapters W1-16, the skill W1-15, the retention job W1-24) ship without a new capability.
 * No `http.outbound` and no `secrets.read-ref`: nothing is bought or fetched from a vendor in wave 1 (Stage 4 adds them).
 */
export const CAPABILITIES = [
  "companies.read",
  // The kit access guard reads the caller's role.
  "access.members.read",
  "database.namespace.migrate",
  "database.namespace.read",
  "database.namespace.write",
  // CRM projection, contact.suppressed copy, erasure requests, Setup's access sync, Campaigns replies (W1-14).
  "events.subscribe",
  "events.emit",
  // Access copy and the erasure memo.
  "plugin.state.read",
  "plugin.state.write",
  // purge-candidates (W1-24).
  "jobs.schedule",
  // create-icp and the other agent tools (W1-12, W1-16).
  "agent.tools.register",
  // The pib-prospecting skill (W1-15).
  "skills.managed",
] as const;

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Prospecting",
  description: "Lead sourcing for Campaigns: ideal customer profiles, source runs and the candidate pool, checked against the CRM and suppressions. Sends nothing and buys nothing.",
  author: "Partners in Biz",
  categories: ["workspace"],
  capabilities: [...CAPABILITIES],
  entrypoints: { worker: "./dist/worker.js" },
  tools: PROSPECTING_TOOLS,
  database: { namespaceSlug: NAMESPACE_SLUG, migrationsDir: "migrations" },
};

export default manifest;

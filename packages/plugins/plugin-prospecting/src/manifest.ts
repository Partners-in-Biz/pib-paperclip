import type { JsonSchema, PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { DECISIONS_ROLLUP_JOB, decisionsRollupSettingSchema, jevConfigSchema, secretField } from "@partnersinbiz/pib-plugin-kit";
import { PROSPECTING_TOOLS } from "./tools.js";
import { SKILLS } from "./skills.js";
import { FIND_EMAILS_JOB_KEY, FIND_EMAILS_JOB_SCHEDULE, NATIVE_RUN_JOB_KEY, NATIVE_RUN_JOB_SCHEDULE, PURGE_JOB_KEY, PURGE_JOB_SCHEDULE } from "./jobs.js";
import { SPEND_SWEEP_JOB_KEY, SPEND_SWEEP_JOB_SCHEDULE } from "./spend.js";
import { NAMESPACE_SLUG, PLUGIN_ID, PLUGIN_VERSION } from "./namespace.js";

/**
 * Every capability wave 1 needs is declared here, in the stop-first release (W1-11), so the tickets after it
 * (tools W1-12, adapters W1-16, the skill W1-15, the retention job W1-24) ship without a new capability.
 * 0.5.0 (W1-19, a stop-first release) adds `http.outbound` and `secrets.read-ref` for one purpose: the scorer calls the Gemini
 * decision client with the company's own key. No lead vendor is called and nothing is bought in wave 1 (Stage 4).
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
  // The nightly Gemini Decisions spend rollup (PAR-21483 T3b). Stop-first.
  "finance.events.create",
  // create-icp and the other agent tools (W1-12, W1-16).
  "agent.tools.register",
  // The pib-prospecting skill (W1-15).
  "skills.managed",
  // The scorer (W1-19): the Gemini decision call, with the key from the company's settings.
  "secrets.read-ref",
  "http.outbound",
] as const;

const instanceConfigSchema: JsonSchema = {
  type: "object",
  title: "Prospecting settings",
  description: "Save these once for each company that scores leads. Without a key the scorer refuses and candidates stay new.",
  properties: {
    jev: jevConfigSchema() as unknown as JsonSchema,
    decisionsRollupEnabled: decisionsRollupSettingSchema(),
    // W2-08: the Companies House key, a secret ref only (the job refuses text here). Used only with nativeDiscovery live.
    companiesHouse: {
      type: "object",
      title: "Companies House",
      description: "Optional. The UK company register, for native:companies-house runs with native discovery set to live.",
      properties: { apiKey: secretField("Companies House API key", "A free REST API key from developer.company-information.service.gov.uk. Stored as a Paperclip secret.") as unknown as JsonSchema },
    },
    // W2-13: the MillionVerifier key (a secret ref only) and the day's rate for the credit price. Used only with nativeDiscovery live.
    millionVerifier: {
      type: "object",
      title: "MillionVerifier",
      description: "Optional. Verifies lead emails after a person accepted them, with native discovery set to live. One credit per check is reserved against the pilot spend cap.",
      properties: {
        apiKey: secretField("MillionVerifier API key", "The single API key from app.millionverifier.com/api. Stored as a Paperclip secret.") as unknown as JsonSchema,
        zarPerUsd: { type: "number", title: "ZAR per USD", description: "The day's rate used to price one credit (USD 37 per 10,000 credits), plus the card and VAT uplift." },
        fxDate: { type: "string", title: "Date of the rate", description: "YYYY-MM-DD." },
      },
    },
  },
};

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Prospecting",
  description: "Lead sourcing for Campaigns: ideal customer profiles, source runs and the candidate pool, checked against the CRM and suppressions. Sends nothing and buys nothing.",
  author: "Partners in Biz",
  categories: ["workspace"],
  capabilities: [...CAPABILITIES],
  instanceConfigSchema,
  entrypoints: { worker: "./dist/worker.js" },
  tools: PROSPECTING_TOOLS,
  skills: SKILLS,
  jobs: [
    { ...DECISIONS_ROLLUP_JOB },
    {
      jobKey: PURGE_JOB_KEY,
      displayName: "Purge old candidates",
      description: "Daily: deletes candidates nobody promoted into the CRM within 30 days of sourcing and keeps only the sha256 hash of their email, so they are not sourced again.",
      schedule: PURGE_JOB_SCHEDULE,
    },
    {
      jobKey: NATIVE_RUN_JOB_KEY,
      displayName: "Run queued native sources",
      description: "Every minute: works on queued native source runs (Companies House) under a lease, at most 4 minutes a tick, and stores company facts. Off unless a person set native discovery to fixtures or live.",
      schedule: NATIVE_RUN_JOB_SCHEDULE,
    },
    {
      jobKey: SPEND_SWEEP_JOB_KEY,
      displayName: "Release stale spend reservations",
      description: "Every 5 minutes: a lead-data spend reservation older than 15 minutes is released. The pilot counter gives back only the cents it counted.",
      schedule: SPEND_SWEEP_JOB_SCHEDULE,
    },
    {
      jobKey: FIND_EMAILS_JOB_KEY,
      displayName: "Find and verify lead emails",
      description: "Every 10 minutes: checks the address of accepted leads with MillionVerifier (the listed one, else up to 3 patterns), at most 3 attempts. Skips an ICP whose tranche approval is pending. Off unless a person set native discovery to fixtures or live; live reserves one credit per check.",
      schedule: FIND_EMAILS_JOB_SCHEDULE,
    },
  ],
  database: { namespaceSlug: NAMESPACE_SLUG, migrationsDir: "migrations" },
};

export default manifest;

import type { JsonSchema, PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { COCKPIT_ROUTE, DECISIONS_ROLLUP_JOB, decisionsRollupSettingSchema, jevConfigSchema, secretField, SETUP_STATUS_ROUTE, SKILL_SYNC_JOB } from "@partnersinbiz/pib-plugin-kit";
import { PLUGIN_ID } from "./namespace.js";
import { SKILLS } from "./skills.js";
import { ACCOUNTING_TOOLS } from "./tools.js";

const text = (title: string, description?: string): JsonSchema => (description ? { type: "string", title, description } : { type: "string", title });

const instanceConfigSchema: JsonSchema = {
  type: "object",
  title: "Accounting settings",
  description:
    "Partners in Biz's own books. Save once for the company: saving sets up the South African chart of accounts and lets the scheduled jobs (depreciation, FX rates, month-end) run.",
  properties: {
    legalName: text("Legal name", "As registered with CIPC; printed on the VAT201 export and the accountant pack."),
    vatNumber: text("VAT number"),
    vatCategory: {
      type: "string",
      title: "VAT category",
      description: "SARS tax period: A = two months ending Jan/Mar/…, B = two months ending Feb/Apr/…, C = monthly, D = six months, E = annual, none = not VAT-registered.",
      enum: ["A", "B", "C", "D", "E", "none"],
      default: "B",
    },
    financialYearEndMonth: { type: "integer", title: "Financial year-end month", description: "1 = January … 12 = December. SA companies often use 2 (February).", minimum: 1, maximum: 12, default: 2 },
    agentsMayAcceptCategorisation: {
      type: "boolean",
      title: "Agents may accept bank categorisation",
      description: "Let the Bookkeeper accept bank suggestions and categorise lines itself (an invoice or bill match only when it is exact). Off: it proposes, and a person accepts every line.",
      default: false,
    },
    reviewLedger: {
      type: "boolean",
      title: "Reviewer checks ledger approvals first",
      description: "On: a manual journal, bank reconciliation or VAT201 goes to the Reviewer before the owner, who sees the Reviewer's pass and approves last (needs a Reviewer in Setup → Team and 'Review work before a person approves' on). Off: they go straight to the owner.",
      default: true,
    },
    pdfPreRead: {
      type: "boolean",
      title: "Gemini pre-reads PDF bank statements",
      description: "On: an uploaded PDF statement (up to 12 pages) is read by Gemini first and the Bookkeeper gets a checked draft to import. The PDF goes to Google Gemini for the read and is deleted straight after. Needs a paid Gemini key in the Smart sorting field. Off: the Bookkeeper reads every PDF itself.",
      default: false,
    },
    jev: jevConfigSchema() as unknown as JsonSchema,
    decisionsRollupEnabled: decisionsRollupSettingSchema(),
    r2: {
      type: "object",
      title: "Private file storage (Cloudflare R2)",
      description:
        "A PRIVATE bucket (no public URL) for bank statements and accountant packs. Needed for statement files over 1 MB and large packs. Allow PUT from the Paperclip address in the bucket's CORS settings.",
      properties: {
        accountId: text("R2 account ID"),
        bucket: text("Bucket name"),
        accessKeyId: text("Access key ID"),
        secretAccessKey: secretField("Secret access key", "Stored as a Paperclip secret."),
        prefix: { type: "string", title: "Key prefix", default: "accounting" },
      },
    },
  },
};

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.7.0",
  displayName: "Accounting",
  description: "Partners in Biz's books: chart of accounts, journals every plugin posts to, bank reconciliation, VAT201, reports, assets and the accountant pack.",
  author: "Partners in Biz",
  categories: ["workspace", "automation"],
  instanceConfigSchema,
  capabilities: [
    "companies.read",
    // A3 (PAR-12643): the access guard reads the caller's role (ctx.access.members.list). A new capability: a stop-first deploy.
    "access.members.read",
    "database.namespace.migrate",
    "database.namespace.read",
    "database.namespace.write",
    "agent.tools.register",
    "skills.managed",
    "agents.read",
    "authorization.grants.read",
    "authorization.grants.write",
    "issues.read",
    "issues.create",
    "issues.update",
    "issues.wakeup",
    "issue.comments.create",
    "secrets.read-ref",
    "http.outbound",
    "plugin.state.read",
    "plugin.state.write",
    "jobs.schedule",
    // The nightly Gemini Decisions spend rollup (PAR-21483 T3b). Stop-first.
    "finance.events.create",
    "events.subscribe",
    "events.emit",
    "ui.page.register",
    "ui.sidebar.register",
    "api.routes.register",
  ],
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  // A3 (PAR-12643): heartbeat_runs is read-only; the access guard finds the acting person of a tool call. Stop-first.
  database: { namespaceSlug: "accounting", migrationsDir: "migrations", coreReadTables: ["issues", "heartbeat_runs"] },
  tools: ACCOUNTING_TOOLS,
  apiRoutes: [SETUP_STATUS_ROUTE, COCKPIT_ROUTE],
  jobs: [
    { ...DECISIONS_ROLLUP_JOB },
    {
      jobKey: "redeliver",
      displayName: "Deliver bank matches and check approvals",
      description: "Re-sends bank matches Billing has not answered, checks approval issues and links a newly hired Bookkeeper.",
      schedule: "*/5 * * * *",
    },
    {
      jobKey: "month-end",
      displayName: "Depreciation and month-end",
      description: "Posts depreciation up to last month, revalues open foreign-currency items at the last month end, opens the month-end close issue (for the Bookkeeper, else the Operator or the owner) and checks the journal audit chain.",
      schedule: "20 3 * * *",
    },
    {
      jobKey: "fx-rates",
      displayName: "Fetch FX rates",
      description: "Stores the day's reference rates to ZAR from frankfurter.app.",
      schedule: "30 16 * * *",
    },
    {
      jobKey: "pdf-read",
      displayName: "Pre-read PDF statements",
      description: "Reads one queued PDF bank statement with Gemini (when the company turned pdfPreRead on) and stores a checked draft CSV for the Bookkeeper.",
      schedule: "*/2 * * * *",
    },
    {
      jobKey: "gemini-sweep",
      displayName: "Gemini cleanup",
      description: "Deletes this plugin's Gemini uploads older than 10 minutes, per company with its own key.",
      schedule: "*/10 * * * *",
    },
    { ...SKILL_SYNC_JOB },
  ],
  skills: SKILLS,
  ui: {
    slots: [
      { type: "page", id: "accounting-page", displayName: "Accounting", exportName: "AccountingPage", routePath: "accounting" },
      { type: "sidebar", id: "accounting-sidebar", displayName: "Accounting", exportName: "AccountingSidebar", order: 43 },
    ],
  },
};

export default manifest;

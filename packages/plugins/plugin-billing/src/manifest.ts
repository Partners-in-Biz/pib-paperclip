import type { JsonSchema, PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { COCKPIT_ROUTE, DECISIONS_ROLLUP_JOB, decisionsRollupSettingSchema, jevConfigSchema, secretField, SETUP_STATUS_ROUTE, SKILL_SYNC_JOB, TAX_CODES } from "@partnersinbiz/pib-plugin-kit";
import { DEFAULT_DUNNING_STAGES, DEFAULT_EXPENSE_CATEGORIES, RECEIPT_MODEL_DEFAULT } from "./config.js";
import { PLUGIN_ID } from "./namespace.js";
import { SKILLS } from "./skills.js";
import { BILLING_TOOLS } from "./tools.js";

const text = (title: string, description?: string): JsonSchema =>
  description ? { type: "string", title, description } : { type: "string", title };

const instanceConfigSchema: JsonSchema = {
  type: "object",
  title: "Billing settings",
  description: "Save once for each Paperclip company that invoices. These details print on every invoice and quote.",
  properties: {
    defaultCurrency: { type: "string", title: "Default currency", default: "ZAR", minLength: 3, maxLength: 3 },
    vatRegistered: {
      type: "boolean",
      title: "VAT registered",
      default: true,
      description: "Switch off when the business is not registered for VAT: invoices and quotes then charge no VAT and need no VAT number.",
    },
    defaultTaxRate: { type: "number", title: "Default VAT rate (%)", default: 15, minimum: 0, maximum: 100 },
    defaultTaxCode: {
      type: "string",
      title: "Default VAT code for new lines",
      enum: Object.keys(TAX_CODES),
      default: "za_std_15",
      description: "za_std_15 is standard 15% VAT. When VAT registered is off, new lines are out of scope whatever this says.",
    },
    pricesIncludeVat: { type: "boolean", title: "Prices include VAT", default: false, description: "Off: line prices exclude VAT and VAT is added. On: line prices already include VAT." },
    defaultDueDays: { type: "integer", title: "Days until an invoice is due", default: 14, minimum: 0, maximum: 365 },
    invoiceNotes: text("Footer notes", "Printed at the bottom of invoices (terms, thank-you note)."),
    reportingCurrency: { type: "string", title: "Book (reporting) currency", default: "ZAR", minLength: 3, maxLength: 3, description: "Reports and journals convert foreign invoices to this currency with daily FX rates." },
    reviewerUserId: text("Who approves Billing (Paperclip user id)", "Send approvals (after the Reviewer), payment checks, bank matches, payments and credit notes agents ask for go to this person. Leave empty to use the company owner."),
    defaultHourlyRateMinor: { type: "integer", title: "Default hourly rate (cents)", default: 0, minimum: 0 },
    expenseCategories: {
      type: "array",
      title: "Expense categories",
      items: { type: "string" },
      default: DEFAULT_EXPENSE_CATEGORIES,
      description: "Used for expenses and bills; Accounting maps each to an account (expense:<category>).",
    },
    sender: {
      type: "object",
      title: "Your business (sender)",
      properties: {
        name: text("Business name"),
        address: text("Address", "Use new lines for each address line."),
        email: text("Billing email"),
        phone: text("Phone"),
        vatNumber: text("VAT number", "When set, documents are titled Tax invoice / Tax credit note."),
        registrationNumber: text("Company registration number"),
        logoUrl: text("Logo address", "An https link to your logo as a PNG or JPEG (up to 2 MB). It prints top left on invoices, quotes, credit notes and statements. Wide logos look best."),
        brandColor: text("Brand colour", "A hex colour such as #14304f for headings, the table header and the amount due. Empty: navy."),
      },
    },
    payment: {
      type: "object",
      title: "EFT payment details",
      properties: {
        bankName: text("Bank"),
        accountName: text("Account name"),
        accountNumber: text("Account number"),
        branchCode: text("Branch code"),
        accountType: text("Account type"),
        swift: text("SWIFT code"),
      },
    },
    numbering: {
      type: "object",
      title: "Numbering",
      properties: {
        mode: {
          type: "string",
          title: "Invoice numbers",
          enum: ["client", "sequential"],
          default: "client",
          description: "client: per-client prefix (LUM-001, Q-LUM-001, CN-LUM-001). sequential: INV-0001 / QTE-0001 / CN-0001. Existing numbers never change.",
        },
        digits: { type: "integer", title: "Digits after the prefix", default: 3, minimum: 1, maximum: 8 },
      },
    },
    email: {
      type: "object",
      title: "Email (through the Mailbox plugin)",
      description: "Approved invoices, quotes, credit notes, statements and reminders are sent from your connected Gmail by the Mailbox plugin.",
      properties: {
        enabled: { type: "boolean", title: "Email documents", default: true, description: "Off: an approved invoice is marked sent without an email (send it yourself)." },
        from: text("Send from (Mailbox account)", "Leave empty for the Mailbox's default account."),
        cc: text("Always copy (cc)", "Comma-separated addresses."),
        bcc: text("Always blind copy (bcc)"),
        signature: { type: "string", title: "Sign-off", maxLength: 2000, description: "Replaces 'Thank you, <business name>'." },
      },
    },
    r2: {
      type: "object",
      title: "Private document storage (Cloudflare R2)",
      description: "A PRIVATE bucket (no public URL) for invoice PDFs, statements, receipts and proofs of payment. Links are presigned and expire. Do not use the public social media bucket. The bucket's CORS must allow PUT from the Paperclip origin for uploads.",
      properties: {
        accountId: text("Account ID"),
        bucket: text("Bucket"),
        accessKeyId: text("Access key ID"),
        secretAccessKey: secretField("Secret access key") as JsonSchema,
        prefix: { type: "string", title: "Key prefix", default: "billing" },
      },
    },
    anthropic: {
      type: "object",
      title: "Receipt reading (Claude)",
      description: "Optional. Reads vendor, date, total and VAT from uploaded receipts. Without a key, people type them.",
      properties: {
        apiKey: secretField("Anthropic API key", "Stored as a Paperclip secret.") as JsonSchema,
        model: { type: "string", title: "Model", default: RECEIPT_MODEL_DEFAULT },
        extractReceipts: { type: "boolean", title: "Read receipts", default: true },
      },
    },
    jev: jevConfigSchema() as unknown as JsonSchema,
    decisionsRollupEnabled: decisionsRollupSettingSchema(),
    ledger: {
      type: "object",
      title: "Books (Accounting plugin)",
      properties: {
        enabled: { type: "boolean", title: "Post to Accounting", default: true, description: "Every invoice, payment, credit note, bill and expense is sent to the Accounting plugin as a journal." },
      },
    },
    payments: {
      type: "object",
      title: "Card and online payments (optional)",
      description:
        "EFT stays the default way to pay. Each provider below is OFF until you switch it on, and it works only when everything it needs is saved. Setup walks you through each step and checks them. When a provider is on, sent invoices and reminders carry a pay-online link, and a payment is recorded only when the provider's signed notification arrives.",
      properties: {
        publicBaseUrl: text("Public address of Paperclip", "For example https://paperclip.partnersinbiz.online (https only). The webhook addresses you give the provider are built from it."),
        clearingAccountCode: { type: "string", title: "Chart account for provider money", default: "1020", description: "Provider money sits here until the provider pays it out to the bank. Accounting 0.4 adds account 1020 for it. Categorise each payout bank line to this account." },
        payfast: {
          type: "object",
          title: "PayFast (South Africa)",
          description: "PayFast ITN is received as form posts on the plugin webhook route. Enable only after merchant credentials are set (Merchant ID, Merchant Key, and passphrase when used). ZAR only.",
          properties: {
            enabled: { type: "boolean", title: "Accept payments through PayFast", default: false },
            sandbox: { type: "boolean", title: "Use the PayFast sandbox (test mode)", default: false },
            merchantId: text("Merchant ID"),
            merchantKey: secretField("Merchant key", "Stored as a Paperclip secret."),
            passphrase: secretField("Passphrase", "The one set in PayFast's integration settings. Stored as a Paperclip secret. Leave empty when you set none there."),
            returnUrl: text("Thank-you page address (optional)", "Where PayFast sends the customer after paying."),
            cancelUrl: text("Cancel page address (optional)"),
          },
        },
        paypal: {
          type: "object",
          title: "PayPal",
          description: "PayPal Orders v2 checkout and signed webhooks. Enable only after the app client id, client secret and webhook id are set. Does not take ZAR (use PayFast for rand).",
          properties: {
            enabled: { type: "boolean", title: "Accept payments through PayPal", default: false },
            sandbox: { type: "boolean", title: "Use the PayPal sandbox (test mode)", default: false },
            clientId: secretField("Client id", "Stored as a Paperclip secret."),
            clientSecret: secretField("Client secret", "Stored as a Paperclip secret."),
            webhookId: secretField("Webhook id", "The id of the webhook endpoint registered in the PayPal app. Stored as a Paperclip secret."),
            returnUrl: text("Thank-you page address (optional)", "Where PayPal sends the customer after approving."),
            cancelUrl: text("Cancel page address (optional)"),
          },
        },
        mock: {
          type: "object",
          title: "Test provider (acceptance runs only)",
          description: "Makes pretend payment links that charge nothing, so the canary client can rehearse the whole money-in path. Leave off.",
          properties: { enabled: { type: "boolean", title: "Test provider", default: false } },
        },
      },
    },
    privacy: {
      type: "object",
      title: "Personal data (POPIA)",
      properties: {
        retentionYears: { type: "integer", title: "Years invoices are kept", default: 7, minimum: 5, maximum: 15, description: "How long the law makes you keep issued invoices (Companies Act s24: 7 years; tax law: 5). After an erasure request, the name and address on a person's invoices are removed when this period ends." },
      },
    },
    dunning: {
      type: "object",
      title: "Payment reminders",
      description: "On: each stage is emailed by itself every morning (09:00 SAST). Off: the Account Manager asks for each reminder and a person approves it. One reminder per stage per invoice, sent from the Mailbox. Clients can be opted out on the Billing page. Placeholders: {{invoiceNumber}} {{amount}} {{clientName}} {{dueDate}} {{daysOverdue}} {{businessName}}.",
      properties: {
        enabled: { type: "boolean", title: "Send reminders", default: false },
        attachInvoice: { type: "boolean", title: "Attach the invoice PDF", default: true },
        stages: {
          type: "array",
          title: "Stages",
          default: DEFAULT_DUNNING_STAGES,
          items: {
            type: "object",
            properties: {
              daysAfterDue: { type: "integer", title: "Days after the due date", minimum: 0 },
              subject: text("Subject"),
              body: { type: "string", title: "Message", maxLength: 4000 },
            },
          },
        },
      },
    },
  },
};

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.28.2",
  displayName: "Billing",
  description: "Invoices, quotes, credit notes, EFT proof of payment, bills, expenses, time and retainers. Agents draft and ask; a person approves sending and money.",
  author: "Partners in Biz",
  categories: ["automation"],
  instanceConfigSchema,
  capabilities: [
    "companies.read",
    "database.namespace.migrate",
    "database.namespace.read",
    "database.namespace.write",
    "agent.tools.register",
    "skills.managed",
    "jobs.schedule",
    // The nightly Gemini Decisions spend rollup (PAR-21483 T3b). Stop-first.
    "finance.events.create",
    "events.subscribe",
    "events.emit",
    "issues.read",
    "issues.create",
    "issues.update",
    "issues.wakeup",
    "issue.comments.create",
    // 0.9: the paid-invoice filing issue carries the invoice as an issue document. A new capability: a stop-first deploy.
    "issue.documents.write",
    "plugin.state.read",
    "plugin.state.write",
    "secrets.read-ref",
    "http.outbound",
    // 0.6: the provider webhooks (POST /api/plugins/partnersinbiz.billing/webhooks/stripe and /payfast). A new capability: a stop-first deploy.
    "webhooks.receive",
    "api.routes.register",
    "ui.page.register",
    "ui.sidebar.register",
    // 0.10: company preferences. Saving checks the caller is an owner or admin of the company (ctx.access.members.list). A new capability: a stop-first deploy.
    "access.members.read",
  ],
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  // A3 (PAR-12643): heartbeat_runs is read-only; the access guard finds the acting person of a tool call. Stop-first.
  database: { namespaceSlug: "billing", migrationsDir: "migrations", coreReadTables: ["issues", "heartbeat_runs"] },
  tools: BILLING_TOOLS,
  webhooks: [
    {
      endpointKey: "stripe",
      displayName: "Stripe payment notifications",
      description: "POST /api/plugins/partnersinbiz.billing/webhooks/stripe: Stripe's signed events (checkout.session.completed, async_payment_succeeded, async_payment_failed, charge.refunded). A delivery that fails its signature check records nothing.",
    },
    {
      endpointKey: "payfast",
      displayName: "PayFast payment notifications (ITN)",
      description: "POST /api/plugins/partnersinbiz.billing/webhooks/payfast: PayFast's ITN. Checked by signature, source address and a server confirmation. Host accepts form-urlencoded bodies.",
    },
    {
      endpointKey: "paypal",
      displayName: "PayPal payment notifications",
      description: "POST /api/plugins/partnersinbiz.billing/webhooks/paypal: PayPal's signed webhook events (PAYMENT.CAPTURE.COMPLETED, DENIED, REFUNDED). A delivery that fails verify-webhook-signature records nothing.",
    },
  ],
  jobs: [
    { ...DECISIONS_ROLLUP_JOB },
    {
      jobKey: "mark-overdue",
      displayName: "Mark overdue invoices",
      description: "Moves sent or viewed invoices past their due time to overdue, and reports setup status and Cockpit numbers.",
      schedule: "0 * * * *",
    },
    {
      jobKey: "run-recurring",
      displayName: "Run recurring invoices and retainers",
      description: "Creates the next invoice for each due recurring schedule and retainer subscription (drafts unless set to send).",
      schedule: "0 0 * * *",
    },
    {
      jobKey: "hosted-retainers",
      displayName: "Hosted client retainers",
      description: "On the first of the month, a draft invoice with one retainer line for each hosted client, priced from its plan label. Never sent.",
      schedule: "15 0 1 * *",
    },
    {
      jobKey: "redeliver",
      displayName: "Re-send to Mailbox and Accounting",
      description: "Re-sends emails and journals that have not been answered yet.",
      schedule: "*/5 * * * *",
    },
    {
      jobKey: "emit-open-items",
      displayName: "Share recent receivables and payables",
      description: "Re-sends invoices and bills changed in the last 30 minutes to Accounting for bank matching.",
      schedule: "*/15 * * * *",
    },
    {
      jobKey: "emit-open-items-all",
      displayName: "Share all open items (nightly)",
      description: "Re-sends every open invoice and bill to Accounting.",
      schedule: "40 1 * * *",
    },
    {
      jobKey: "dunning",
      displayName: "Send payment reminders",
      description: "Sends the due reminder stage for overdue invoices (only when reminders are on).",
      schedule: "0 7 * * *",
    },
    {
      jobKey: "fx-rates",
      displayName: "Fetch FX rates",
      description: "Stores today's exchange rates for reports and foreign-currency payments.",
      schedule: "15 6 * * *",
    },
    {
      jobKey: "drafts-to-send",
      displayName: "Drafts to send",
      description: "Keeps one \"Drafts to send\" issue for the Account Manager: invoices and quotes drafted over a day ago that nobody asked to send (closed when none). Also keeps the overdue issue current.",
      schedule: "30 4 * * *",
    },
    {
      jobKey: "overdue-invoices",
      displayName: "Overdue invoices (weekly)",
      description: "Every Monday: one \"Overdue invoices\" issue for the Account Manager with the next step for each overdue invoice.",
      schedule: "45 4 * * 1",
    },
    {
      jobKey: "privacy-retention",
      displayName: "Finish erasures when the retention period ends",
      description: "Nightly: after an approved erasure, the name and address Billing had to keep on the person's invoices are replaced once the period the law requires has passed.",
      schedule: "20 2 * * *",
    },
    { ...SKILL_SYNC_JOB },
    {
      jobKey: "post-missing-journals",
      displayName: "Post journals missed while Accounting was off",
      description: "Sends Accounting the journals of documents made while Accounting (or posting) was off. Safe to repeat.",
      schedule: "55 1 * * *",
    },
  ],
  skills: SKILLS,
  apiRoutes: [
    {
      routeKey: "invoice-grant",
      method: "POST",
      path: "/grants",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "body", key: "companyId" },
    },
    {
      // Read by the CRM client workspace: GET /api/plugins/partnersinbiz.billing/api/client-summary?companyId=&kind=&id=
      routeKey: "client-summary",
      method: "GET",
      path: "/client-summary",
      auth: "board",
      capability: "api.routes.register",
      companyResolution: { from: "query", key: "companyId" },
    },
    // Read by the Setup plugin: GET /api/plugins/partnersinbiz.billing/api/setup-status?companyId=
    { ...SETUP_STATUS_ROUTE },
    // Read by the Cockpit plugin: GET /api/plugins/partnersinbiz.billing/api/cockpit?companyId=
    { ...COCKPIT_ROUTE },
  ],
  ui: {
    slots: [
      { type: "page", id: "billing-page", displayName: "Billing", exportName: "BillingPage", routePath: "billing" },
      { type: "sidebar", id: "billing-sidebar", displayName: "Billing", exportName: "BillingSidebar", order: 42 },
      // A board card for one invoice (PAR-14420). The worker answers the three `canvas.cards.*` actions.
      { type: "canvasNode", id: "card-invoice", displayName: "Invoice", exportName: "BillingInvoiceCard", entityCard: { kind: "invoice", search: true, related: true } },
    ],
  },
};

export default manifest;

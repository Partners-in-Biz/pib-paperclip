/**
 * A real Postgres (embedded-postgres from the monorepo) behind a fake
 * PluginContext that enforces the host's SQL rules. Tests that need it skip
 * when embedded-postgres is not installed.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "../../src/namespace.js";
import { bindLikeHost, validateExecute, validateMigration, validateQuery } from "./sql-guard.js";
import { freePort } from "./free-port.js";

const here = fileURLToPath(new URL(".", import.meta.url));
/** Plugin root (overridable so scratch scripts that bundle this file still find it). */
const PLUGIN_ROOT = process.env.BILLING_PLUGIN_ROOT ?? join(here, "../..");
const EMBEDDED = join(PLUGIN_ROOT, "../../db/node_modules/embedded-postgres/dist/index.js");

type PgClient = { query: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>; connect: () => Promise<void>; end: () => Promise<void> };

export interface Harness {
  ctx: PluginContext;
  client: PgClient;
  emitted: Array<{ name: string; companyId: string; payload: unknown }>;
  documents: Map<string, { issueId: string; key: string; body: string; title?: string; format?: string }>;
  issues: Map<string, { id: string; companyId: string; title: string; description?: string; status: string; assigneeUserId?: string | null; assigneeAgentId?: string | null; originId?: string | null; projectId?: string | null; identifier?: string; createdAt?: string; actor?: { actorUserId?: string | null; actorAgentId?: string | null } | null }>;
  comments: Array<{ issueId: string; body: string }>;
  wakeups: string[];
  /** Each requestWakeup with its options: the cause a wake names (PAR-17088). */
  wakeOptions: Array<{ issueId: string; options: unknown }>;
  handlers: Map<string, Array<(event: PluginEvent) => Promise<void>>>;
  config: Map<string, Record<string, unknown>>;
  statements: string[];
  actions: Map<string, (params: Record<string, unknown>, context: unknown) => Promise<unknown>>;
  tools: Map<string, (params: unknown, run: unknown) => Promise<unknown>>;
  jobs: Map<string, (job: unknown) => Promise<void>>;
  state: Map<string, unknown>;
  /** The host's company members (`ctx.access.members.list`), for the access guard under `enforce`. */
  members: Array<{ companyId: string; principalType: "user"; principalId: string; status: string; membershipRole: string }>;
  call: <T = any>(action: string, params?: Record<string, unknown>, context?: unknown) => Promise<T>;
  runJob: (key: string) => Promise<void>;
  reset: () => Promise<void>;
  stop: () => Promise<void>;
  deliver: (name: string, companyId: string, payload: unknown, extra?: Partial<PluginEvent>) => Promise<void>;
}

type StateKey = { scopeKind?: string; scopeId?: string; namespace?: string; stateKey: string };
/** Like the host: state is keyed by scope, namespace and key. */
const stateId = (key: StateKey) => `${key.scopeKind ?? "instance"}:${key.scopeId ?? ""}:${key.namespace ?? ""}:${key.stateKey}`;

export async function embeddedAvailable(): Promise<boolean> {
  if (process.getuid?.() === 0) return false; // Postgres refuses to start as root
  try {
    await import(EMBEDDED);
    return true;
  } catch {
    return false;
  }
}

const TABLES_IN_ORDER = [
  "signed_acceptances", "payment_refunds", "payment_events", "payment_links", "erasures", "privacy_holds",
  "credit_applications", "payments", "credit_notes", "reminders", "pops", "invoice_lines", "invoice_grants", "recurring_invoices",
  "time_entries", "subscriptions", "retainer_plans", "bill_payments", "bill_lines", "bills", "quote_lines", "quotes", "invoices",
  "expenses", "numbering_counters", "number_claims", "client_prefixes", "outbox", "inbox", "decisions", "deliveries",
  "decision_issues", "fx_rates", "dunning_optouts", "crm_companies", "crm_contacts", "work_issues", "handoffs", "follow_ups",
  "partner_crm_bindings",
];

export async function startHarness(): Promise<Harness> {
  const { default: EmbeddedPostgres } = (await import(EMBEDDED)) as { default: new (opts: Record<string, unknown>) => { initialise: () => Promise<void>; start: () => Promise<void>; stop: () => Promise<void>; getPgClient: () => PgClient } };
  const dir = mkdtempSync(join(tmpdir(), "billing-pg-"));
  const port = await freePort();
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: "t", password: "t", port, persistent: false, onLog: () => {}, onError: () => {} });
  await pg.initialise();
  await pg.start();
  const client = pg.getPgClient();
  await client.connect();
  await client.query("SET TIME ZONE 'UTC'");
  await client.query(`CREATE SCHEMA ${NAMESPACE}`);
  const migrations = join(PLUGIN_ROOT, "migrations");
  for (const file of readdirSync(migrations).sort()) {
    const sql = readFileSync(join(migrations, file), "utf8");
    validateMigration(sql, NAMESPACE, ["issues"]);
    await client.query(sql);
  }

  const emitted: Harness["emitted"] = [];
  const issues: Harness["issues"] = new Map();
  const documents: Harness["documents"] = new Map();
  const comments: Harness["comments"] = [];
  const wakeups: Harness["wakeups"] = [];
  const wakeOptions: Harness["wakeOptions"] = [];
  const handlers: Harness["handlers"] = new Map();
  const config: Harness["config"] = new Map();
  const statements: string[] = [];
  const state = new Map<string, unknown>();
  const members: Harness["members"] = [];
  const actions: Harness["actions"] = new Map();
  const tools: Harness["tools"] = new Map();
  const jobs: Harness["jobs"] = new Map();
  let issueSeq = 0;
  // Every send stores its PDF in private R2 first (PAR-8201): answer R2 calls locally so no test reaches the network.
  // A test can still replace globalThis.fetch to make R2 fail.
  const passThrough = globalThis.fetch;
  const r2Fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.includes(".r2.cloudflarestorage.com") ? new Response() : passThrough(input, init);
  }) as typeof fetch;
  globalThis.fetch = r2Fetch;

  const run = async (sql: string, params: unknown[] = []) => {
    const bound = bindLikeHost(sql, params);
    statements.push(sql);
    return client.query(bound.sql, bound.values);
  };

  const ctx = {
    manifest: { id: "partnersinbiz.billing" },
    db: {
      namespace: NAMESPACE,
      query: async (sql: string, params: unknown[] = []) => {
        validateQuery(sql, NAMESPACE, ["issues"]);
        // Rows cross the host's JSON RPC: dates arrive as ISO strings.
        return JSON.parse(JSON.stringify((await run(sql, params)).rows));
      },
      execute: async (sql: string, params: unknown[] = []) => {
        validateExecute(sql, NAMESPACE);
        return { rowCount: (await run(sql, params)).rowCount ?? 0 };
      },
    },
    events: {
      emit: async (name: string, companyId: string, payload: unknown) => {
        emitted.push({ name, companyId, payload: JSON.parse(JSON.stringify(payload)) });
      },
      on: (name: string, fn: (event: PluginEvent) => Promise<void>) => {
        handlers.set(name, [...(handlers.get(name) ?? []), fn]);
        return () => undefined;
      },
    },
    issues: {
      create: async (input: { companyId: string; title: string; description?: string; status?: string; assigneeUserId?: string | null; assigneeAgentId?: string | null; originId?: string | null; projectId?: string | null; actor?: { actorUserId?: string | null; actorAgentId?: string | null } }) => {
        issueSeq += 1;
        const issue = { id: `issue-${issueSeq}`, companyId: input.companyId, title: input.title, description: input.description, status: input.status ?? "todo", assigneeUserId: input.assigneeUserId ?? null, assigneeAgentId: input.assigneeAgentId ?? null, originId: input.originId ?? null, projectId: input.projectId ?? null, actor: input.actor ?? null, identifier: `PIB-${issueSeq}`, createdAt: new Date().toISOString() };
        issues.set(issue.id, issue);
        return issue;
      },
      get: async (id: string) => issues.get(id) ?? null,
      list: async (filter: { companyId: string; originId?: string; limit?: number }) =>
        [...issues.values()].filter((issue) => issue.companyId === filter.companyId && (!filter.originId || issue.originId === filter.originId)).slice(0, filter.limit ?? 50),
      documents: {
        upsert: async (input: { issueId: string; key: string; body: string; title?: string; format?: string }) => {
          if (!issues.has(input.issueId)) throw new Error("no issue");
          documents.set(`${input.issueId}:${input.key}`, input);
          return input;
        },
      },
      update: async (id: string, patch: { status?: string }) => {
        const issue = issues.get(id);
        if (!issue) throw new Error("no issue");
        Object.assign(issue, patch);
        return issue;
      },
      createComment: async (issueId: string, body: string) => {
        if (!issues.has(issueId)) throw new Error("no issue");
        comments.push({ issueId, body });
        return { id: `comment-${comments.length}`, issueId, body };
      },
      requestWakeup: async (issueId: string, _companyId?: string, options?: unknown) => {
        wakeups.push(issueId);
        wakeOptions.push({ issueId, options });
        return { queued: true };
      },
    },
    companies: {
      get: async (id: string) => ({ id, name: "Partners in Biz", issuePrefix: "PIB" }),
      // The host's company list: the test company plus one that never saved Billing settings.
      list: async () => [{ id: COMPANY, name: "Partners in Biz", issuePrefix: "PIB" }, { id: "33333333-3333-3333-3333-333333333333", name: "Other", issuePrefix: "OTH" }],
    },
    config: { get: async (companyId: string) => config.get(companyId) ?? {} },
    secrets: { resolve: async (ref: { secretId: string }) => `secret-${ref.secretId}` },
    state: {
      get: async (key: StateKey) => state.get(stateId(key)) ?? null,
      set: async (key: StateKey, value: unknown) => {
        state.set(stateId(key), value);
      },
    },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    access: { members: { list: async (input: { companyId: string }) => members.filter((m) => m.companyId === input.companyId) } },
    actions: { register: (key: string, fn: (params: Record<string, unknown>, context: unknown) => Promise<unknown>) => actions.set(key, fn) },
    tools: { register: (name: string, _decl: unknown, fn: (params: unknown, run: unknown) => Promise<unknown>) => tools.set(name, fn) },
    jobs: { register: (key: string, fn: (job: unknown) => Promise<void>) => jobs.set(key, fn) },
    skills: { managed: { reconcile: async () => ({}), reset: async () => ({}) } },
  } as unknown as PluginContext;

  return {
    ctx,
    client,
    emitted,
    issues,
    documents,
    comments,
    wakeups,
    wakeOptions,
    handlers,
    config,
    statements,
    actions,
    tools,
    jobs,
    state,
    members,
    async call(action, params = {}, context = userContext()) {
      const fn = actions.get(action);
      if (!fn) throw new Error(`No action ${action}`);
      return (await fn(params, context)) as never;
    },
    async runJob(key) {
      const fn = jobs.get(key);
      if (!fn) throw new Error(`No job ${key}`);
      await fn({ jobKey: key, runId: "run", trigger: "manual", scheduledAt: new Date().toISOString() });
    },
    async reset() {
      for (const name of TABLES_IN_ORDER) await client.query(`DELETE FROM ${NAMESPACE}.${name}`);
      emitted.length = 0;
      issues.clear();
      documents.clear();
      comments.length = 0;
      wakeups.length = 0;
      wakeOptions.length = 0;
      config.clear();
    },
    async stop() {
      if (globalThis.fetch === r2Fetch) globalThis.fetch = passThrough;
      await client.end();
      await pg.stop();
      rmSync(dir, { recursive: true, force: true });
    },
    async deliver(name, companyId, payload, extra = {}) {
      for (const fn of handlers.get(name) ?? []) {
        await fn({ eventId: `evt-${Math.random()}`, eventType: name as PluginEvent["eventType"], occurredAt: new Date().toISOString(), companyId, payload, ...extra });
      }
    },
  };
}

export const COMPANY = "11111111-1111-1111-1111-111111111111";

/** A private bucket for tests that send an invoice: the send needs its PDF stored first (PAR-6993). */
export const R2_SETTINGS = { accountId: "acc", bucket: "private-docs", accessKeyId: "AK", secretAccessKey: "sk-raw", prefix: "billing" };

export const SETTINGS = {
  defaultCurrency: "ZAR",
  defaultTaxRate: 15,
  defaultTaxCode: "za_std_15",
  defaultDueDays: 14,
  sender: { name: "Partners in Biz", vatNumber: "4123456789", email: "billing@pib.test" },
  payment: { bankName: "FNB", accountName: "PiB", accountNumber: "62000000000", branchCode: "250655" },
  email: { enabled: true },
  ledger: { enabled: true },
  r2: R2_SETTINGS,
};

export async function seedClient(h: Harness, input: { id: string; name: string; email?: string; kind?: "company" | "contact" }) {
  if ((input.kind ?? "contact") === "contact") {
    await h.client.query(
      `INSERT INTO ${NAMESPACE}.crm_contacts (id, company_id, name, emails, updated_at) VALUES ($1, $2, $3, $4, now())`,
      [input.id, COMPANY, input.name, input.email ? [input.email] : []],
    );
  } else {
    await h.client.query(`INSERT INTO ${NAMESPACE}.crm_companies (id, company_id, name, updated_at) VALUES ($1, $2, $3, now())`, [input.id, COMPANY, input.name]);
  }
}

export function userContext(companyId = COMPANY) {
  return { companyId, actor: { type: "user" as const, userId: "user-1", agentId: null, runId: null, companyId } };
}

export function agentContext(companyId = COMPANY) {
  return { companyId, actor: { type: "agent" as const, userId: null, agentId: "agent-1", runId: "run-1", companyId } };
}

/** The number an invoice holds now (a draft has none until its send claims one). */
export async function invoiceNumber(h: Harness, invoiceId: string): Promise<string | null> {
  const res = await h.client.query(`SELECT number FROM ${NAMESPACE}.invoices WHERE id = $1`, [invoiceId]);
  return (res.rows[0] as { number: string | null } | undefined)?.number ?? null;
}

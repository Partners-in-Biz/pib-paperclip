/**
 * A previewed SEO page a partner organization approves inside its own Paperclip (M6): offered once per page for a company client,
 * decided through the cockpit's own handler, idempotent under re-delivery. The previews table is the real one on embedded Postgres.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DECISION_SQL } from "../ops/preview-server/decision.mjs";
import { dispatch, HANDLERS, UI_ONLY_HANDLERS } from "../src/dispatch.js";
import { NAMESPACE } from "../src/namespace.js";
import type { Actor } from "../src/service/common.js";
import { previewRows } from "../src/service/preview.js";
import { BOARD_ONLY } from "../src/service/preview-decisions.js";
import { SEO_TOOLS } from "../src/tools.js";
import { seoHost, SPRINT, taskRow, type Row, type Route } from "./helpers/seo-host.js";
import { validateParams, validateRuntimeExecute, validateRuntimeQuery } from "./helpers/sql-guard.js";

const requireFromDb = createRequire(new URL("../../../db/package.json", import.meta.url));
interface Sql {
  unsafe<T = Row>(text: string, params?: unknown[]): Promise<T[] & { count: number }>;
  end(o?: { timeout?: number }): Promise<void>;
}
type Postgres = (url: string, o?: Record<string, unknown>) => Sql;
type EmbeddedDbHelper = {
  getEmbeddedPostgresTestSupport(): Promise<{ supported: boolean }>;
  startEmbeddedPostgresTestDatabase(prefix: string): Promise<{ connectionString: string; cleanup(): Promise<void> }>;
};
// The deploy host installs only this plugin's dependencies: when the db package or `postgres` is missing, these specs skip.
let postgres: Postgres = (() => { throw new Error("postgres is not installed"); }) as never;
let getEmbeddedPostgresTestSupport: EmbeddedDbHelper["getEmbeddedPostgresTestSupport"] = async () => ({ supported: false });
let startEmbeddedPostgresTestDatabase: EmbeddedDbHelper["startEmbeddedPostgresTestDatabase"] = async () => { throw new Error("embedded postgres is not available"); };
try {
  postgres = requireFromDb("postgres") as Postgres;
  // Loaded by path at run time: the db package is outside this plugin's tsconfig rootDir.
  const dbHelperPath = new URL("../../../db/src/test-embedded-postgres.ts", import.meta.url).pathname;
  ({ getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } = (await import(/* @vite-ignore */ dbHelperPath)) as EmbeddedDbHelper);
} catch {
  // keep the skipping stubs
}
const support = await getEmbeddedPostgresTestSupport();
const describePg = support.supported ? describe : describe.skip;
const MIGRATIONS = join(import.meta.dirname, "../migrations");
const SCHEMA = NAMESPACE;
const HOURS = 3_600_000;

const AUTO: Row = { ...SPRINT, client_signoff: "auto", change_policy: "pr_only", site_access: "wordpress", site_id: "site-1" };
const MANUAL: Row = { ...AUTO, client_signoff: "manual" };
const USER: Actor = { kind: "user", userId: "u1" };
const AGENT: Actor = { kind: "agent", agentId: "agent-1", runId: "run-1", responsibleUserId: "u1" };


import { applyPartnerPreviewDecision, offerPreviewsToPartner } from "../src/service/partner-approval.js";

describe("offering previews to a partner org", () => {
  const pages = [{ id: "a", title: "Home", pageUrl: "https://acme.co.za/", link: "https://preview.partnersinbiz.online/p/acme/a", why: "Clearer headline" }];
  const emitted = () => {
    const h = seoHost({ now: new Date().toISOString(), routes: [] });
    return { h, calls: () => (h.ctx.events.emit as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) => c[0] === "partner-approval.requested") };
  };

  it("announces each page of a company client once, with the preview link only as a fallback", async () => {
    const { h, calls } = emitted();
    const n = await offerPreviewsToPartner(h.env, { companyId: "co-1", clientKind: "company", clientRef: "crm-acme", siteName: "Acme" }, pages);
    expect(n).toBe(1);
    expect(calls()[0]![1]).toBe("co-1");
    expect(calls()[0]![2]).toMatchObject({ key: "seo_report:a", kind: "seo_report", originRef: "a", crmCompanyId: "crm-acme", previewUrl: pages[0]!.link });
  });

  it("announces nothing for a person or an unscoped sprint", async () => {
    const { h, calls } = emitted();
    expect(await offerPreviewsToPartner(h.env, { companyId: "co-1", clientKind: "contact", clientRef: "ct-1", siteName: "Acme" }, pages)).toBe(0);
    expect(await offerPreviewsToPartner(h.env, { companyId: "co-1", clientKind: null, clientRef: null, siteName: "Acme" }, pages)).toBe(0);
    expect(calls()).toEqual([]);
  });
});

describePg("a partner decision on a previewed page", () => {
  let pg: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let sql: Sql;

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("seo-decide-");
    sql = postgres(pg.connectionString, { max: 4, onnotice: () => undefined });
    await sql.unsafe(`CREATE SCHEMA ${SCHEMA}`);
    for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql")).sort()) await sql.unsafe(readFileSync(join(MIGRATIONS, f), "utf8"));
    await sql.unsafe(`ALTER TABLE ${SCHEMA}.previews DROP CONSTRAINT previews_sprint_id_fkey`);
  }, 120_000);
  afterAll(async () => {
    await sql?.end({ timeout: 2 });
    await pg?.cleanup();
  });

  const reset = () => sql.unsafe(`DELETE FROM ${SCHEMA}.previews`);
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  async function put(id: string, extra: Record<string, unknown> = {}) {
    const row = { company_id: "co-1", sprint_id: "sp-1", task_id: "t-1", issue_id: "iss-1", page_url: `https://acme.co.za/${id}/`, title: `Page ${id}`, html: "<html></html>", review_status: "passed", status: "pending", created_at: ago(3 * HOURS), expires_at: new Date(Date.now() + 24 * HOURS).toISOString(), ...extra };
    const cols = Object.keys(row);
    await sql.unsafe(`INSERT INTO ${SCHEMA}.previews (id, ${cols.join(", ")}) VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(", ")})`, [id, ...Object.values(row)]);
  }
  const one = async (id: string) => (await sql.unsafe(`SELECT * FROM ${SCHEMA}.previews WHERE id = $1`, [id]))[0]!;

  /**
   * The previews table is real; tasks answer from `tasks`, the sprint from `sprint`; other executes are recorded only.
   * `afterRead` runs once, right after the action's own read of the rows and before its UPDATE: another writer racing it.
   */
  function host(sprint: Row, opts: { tasks?: Record<string, Row>; routes?: Route[]; afterRead?: () => Promise<unknown> } = {}) {
    let raced = false;
    const tasks = opts.tasks ?? {
      "t-1": taskRow({ id: "t-1", issue_id: "iss-1", status: "blocked", assignee_kind: "client", task_type: "page-write" }),
      "t-2": taskRow({ id: "t-2", issue_id: "iss-2", status: "blocked", assignee_kind: "client", task_type: "page-write" }),
    };
    const h = seoHost({
      now: new Date().toISOString(),
      routes: [
        [/FROM plugin_seo_8099f8879a\.sprints WHERE/, () => [sprint]],
        [/FROM plugin_seo_8099f8879a\.sprint_tasks WHERE id = \$1/, (p) => (tasks[String(p[0])] ? [tasks[String(p[0])]!] : [])],
        ...(opts.routes ?? []),
      ],
    });
    const fakeQuery = h.ctx.db.query.bind(h.ctx.db);
    const fakeExecute = h.ctx.db.execute.bind(h.ctx.db);
    const real = (text: string) => new RegExp(`(FROM|UPDATE) ${SCHEMA}\\.previews`).test(text);
    const bind = (params: unknown[]) => params.map((x) => (typeof x === "string" && x.startsWith("[") ? JSON.parse(x) : x)) as never;
    const plain = (rows: unknown) => JSON.parse(JSON.stringify(rows)) as Row[];
    h.ctx.db.query = (async (text: string, params: unknown[] = []) => {
      if (!real(text)) return fakeQuery(text, params);
      validateRuntimeQuery(text, NAMESPACE, ["heartbeat_runs", "issue_comments"]);
      validateParams(text, params);
      const rows = plain(await sql.unsafe(text, bind(params)));
      if (opts.afterRead && !raced && text.includes("AS decided_text")) {
        raced = true;
        await opts.afterRead();
      }
      return rows;
    }) as never;
    h.ctx.db.execute = (async (text: string, params: unknown[] = []) => {
      if (!real(text)) return fakeExecute(text, params);
      validateRuntimeExecute(text, NAMESPACE);
      validateParams(text, params);
      h.executes.push({ sql: text, params });
      return { rowCount: (await sql.unsafe(text, bind(params))).count };
    }) as never;
    const locks = () => (h.ctx.events.emit as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) => c[0] === "site.write-approved");
    const audits = () => (h.ctx.logger.info as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) => String(c[0]).startsWith("SEO preview "));
    return { ...h, locks, audits };
  }
  const decided = (over: Record<string, unknown> = {}) => ({
    key: "seo_report:a", kind: "seo_report" as const, originRef: "a", decision: "approved" as const, note: null, decidedByUserId: "u-books",
    decidedAt: new Date().toISOString(), version: null, partnerCompanyId: "co-partner", partnerCompanyName: "Partners in Books", ...over,
  });

  it("approves through the cockpit handler, hands the task over once, and a re-delivery is already applied", async () => {
    await reset();
    await put("a");
    const h = host(AUTO);
    expect(await applyPartnerPreviewDecision(h.env, "co-1", decided())).toBe("applied");
    expect(await one("a")).toMatchObject({ status: "approved", decided_by: "partner:co-partner:u-books" });
    expect(h.wakeups).toEqual(["iss-1"]);
    expect(await applyPartnerPreviewDecision(h.env, "co-1", decided())).toBe("already_applied");
    expect(h.wakeups).toEqual(["iss-1"]);
  });

  it("records a request for changes with the partner's note", async () => {
    await reset();
    await put("a");
    const h = host(AUTO);
    expect(await applyPartnerPreviewDecision(h.env, "co-1", decided({ decision: "changes_requested", note: "Shorter headline" }))).toBe("applied");
    const row = await one("a");
    expect(row).toMatchObject({ status: "changes_requested" });
    expect(String(row.decision_note)).toContain("Shorter headline");
  });

  it("loses to a decision already made, ignores an unknown or another company's preview, and an unpassed review", async () => {
    await reset();
    await put("a", { status: "declined" });
    await put("b", { review_status: "pending" });
    const h = host(AUTO);
    expect(await applyPartnerPreviewDecision(h.env, "co-1", decided())).toBe("not_open");
    expect(await applyPartnerPreviewDecision(h.env, "co-1", decided({ originRef: "b" }))).toBe("not_open");
    expect(await one("b")).toMatchObject({ status: "pending" });
    expect(await applyPartnerPreviewDecision(h.env, "co-1", decided({ originRef: "nope" }))).toBe("gone");
    expect(await applyPartnerPreviewDecision(h.env, "co-other", decided())).toBe("gone");
  });
});

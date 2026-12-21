/**
 * Ad spend per client in the project cost report (PAR-21595, PAR-21483 T6) on a real Postgres with the host's SQL rules: Paid ads'
 * `ads.spend.daily` event as the worker wires it, a restated day replacing the stored value, a late older read ignored, malformed events
 * refused, the tenant fence, and the report rows of plan Q15 (`company:` on the client row, `contact:` on the contact-scope row, `own` on
 * "Own ad spend", never on a project row and client money never in the totals).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PIB_PLUGINS, pluginEvent, rememberClientProjects } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "../src/namespace.js";
import { ADS_SPEND_DAILY_EVENT } from "../src/ad-spend.js";
import { projectCostReport } from "../src/cost-report.js";
import { CONTACT_AD_SPEND, OWN_AD_SPEND } from "../src/cost-report-model.js";
import { COMPANY, OTHER_COMPANY, embeddedAvailable } from "./helpers/pg.js";
import { startWorlds, type Hybrid } from "./helpers/hybrid.js";

const available = await embeddedAvailable();
const d = available ? describe : describe.skip;

describe("CI runs this file", () => {
  it.runIf(Boolean(process.env.COCKPIT_REQUIRE_PG))("has embedded Postgres when it is required", () => expect(available).toBe(true));
});

const A = COMPANY;
const B = OTHER_COMPANY;
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const P = { velox: u(11) };
const I = { velox: u(21) };
const OP = "aaaaaaaa-0000-4000-8000-0000000000a1";
const NOW = "2027-01-02T09:00:00.000Z";
const EVENT = pluginEvent(PIB_PLUGINS.ads, ADS_SPEND_DAILY_EVENT);

d("client ad spend (Postgres)", () => {
  let worlds: Awaited<ReturnType<typeof startWorlds>>;
  beforeAll(async () => {
    worlds = await startWorlds();
  }, 120_000);
  afterAll(async () => {
    await worlds?.stop();
  });

  const make = () => worlds.make({ savedConfigs: { [A]: {} }, prefixes: { [A]: "PAR" } }, NOW);
  const send = (w: Hybrid, payload: Record<string, unknown>, companyId = A) => w.fire(EVENT, { companyId, payload });
  const stored = async (w: Hybrid) =>
    (await w.client.query(`SELECT company_id, scope_key, day::text AS day, currency, spend_minor::text AS spend FROM ${NAMESPACE}.client_ad_spend ORDER BY company_id, scope_key, day, currency`)).rows;

  it("one row per scope, day and currency; a restated day replaces the value; a late older read is ignored", async () => {
    const w = await make();
    await send(w, { scopeKey: "company:c1", day: "2026-12-05", currency: "zar", spendMinor: 10_000, asOf: "2026-12-05T12:00:00Z" });
    await send(w, { scopeKey: "company:c1", day: "2026-12-06", currency: "ZAR", spendMinor: 2_000, asOf: "2026-12-06T12:00:00Z" });
    // The platform restated the 5th (refunded invalid clicks): the full new value replaces the old one, never adds to it.
    await send(w, { scopeKey: "company:c1", day: "2026-12-05", currency: "ZAR", spendMinor: 9_500, asOf: "2026-12-07T12:00:00Z" });
    // An older read delivered late must not win.
    await send(w, { scopeKey: "company:c1", day: "2026-12-05", currency: "ZAR", spendMinor: 10_000, asOf: "2026-12-05T12:00:00Z" });
    // The same day sent again by the daily resend: the same value, still one row.
    await send(w, { scopeKey: "company:c1", day: "2026-12-06", currency: "ZAR", spendMinor: 2_000, asOf: "2026-12-08T04:41:00Z" });
    expect(await stored(w)).toEqual([
      { company_id: A, scope_key: "company:c1", day: "2026-12-05", currency: "ZAR", spend: "9500" },
      { company_id: A, scope_key: "company:c1", day: "2026-12-06", currency: "ZAR", spend: "2000" },
    ]);
  });

  it("refuses a malformed event (bad scope, day, currency or amount) and stores nothing", async () => {
    const w = await make();
    const ok = { scopeKey: "own", day: "2026-12-05", currency: "ZAR", spendMinor: 100 };
    for (const bad of [
      { ...ok, scopeKey: "project:p1" },
      { ...ok, scopeKey: "company:" },
      { ...ok, day: "2026-02-30" },
      { ...ok, day: "5 Dec" },
      { ...ok, currency: "RAND" },
      { ...ok, spendMinor: -5 },
      { ...ok, spendMinor: 1.5 },
      { ...ok, spendMinor: "100" },
    ]) await send(w, bad);
    await w.fire(EVENT, { companyId: "", payload: ok });
    expect(await stored(w)).toEqual([]);
  });

  it("report rows follow Q15 and ad spend is never on a project row; the other company sees none of it", async () => {
    const w = await make();
    await w.client.query(`INSERT INTO public.projects (id, company_id, name) VALUES ($1, $2, 'Velox')`, [P.velox, A]);
    await w.client.query(`INSERT INTO public.issues (id, company_id, identifier, title, status, project_id) VALUES ($1, $2, 'PAR-1', 'v', 'todo', $3)`, [I.velox, A, P.velox]);
    await w.client.query(
      `INSERT INTO public.heartbeat_runs (id, company_id, agent_id, status, started_at, finished_at, issue_id, usage_json) VALUES (gen_random_uuid(), $1, $2, 'succeeded', '2026-12-02T08:00:00Z', '2026-12-02T09:00:00Z', $3, '{"costUsd": 2}'::jsonb)`,
      [A, OP, I.velox],
    );
    await w.client.query(`INSERT INTO ${NAMESPACE}.crm_companies (id, company_id, name, lifecycle, updated_at) VALUES ('c1', $1, 'Velox Ltd', 'customer', now()), ('c2', $1, 'Ads Only Co', 'customer', now())`, [A]);
    await rememberClientProjects(w.ctx, A, { clientKind: "company", clientRef: "c1", projectIds: [P.velox], updatedAt: NOW });

    // December: client c1 in ZAR on two days, c2 (no project) in USD, two contact scopes, our own ads; outside December; the other company.
    await send(w, { scopeKey: "company:c1", day: "2026-12-01", currency: "ZAR", spendMinor: 10_000 });
    await send(w, { scopeKey: "company:c1", day: "2026-12-31", currency: "ZAR", spendMinor: 5_050 });
    await send(w, { scopeKey: "company:c2", day: "2026-12-10", currency: "USD", spendMinor: 700 });
    await send(w, { scopeKey: "company:gone", day: "2026-12-10", currency: "ZAR", spendMinor: 300 });
    await send(w, { scopeKey: "contact:k1", day: "2026-12-03", currency: "ZAR", spendMinor: 1_000 });
    await send(w, { scopeKey: "contact:k2", day: "2026-12-04", currency: "ZAR", spendMinor: 250 });
    await send(w, { scopeKey: "own", day: "2026-12-09", currency: "ZAR", spendMinor: 40_000 });
    await send(w, { scopeKey: "company:c1", day: "2026-11-30", currency: "ZAR", spendMinor: 99_999 });
    await send(w, { scopeKey: "company:c1", day: "2027-01-01", currency: "ZAR", spendMinor: 88_888 });
    await send(w, { scopeKey: "company:c1", day: "2026-12-05", currency: "ZAR", spendMinor: 777_777 }, B);

    const { report, markdown, csv } = await projectCostReport(w.env, A, "2026-12");
    const byLabel = (label: string) => report.rows.find((r) => r.label === label);

    // Never on a project row.
    for (const r of report.rows.filter((x) => x.kind === "project")) expect(r).toMatchObject({ mediaSpend: {}, ownAdSpend: {} });
    expect(byLabel("Velox")).toMatchObject({ runs: 1, mediaSpend: {}, ownAdSpend: {} });
    // company: on that client's row (its project figures too); a client with ad spend only still has a row; an unknown company gets one.
    expect(byLabel("Velox Ltd")).toMatchObject({ kind: "client", key: "company:c1", runs: 1, mediaSpend: { ZAR: 15_050 }, ownAdSpend: {} });
    expect(byLabel("Ads Only Co")).toMatchObject({ kind: "client", key: "company:c2", runs: 0, mediaSpend: { USD: 700 } });
    expect(report.rows.find((r) => r.key === "company:gone")).toMatchObject({ kind: "client", label: "CRM company gone (name not readable)", mediaSpend: { ZAR: 300 } });
    // contact: one row, each contact in the CSV.
    expect(byLabel(CONTACT_AD_SPEND)).toMatchObject({ kind: "contact_ads", mediaSpend: { ZAR: 1_250 } });
    expect(report.contactScopes.map((r) => [r.key, r.mediaSpend])).toEqual([
      ["contact:k1", { ZAR: 1_000 }],
      ["contact:k2", { ZAR: 250 }],
    ]);
    // own: its own row and column; in the totals, never in cash.
    expect(byLabel(OWN_AD_SPEND)).toMatchObject({ kind: "own_ads", ownAdSpend: { ZAR: 40_000 }, mediaSpend: {}, cashUsd: 0, cashOther: {} });
    expect(report.totals).toMatchObject({ ownAdSpend: { ZAR: 40_000 }, cashUsd: 0, cashOther: {}, runs: 1 });

    // Rendering: ZAR 150.50 on the client row, ZAR 400.00 own; nothing of November, January or company B.
    expect(markdown).toContain("| Client: Velox Ltd | 1.00 | 1 | $2.00 | $0.00 | - | 0 | 0 | ZAR 150.50 | - |");
    expect(markdown).toContain(`| ${OWN_AD_SPEND} | 0.00 | 0 | $0.00 | $0.00 | - | 0 | 0 | - | ZAR 400.00 |`);
    expect(markdown).toContain("| Velox | 1.00 | 1 | $2.00 | $0.00 | - | 0 | 0 | - | - |");
    expect(markdown).not.toContain("not yet attributed");
    const lines = csv.split("\r\n");
    expect(lines[0]!.endsWith(",client_media_spend,own_ad_spend")).toBe(true);
    expect(lines.filter((l) => l.startsWith("contact_ads,"))).toEqual([
      `contact_ads,contact:k1,"${CONTACT_AD_SPEND}: contact:k1",0.00,0,0.00,0.00,,,0,0,ZAR 10.00,`,
      `contact_ads,contact:k2,"${CONTACT_AD_SPEND}: contact:k2",0.00,0,0.00,0.00,,,0,0,ZAR 2.50,`,
    ]);
    expect(lines.find((l) => l.startsWith("own_ads,"))).toBe(`own_ads,own,${OWN_AD_SPEND},0.00,0,0.00,0.00,,,0,0,,ZAR 400.00`);
    const text = JSON.stringify(report);
    for (const leak of ["99999", "88888", "777777", "7777.77"]) expect(text).not.toContain(leak);

    // Company B: its own day only.
    const other = await projectCostReport(w.env, B, "2026-12");
    expect(other.report.rows.map((r) => [r.key, r.mediaSpend])).toEqual([["company:c1", { ZAR: 777_777 }]]);
  });

  it("the current month counts ad days through today", async () => {
    const w = await make();
    await send(w, { scopeKey: "own", day: "2027-01-02", currency: "ZAR", spendMinor: 1_234 });
    await send(w, { scopeKey: "own", day: "2027-01-03", currency: "ZAR", spendMinor: 9_999 });
    const { report } = await projectCostReport(w.env, A, "2027-01");
    expect(report.partial).toBe(true);
    expect(report.rows.find((r) => r.kind === "own_ads")?.ownAdSpend).toEqual({ ZAR: 1_234 });
  });
});

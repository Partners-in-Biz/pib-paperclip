/**
 * Monthly cost per project (PAR-21483 T2a), pure parts: report bounds, rows, markdown and CSV.
 */
import { describe, expect, it } from "vitest";
import {
  COST_COLUMNS,
  CSV_HEADER,
  NOTIONAL_HEADER,
  CONTACT_AD_SPEND,
  NOT_YET_ATTRIBUTED,
  OWN_AD_SPEND,
  adSpendDays,
  costReport,
  costReportCsv,
  costReportMarkdown,
  csvField,
  reportBounds,
  type CostReportInput,
} from "../src/cost-report-model.js";
import { COST_REPORT_SQL } from "../src/cost-report.js";

const NOW = new Date("2026-12-21T09:30:00.000Z");

describe("reportBounds", () => {
  it("a closed month runs to the next month's first instant", () => {
    expect(reportBounds("2026-11", NOW)).toEqual({ month: "2026-11", start: "2026-11-01T00:00:00.000Z", end: "2026-12-01T00:00:00.000Z", partial: false });
    expect(reportBounds(" 2025-12 ", NOW)).toMatchObject({ start: "2025-12-01T00:00:00.000Z", end: "2026-01-01T00:00:00.000Z", partial: false });
  });
  it("the current month is partial and ends now", () => {
    expect(reportBounds("2026-12", NOW)).toEqual({ month: "2026-12", start: "2026-12-01T00:00:00.000Z", end: NOW.toISOString(), partial: true });
  });
  it("refuses a future month and a bad value", () => {
    expect(() => reportBounds("2027-01", NOW)).toThrow(/has not started yet/);
    expect(() => reportBounds("2026-13", NOW)).toThrow(/Month must look like/);
    expect(() => reportBounds("", NOW)).toThrow(/Month must look like/);
  });
});

const P1 = "p1000000-0000-4000-8000-000000000001";
const P2 = "p2000000-0000-4000-8000-000000000002";

function input(over: Partial<CostReportInput> = {}): CostReportInput {
  return {
    bounds: reportBounds("2026-11", NOW),
    projectNames: new Map([
      [P1, "Velox"],
      [P2, "=HYPERLINK(evil), Inc"],
    ]),
    runs: [
      { projectId: P1, runs: 4, wallSec: 7200, notionalUsd: 12.345 },
      { projectId: null, runs: 2, wallSec: 1800, notionalUsd: 1 },
    ],
    cash: [
      { projectId: P1, plugin: null, biller: "google", currency: "USD", netCents: 150 },
      { projectId: P1, plugin: null, biller: "higgsfield", currency: "usd", netCents: 50 },
      { projectId: P1, plugin: null, biller: "openai", currency: "EUR", netCents: 300 },
      { projectId: P2, plugin: null, biller: "google", currency: "USD", netCents: 25 },
      { projectId: null, plugin: "partnersinbiz.crm", biller: "google", currency: "USD", netCents: 10 },
      { projectId: null, plugin: "partnersinbiz.seo", biller: "google", currency: "USD", netCents: 5 },
      { projectId: null, plugin: null, biller: "xai", currency: "USD", netCents: 7 },
    ],
    generations: [{ projectId: P1, count: 3 }],
    unknownBilling: [
      { projectId: P2, count: 2 },
      { projectId: null, count: 1 },
    ],
    clients: [
      { clientRef: "company:c1", name: "Velox Ltd", projectIds: [P1, P2, P1] },
      { clientRef: "company:c2", name: "Other", projectIds: [P2] },
      { clientRef: "company:c3", name: "Idle", projectIds: ["unused"] },
    ],
    ...over,
  };
}

describe("costReport", () => {
  const r = costReport(input());

  it("one row per project, then No project, Shared plugin AI and the clients", () => {
    expect(r.rows.map((x) => [x.kind, x.label])).toEqual([
      ["project", "Velox"],
      ["project", "=HYPERLINK(evil), Inc"],
      ["no_project", "No project"],
      ["shared_plugin", "Shared plugin AI"],
      ["client", "Velox Ltd"],
      ["client", "Other"],
    ]);
  });

  it("agent hours, notional and USD cash per project; another currency is never summed into USD", () => {
    const velox = r.rows[0]!;
    expect(velox).toMatchObject({ runs: 4, agentHours: 2, notionalUsd: 12.35, cashUsd: 2, cashOther: { EUR: 300 }, generations: 3, unknownBilling: 0 });
    expect(velox.cashByBiller).toEqual({ "google|USD": 150, "higgsfield|USD": 50, "openai|EUR": 300 });
    expect(r.totals.cashUsd).toBe(2.47);
    expect(r.totals.cashOther).toEqual({ EUR: 300 });
  });

  it("plugin AI with no project goes to one Shared plugin AI row, split per plugin for the CSV; other no-project spend to No project", () => {
    expect(r.rows.find((x) => x.kind === "shared_plugin")).toMatchObject({ cashUsd: 0.15, key: null });
    expect(r.sharedPlugins.map((x) => [x.key, x.cashUsd])).toEqual([
      ["plugin:partnersinbiz.crm", 0.1],
      ["plugin:partnersinbiz.seo", 0.05],
    ]);
    expect(r.rows.find((x) => x.kind === "no_project")).toMatchObject({ runs: 2, agentHours: 0.5, notionalUsd: 1, cashUsd: 0.07, unknownBilling: 1 });
  });

  it("a client adds up its linked projects once each; a project on two clients is footnoted; clients are not in the totals", () => {
    expect(r.rows.find((x) => x.label === "Velox Ltd")).toMatchObject({ runs: 4, cashUsd: 2.25, unknownBilling: 2 });
    expect(r.rows.find((x) => x.label === "Idle")).toBeUndefined();
    expect(r.sharedProjects).toEqual([{ projectId: P2, label: "=HYPERLINK(evil), Inc", clients: ["Other", "Velox Ltd"] }]);
    expect(r.totals).toMatchObject({ runs: 6, agentHours: 2.5, notionalUsd: 13.35, generations: 3, unknownBilling: 3 });
  });

  it("unreadable client links leave the project rows and say why", () => {
    const x = costReport(input({ clients: null, clientsNote: "client links: 5 of 9 not read yet" }));
    expect(x.rows.some((row) => row.kind === "client")).toBe(false);
    expect(x.notes.join("\n")).toContain("Client rows not read this time (client links: 5 of 9 not read yet)");
  });

  it("a project with no name readable keeps a stable label", () => {
    const x = costReport(input({ projectNames: new Map() }));
    expect(x.rows[0]!.label).toBe("Project p1000000 (name not readable)");
  });
});

describe("rendering", () => {
  const closed = costReport(input());

  it("the notional column header is exactly the agreed words", () => {
    expect(NOTIONAL_HEADER).toBe("notional, covered by subscription");
    expect(COST_COLUMNS).toContain("notional, covered by subscription");
    expect(CSV_HEADER).toContain("notional, covered by subscription");
    expect(costReportMarkdown(closed)).toContain("| notional, covered by subscription |");
  });

  it("markdown: a closed month has no partial label; the current month says partial, to <time>", () => {
    const md = costReportMarkdown(closed);
    expect(md).toContain("## Project cost report 2026-11\n");
    expect(md).toContain("| Velox | 2.00 | 4 | $12.35 | $2.00 | EUR 3.00 | 3 | 0 | - |");
    expect(md).toContain(`| Client: Velox Ltd |`);
    expect(md).toContain(NOT_YET_ATTRIBUTED);
    const partial = costReportMarkdown(costReport(input({ bounds: reportBounds("2026-12", NOW) })));
    expect(partial).toContain(`Project cost report 2026-12 (partial, to ${NOW.toISOString()})`);
  });

  it("CSV: quoted, formula-safe, per-plugin rows instead of the shared total", () => {
    const csv = costReportCsv(closed).split("\r\n");
    expect(csv[0]).toBe('row_kind,row_key,label,agent_hours,runs,"notional, covered by subscription",cash_usd,cash_other_currencies,cash_by_biller,generations,unknown_billing,client_media_spend,own_ad_spend');
    expect(csv).toContain(`project,${P2},"'=HYPERLINK(evil), Inc",0.00,0,0.00,0.25,,google USD 0.25,0,2,,`);
    expect(csv.filter((l) => l.startsWith("shared_plugin,"))).toEqual(["shared_plugin,plugin:partnersinbiz.crm,Shared plugin AI: partnersinbiz.crm,0.00,0,0.00,0.10,,google USD 0.10,0,0,,", "shared_plugin,plugin:partnersinbiz.seo,Shared plugin AI: partnersinbiz.seo,0.00,0,0.00,0.05,,google USD 0.05,0,0,,"]);
    expect(csvField("-1.20")).toBe("-1.20");
    expect(csvField("@cmd")).toBe("'@cmd");
  });
});

describe("ad spend rows (plan Q15)", () => {
  const withAds = (adSpend: CostReportInput["adSpend"]) =>
    costReport(
      input({
        adSpend,
        clients: [{ clientRef: "company:c1", name: "Velox Ltd", projectIds: [P1] }],
      }),
    );

  it("not read: the client cells say not yet attributed and a note gives the reason", () => {
    const r = costReport(input({ adSpend: null, adSpendNote: "db down" }));
    expect(r.adSpendRead).toBe(false);
    expect(r.notes.join("\n")).toContain("Ad spend not read this time (db down)");
    expect(costReportMarkdown(r)).toContain(NOT_YET_ATTRIBUTED);
  });

  it("company on the client row, contact on one row, own on its own row and column; never on a project row or in cash", () => {
    const r = withAds([
      { scopeKey: "company:c1", currency: "ZAR", spendMinor: 1000 },
      { scopeKey: "company:c1", currency: "USD", spendMinor: 50 },
      { scopeKey: "contact:k1", currency: "ZAR", spendMinor: 300 },
      { scopeKey: "own", currency: "ZAR", spendMinor: 700 },
    ]);
    expect(r.rows.filter((x) => x.kind === "project").every((x) => !Object.keys(x.mediaSpend).length && !Object.keys(x.ownAdSpend).length)).toBe(true);
    expect(r.rows.find((x) => x.key === "company:c1")).toMatchObject({ kind: "client", mediaSpend: { USD: 50, ZAR: 1000 } });
    expect(r.rows.find((x) => x.kind === "contact_ads")).toMatchObject({ label: CONTACT_AD_SPEND, mediaSpend: { ZAR: 300 } });
    expect(r.rows.find((x) => x.kind === "own_ads")).toMatchObject({ label: OWN_AD_SPEND, ownAdSpend: { ZAR: 700 }, cashUsd: 0 });
    const base = costReport(input({ adSpend: [] }));
    expect(r.totals.cashUsd).toBe(base.totals.cashUsd);
    expect(r.totals.cashOther).toEqual(base.totals.cashOther);
    expect(r.totals.ownAdSpend).toEqual({ ZAR: 700 });
    // The kind order: projects, No project, Shared plugin AI, own ads, contact scope, clients.
    const kinds = r.rows.map((x) => x.kind);
    expect(kinds.indexOf("own_ads")).toBeLessThan(kinds.indexOf("contact_ads"));
    expect(kinds.indexOf("contact_ads")).toBeLessThan(kinds.indexOf("client"));
    expect(costReportMarkdown(r)).toContain("| **Total (projects, No project, Shared plugin AI, Own ad spend)** |");
  });

  it("adSpendDays: a closed month is its calendar days; a partial month runs through today", () => {
    expect(adSpendDays(reportBounds("2026-11", NOW))).toEqual({ from: "2026-11-01", to: "2026-12-01" });
    expect(adSpendDays(reportBounds("2026-12", NOW))).toEqual({ from: "2026-12-01", to: "2026-12-22" });
  });
});

describe("the report SQL", () => {
  it("names no per-person column of finance_events (or of any table)", () => {
    for (const [name, sql] of Object.entries(COST_REPORT_SQL)) {
      for (const column of ["responsible_user_id", "description", "agent_id"]) expect(sql, `${name} must not name ${column}`).not.toMatch(new RegExp(`\\b${column}\\b`));
    }
  });
  it("every ledger read is scoped to the company, on the table and on the issues join", () => {
    for (const name of ["runs", "cash", "generations", "unknownBilling"] as const) {
      const sql = COST_REPORT_SQL[name];
      expect(sql).toMatch(/\b(r|fe|ce)\.company_id = \$1::uuid/);
      expect(sql).toContain("i.company_id = $1::uuid");
      expect(sql).toContain("< $3::timestamptz");
    }
    expect(COST_REPORT_SQL.cash).toContain("IS DISTINCT FROM 'provider_cost_report'");
  });
});

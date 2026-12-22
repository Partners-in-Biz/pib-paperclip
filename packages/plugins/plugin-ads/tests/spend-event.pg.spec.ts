/**
 * `ads.spend.daily` for the Cockpit cost report (PAR-21595, PAR-21483 T6) on a real Postgres: the sync job sends one event per scope per day
 * with the full day's spend over all the scope's campaigns, a restated day is sent again with its new total, and the daily resend job covers
 * the last 35 days. Events are scoped to the company that owns the rows.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { PLUGIN_ID } from "../src/platforms.js";
import { ADS_SPEND_DAILY_EVENT, RESEND_DAYS, scopeDailySpend } from "../src/spend-event.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";
import { COMPANY, world, type World } from "./helpers/world.js";
import { syncedAccount } from "./helpers/scenario.js";

const available = await embeddedAvailable();
let pg: Pg;
beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});

type Sent = { companyId: string; scopeKey: string; day: string; currency: string; spendMinor: number; asOf: string };

describe.skipIf(!available)("ad spend events", () => {
  let w: World;
  let sent: Sent[];
  beforeEach(async () => {
    await pg.reset();
    w = await world(pg);
    sent = [];
    w.ctx.events.on(`plugin.${PLUGIN_ID}.${ADS_SPEND_DAILY_EVENT}`, async (event: PluginEvent) => {
      sent.push({ companyId: event.companyId, ...(event.payload as Omit<Sent, "companyId">) });
    });
    // Own ads in ZAR and one client in USD, each 8000 + 2000 a day on 9..14 October (helpers/scenario.ts).
    await syncedAccount(w, { scope: "own", externalId: "ext-own" });
    await syncedAccount(w, { scope: "company:acme", externalId: "ext-acme", currency: "USD", spend: 3000 });
  });

  const key = (s: Pick<Sent, "scopeKey" | "day" | "currency">) => `${s.scopeKey}|${s.day}|${s.currency}`;

  it("the sync job sends one event per scope per day with the whole day's spend", async () => {
    await w.harness.runJob("sync-insights");
    // A normal sync reads the last 3 days (the 13th, 14th and today; today has no rows yet) plus one day of slack.
    expect(sent.map((s) => [s.scopeKey, s.day, s.currency, s.spendMinor])).toEqual([
      ["company:acme", "2026-10-12", "USD", 5000],
      ["own", "2026-10-12", "ZAR", 10_000],
      ["company:acme", "2026-10-13", "USD", 5000],
      ["own", "2026-10-13", "ZAR", 10_000],
      ["company:acme", "2026-10-14", "USD", 5000],
      ["own", "2026-10-14", "ZAR", 10_000],
    ]);
    expect(new Set(sent.map(key)).size).toBe(sent.length);
    expect(sent.every((s) => s.companyId === COMPANY && s.asOf === "2026-10-15T10:00:00.000Z")).toBe(true);
  });

  it("a restated day is sent again with its new full value", async () => {
    // The platform restates the 14th for c1 of own: 8000 becomes 6500.
    w.mock.insightRows["ext-own"] = w.mock.insightRows["ext-own"]!.map((r) => (r.day === "2026-10-14" && r.campaignExternalId === "c1" ? { ...r, spendMinor: 6500 } : r));
    await w.harness.runJob("sync-insights");
    expect(sent.find((s) => s.scopeKey === "own" && s.day === "2026-10-14")?.spendMinor).toBe(8500);
  });

  it("the daily resend covers the last 35 days, one event per scope per day", async () => {
    await w.harness.runJob("resend-ad-spend");
    expect(RESEND_DAYS).toBe(35);
    // Every day the first sync stored (9..14 October), for both scopes.
    expect(sent.length).toBe(12);
    expect(new Set(sent.map(key)).size).toBe(12);
    expect(sent.filter((s) => s.scopeKey === "own").map((s) => s.day)).toEqual(["2026-10-09", "2026-10-10", "2026-10-11", "2026-10-12", "2026-10-13", "2026-10-14"]);
  });

  it("reads only the company's own rows", async () => {
    expect(await scopeDailySpend(w.ctx, "33333333-3333-3333-3333-333333333333", "2026-10-01", "2026-10-31")).toEqual([]);
    expect((await scopeDailySpend(w.ctx, COMPANY, "2026-10-14", "2026-10-14")).length).toBe(2);
  });
});

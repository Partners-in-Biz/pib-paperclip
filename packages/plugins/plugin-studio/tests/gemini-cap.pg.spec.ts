/** Gemini USD 30 monthly cap on a real Postgres (PAR-16129, plan PAR-16114 T1 AC4-AC5). */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { checkGeminiCap, geminiUsage } from "../src/gemini/price.js";
import { currentPeriod } from "../src/ledger.js";
import { overview } from "../src/service.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PERIOD = "2026-12";

const available = await embeddedAvailable();
let pg: Pg;
let seq = 0;

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg.stop();
});

const ctxOf = (db: unknown = pg.db) =>
  ({
    db,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    state: { get: async () => null, set: async () => undefined, delete: async () => undefined },
    config: { get: async () => ({}) },
    projects: { list: async () => [] },
    agents: { list: async () => [] },
  }) as unknown as PluginContext;

async function generation(provider: string, company: string, period = PERIOD): Promise<string> {
  const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
  await pg.db.execute(
    `INSERT INTO ${pg.db.namespace}.generations (id, group_id, company_id, provider, model, prompt, period, estimated_credits) VALUES ($1, $1, $2, $3, 'm', 'p', $4, 1)`,
    [id, company, provider, period],
  );
  return id;
}
async function ledger(id: string, company: string, kind: string, credits: number, period = PERIOD) {
  await pg.db.execute(`INSERT INTO ${pg.db.namespace}.credit_ledger (generation_id, kind, company_id, period, credits) VALUES ($1, $2, $3, $4, $5)`, [id, kind, company, period, credits]);
}
async function row(provider: string, company: string, kind: string, credits: number, period = PERIOD): Promise<string> {
  const id = await generation(provider, company, period);
  await ledger(id, company, kind, credits, period);
  return id;
}

describe.skipIf(!available)("Gemini monthly cap (PAR-16129)", () => {
  beforeEach(async () => {
    await pg.reset();
  });

  it("sums two companies' Gemini rows", async () => {
    await row("gemini", CO, "reserve", 100);
    await row("gemini", OTHER, "reserve", 50.5);
    expect(await geminiUsage(ctxOf(), PERIOD)).toBe(150.5);
  });

  it("nets a refund and counts an upward adjust", async () => {
    const id = await row("gemini", CO, "reserve", 20);
    await ledger(id, CO, "refund", -20);
    const kept = await row("gemini", OTHER, "reserve", 11.1206);
    await ledger(kept, OTHER, "adjust", 0.25);
    expect(await geminiUsage(ctxOf(), PERIOD)).toBe(11.3706);
  });

  it("at 479 a 1-credit job fits exactly; at 479.5 it is refused with provider_cap_reached", async () => {
    await row("gemini", CO, "reserve", 300);
    await row("gemini", OTHER, "reserve", 179);
    await expect(checkGeminiCap(ctxOf(), PERIOD, 1)).resolves.toBe(479);
    await row("gemini", OTHER, "reserve", 0.5);
    await expect(checkGeminiCap(ctxOf(), PERIOD, 1)).rejects.toMatchObject({ code: "provider_cap_reached", message: expect.stringContaining("USD 30") });
  });

  it("a throwing usage read fails closed", async () => {
    const broken = { ...pg.db, query: async () => Promise.reject(new Error("db down")) };
    await expect(checkGeminiCap(ctxOf(broken), PERIOD, 0.01)).rejects.toThrow("db down");
  });

  it("does not count Stability, Higgsfield, xAI or other months", async () => {
    await row("gemini", CO, "reserve", 10);
    await row("stability", CO, "reserve", 400);
    await row("higgsfield", CO, "reserve", 999);
    await row("xai", OTHER, "reserve", 5);
    await row("gemini", CO, "reserve", 470, "2026-11");
    expect(await geminiUsage(ctxOf(), PERIOD)).toBe(10);
    await expect(checkGeminiCap(ctxOf(), PERIOD, 470)).resolves.toBe(10);
  });

  it("overview shows Gemini USD spent and the cap, and unknown (with every other field) when the read throws", async () => {
    // overview reads the current month, so the rows are written for it.
    await row("gemini", CO, "reserve", 96, currentPeriod());
    await row("gemini", OTHER, "reserve", 64, currentPeriod());
    await row("stability", CO, "reserve", 160, currentPeriod());
    const ok = await overview(ctxOf(), CO, "unrestricted");
    expect(ok.geminiUsage).toEqual({ status: "ok", provider: "gemini", period: currentPeriod(), usedUsd: 10, capUsd: 30, remainingUsd: 20 });
    expect(ok.musicUsage).toMatchObject({ status: "ok", usedUsd: 10, capUsd: 25 });
    const flaky = {
      ...pg.db,
      query: (sql: string, params?: unknown[]) => (sql.includes("'gemini'") ? Promise.reject(new Error("db down")) : pg.db.query(sql, params as never)),
    };
    const bad = await overview(ctxOf(flaky), CO, "unrestricted");
    expect(bad.geminiUsage).toEqual({ status: "unknown" });
    expect(bad.musicUsage).toEqual(ok.musicUsage);
    expect(Object.keys(bad).sort()).toEqual(Object.keys(ok).sort());
  });
});

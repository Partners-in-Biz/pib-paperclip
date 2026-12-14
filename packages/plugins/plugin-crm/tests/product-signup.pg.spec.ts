/**
 * Product signup & conversion intake on a real Postgres database:
 * - 026_crm.sql lead_sources_intake CHECK constraint
 * - full signup -> conversion -> replay idempotency
 * - out-of-order conversion -> signup upgrade preserving outcome/value/currency/outcome_at
 * - concurrent Promise.all same-eventId & distinct-eventId conversions (capture-derived SUM, zero double-add)
 * - human-set `lost` outcome preservation
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { setLeadOutcome } from "../src/attribution-store.js";
import { handleLeadWebhook, resetLeadCaches } from "../src/lead-capture.js";
import { generateLeadKey, generateSigningSecret } from "../src/lead-form.js";
import { NAMESPACE } from "../src/namespace.js";
import { signedDelivery } from "./helpers/leads.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();

async function seedSignupSource(pg: PgHarness, companyId: string, clientId: string, label: string) {
  resetLeadCaches();
  await pg.client.query(
    `INSERT INTO ${NAMESPACE}.companies (id, company_id, name, domain, lifecycle, currency)
     VALUES ($1, $2, $3, 'client.test', 'customer', 'ZAR')
     ON CONFLICT (id) DO NOTHING`,
    [clientId, companyId, label],
  );
  const id = randomUUID();
  const key = generateLeadKey();
  const secret = generateSigningSecret();
  await pg.client.query(
    `INSERT INTO ${NAMESPACE}.lead_sources
      (id, company_id, client_kind, client_ref, label, public_key, signing_secret, status, intake, rate_limit_per_hour)
     VALUES ($1, $2, 'company', $3, $4, $5, $6, 'active', 'signup', 1000)`,
    [id, companyId, clientId, label, key, secret],
  );
  return { id, key, secret };
}

describe("product signup intake on real Postgres (026_crm.sql)", () => {
  it("embedded-postgres is available so this suite is not skipped", () => {
    expect(available).toBe(true);
  });

  it("026_crm.sql CHECK allows intake='signup' and rejects unknown intake values", async () => {
    const pg = await startPg();
    try {
      await expect(
        pg.client.query(
          `INSERT INTO ${NAMESPACE}.lead_sources (id, company_id, client_kind, client_ref, label, public_key, status, intake)
           VALUES ($1, 'co-1', 'company', 'c1', 'Valid Signup', $2, 'active', 'signup')`,
          [randomUUID(), generateLeadKey()],
        ),
      ).resolves.toBeDefined();

      await expect(
        pg.client.query(
          `INSERT INTO ${NAMESPACE}.lead_sources (id, company_id, client_kind, client_ref, label, public_key, status, intake)
           VALUES ($1, 'co-1', 'company', 'c1', 'Invalid Intake', $2, 'active', 'unknown_mode')`,
          [randomUUID(), generateLeadKey()],
        ),
      ).rejects.toThrow(/lead_sources_intake/);
    } finally {
      await pg.stop();
    }
  }, 120_000);

  it("full signup -> conversion -> replay is idempotent with capture-derived value_minor and zero meta.conversions[]", async () => {
    const pg = await startPg();
    try {
      const src = await seedSignupSource(pg, "co-1", "client-a", "Client A");
      const t1 = new Date("2026-09-15T10:00:00.000Z");
      const t2 = new Date("2026-09-15T10:05:00.000Z");

      const r1 = await handleLeadWebhook(
        pg.ctx,
        signedDelivery(src.secret, { key: src.key, externalUserId: "u-1", eventType: "signup", plan: "free", utm: { source: "google", medium: "cpc", campaign: "launch" } }, { at: t1.getTime() }),
        { now: t1 },
      );
      expect(r1.status).toBe("stored");

      const r2 = await handleLeadWebhook(
        pg.ctx,
        signedDelivery(src.secret, { key: src.key, externalUserId: "u-1", eventType: "conversion", eventId: "pay-1", valueMinor: 19900, currency: "ZAR" }, { at: t2.getTime() }),
        { now: t2 },
      );
      expect(r2.status).toBe("stored");

      // Replay both signup and conversion
      const replaySignup = await handleLeadWebhook(
        pg.ctx,
        signedDelivery(src.secret, { key: src.key, externalUserId: "u-1", eventType: "signup", plan: "free" }, { at: t2.getTime() }),
        { now: t2 },
      );
      const replayConv = await handleLeadWebhook(
        pg.ctx,
        signedDelivery(src.secret, { key: src.key, externalUserId: "u-1", eventType: "conversion", eventId: "pay-1", valueMinor: 19900, currency: "ZAR" }, { at: t2.getTime() }),
        { now: t2 },
      );
      expect(replaySignup.status).toBe("duplicate");
      expect(replayConv.status).toBe("duplicate");

      type LeadRow = { source: string; outcome: string; value_minor: number | null; value_currency: string | null; meta: Record<string, unknown> };
      const leads = (await pg.client.query(`SELECT source, outcome, value_minor::int AS value_minor, value_currency, meta FROM ${NAMESPACE}.client_leads`)).rows as LeadRow[];
      expect(leads).toHaveLength(1);
      expect(leads[0]).toMatchObject({ source: "product_signup", outcome: "won", value_minor: 19900, value_currency: "ZAR" });
      expect(leads[0]!.meta.conversions).toBeUndefined();

      const captures = (await pg.client.query(`SELECT key, outcome FROM ${NAMESPACE}.lead_captures ORDER BY key`)).rows as Array<{ key: string; outcome: string }>;
      expect(captures).toHaveLength(2);
      expect(captures.map((c) => c.outcome).sort()).toEqual(["conversion", "stored"]);
      expect((await pg.client.query(`SELECT count(*)::int AS n FROM ${NAMESPACE}.contacts`)).rows[0]).toEqual({ n: 0 });
    } finally {
      await pg.stop();
    }
  }, 120_000);

  it("out-of-order conversion -> signup upgrades attribution/referralCode/plan while preserving outcome, value_minor, value_currency, outcome_at", async () => {
    const pg = await startPg();
    try {
      const src = await seedSignupSource(pg, "co-1", "client-a", "Client A");
      const t1 = new Date("2026-09-15T10:00:00.000Z");
      const t2 = new Date("2026-09-15T10:10:00.000Z");

      await handleLeadWebhook(
        pg.ctx,
        signedDelivery(src.secret, { key: src.key, externalUserId: "u-ooo", eventType: "conversion", eventId: "pay-ooo", valueMinor: 49900, currency: "USD" }, { at: t1.getTime() }),
        { now: t1 },
      );

      type OooRow = {
        outcome: string;
        value_minor: number | null;
        value_currency: string | null;
        outcome_at: string | Date;
        meta: { signup: Record<string, unknown>; attribution: Record<string, unknown> };
      };
      const before = (await pg.client.query(`SELECT outcome, value_minor::int AS value_minor, value_currency, outcome_at, meta FROM ${NAMESPACE}.client_leads`)).rows[0] as OooRow;
      expect(before).toMatchObject({ outcome: "won", value_minor: 49900, value_currency: "USD" });
      expect(before.meta.signup.missingPriorSignup).toBe(true);
      const originalOutcomeAt = new Date(before.outcome_at).toISOString();

      await handleLeadWebhook(
        pg.ctx,
        signedDelivery(
          src.secret,
          {
            key: src.key,
            externalUserId: "u-ooo",
            eventType: "signup",
            plan: "enterprise",
            referralCode: "REF-777",
            utm: { source: "google", medium: "organic", campaign: "seo-q3" },
            landingUrl: "https://app.client.test/join",
          },
          { at: t2.getTime() },
        ),
        { now: t2 },
      );

      const after = (await pg.client.query(`SELECT outcome, value_minor::int AS value_minor, value_currency, outcome_at, meta FROM ${NAMESPACE}.client_leads`)).rows[0] as OooRow;
      expect(after).toMatchObject({ outcome: "won", value_minor: 49900, value_currency: "USD" });
      expect(new Date(after.outcome_at).toISOString()).toBe(originalOutcomeAt);
      expect(after.meta.signup).toMatchObject({ externalUserId: "u-ooo", plan: "enterprise", referralCode: "REF-777", missingPriorSignup: false });
      expect(after.meta.attribution).toMatchObject({ utmSource: "google", utmMedium: "organic", utmCampaign: "seo-q3" });
    } finally {
      await pg.stop();
    }
  }, 120_000);

  it("concurrent Promise.all same-eventId & distinct-eventId conversions produce exact SUM with zero double-add", async () => {
    const pg = await startPg();
    try {
      const src = await seedSignupSource(pg, "co-1", "client-a", "Client A");
      const now = new Date("2026-09-15T10:00:00.000Z");

      await handleLeadWebhook(
        pg.ctx,
        signedDelivery(src.secret, { key: src.key, externalUserId: "u-conc", eventType: "signup" }, { at: now.getTime() }),
        { now },
      );

      // 1. Concurrent same-eventId (3 identical deliveries in parallel -> exactly 1 stored, 2 duplicates, single value)
      const sameResults = await Promise.all(
        [1, 2, 3].map(() =>
          handleLeadWebhook(
            pg.ctx,
            signedDelivery(src.secret, { key: src.key, externalUserId: "u-conc", eventType: "conversion", eventId: "evt-dup", valueMinor: 10000, currency: "ZAR" }, { at: now.getTime() }),
            { now },
          ),
        ),
      );
      expect(sameResults.map((r) => r.status).sort()).toEqual(["duplicate", "duplicate", "stored"]);

      // 2. Concurrent distinct-eventIds (4 distinct conversions in parallel -> exact SUM)
      const distinctAmounts = [2500, 3500, 4000, 5000];
      const distinctResults = await Promise.all(
        distinctAmounts.map((amount, idx) =>
          handleLeadWebhook(
            pg.ctx,
            signedDelivery(src.secret, { key: src.key, externalUserId: "u-conc", eventType: "conversion", eventId: `evt-dist-${idx}`, valueMinor: amount, currency: "ZAR" }, { at: now.getTime() }),
            { now },
          ),
        ),
      );
      expect(distinctResults.every((r) => r.status === "stored")).toBe(true);

      type OutcomeRow = { outcome: string; value_minor: number | null; value_currency: string | null };
      const leadRow = (await pg.client.query(`SELECT outcome, value_minor::int AS value_minor, value_currency FROM ${NAMESPACE}.client_leads`)).rows[0] as OutcomeRow;
      expect(leadRow).toEqual({ outcome: "won", value_minor: 10000 + 2500 + 3500 + 4000 + 5000, value_currency: "ZAR" });
    } finally {
      await pg.stop();
    }
  }, 120_000);

  it("preserves human-set `lost` outcome when a later conversion arrives", async () => {
    const pg = await startPg();
    try {
      const src = await seedSignupSource(pg, "co-1", "client-a", "Client A");
      const now = new Date("2026-09-15T10:00:00.000Z");

      await handleLeadWebhook(
        pg.ctx,
        signedDelivery(src.secret, { key: src.key, externalUserId: "u-lost", eventType: "signup" }, { at: now.getTime() }),
        { now },
      );
      const leadKey = ((await pg.client.query(`SELECT key FROM ${NAMESPACE}.client_leads`)).rows[0] as { key: string }).key;

      // Human marks lead as lost
      await setLeadOutcome(pg.ctx, "co-1", leadKey, { outcome: "lost", valueMinor: null, currency: null });

      // Later conversion arrives -> outcome MUST remain 'lost', value_minor still sums from captures
      await handleLeadWebhook(
        pg.ctx,
        signedDelivery(src.secret, { key: src.key, externalUserId: "u-lost", eventType: "conversion", eventId: "evt-after-lost", valueMinor: 7500, currency: "ZAR" }, { at: now.getTime() }),
        { now },
      );

      type OutcomeRow = { outcome: string; value_minor: number | null; value_currency: string | null };
      const leadRow = (await pg.client.query(`SELECT outcome, value_minor::int AS value_minor, value_currency FROM ${NAMESPACE}.client_leads WHERE key = $1`, [leadKey])).rows[0] as OutcomeRow;
      expect(leadRow).toEqual({ outcome: "lost", value_minor: 7500, value_currency: "ZAR" });
    } finally {
      await pg.stop();
    }
  }, 120_000);
});

/**
 * Dry run and the email-provider health check on a real Postgres (PAR-20820): a send the mock outbox recorded never
 * left, so no delivery event can come back for it; it must not raise "no delivery event has come back". A real
 * provider send with no event still does.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { espHealth } from "../src/cockpit.js";
import manifest from "../src/manifest.js";
import { NAMESPACE } from "../src/namespace.js";
import { CO } from "./helpers/memory.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const NOW = Date.now();
const CONFIG = {
  publicBaseUrl: "https://paperclip.example.com",
  encryptionKey: "x".repeat(20),
  esp: { enabled: true, provider: "resend", ratePerSecond: 10, apiKey: "re_test", webhookSecret: "whsec_test" },
};

describe.skipIf(!available)("dry run and the provider health check (real Postgres)", () => {
  let pg: PgHarness;
  beforeAll(async () => {
    pg = await startPg();
  }, 180_000);
  afterAll(async () => {
    await pg?.stop();
  });
  beforeEach(async () => {
    await pg.reset();
  });

  const sent = (key: string, provider: string) =>
    pg.client.query(
      `INSERT INTO ${NAMESPACE}.send_requests (key, company_id, source_plugin, account_id, from_address, subject, status, request, provider, provider_message_id, sent_at)
       VALUES ($1, $2, 'partnersinbiz.campaigns', 'acc-1', 'sales@canary.co.za', 'Hi', 'sent', '{}'::jsonb, $3, $4, now() - interval '2 hours')`,
      [key, CO, provider, `${provider}-1`],
    );

  async function health() {
    const harness = createTestHarness({ manifest, config: CONFIG });
    (harness.ctx as unknown as { db: PgHarness["db"] }).db = pg.db;
    // No domains: the provider is switched on with its key, so the check reads send_requests and esp_events.
    const store = { listEspDomains: async () => [], espDayRows: async () => [] };
    const out = await espHealth(harness.ctx, CO, store as never, NOW);
    return out.health.find((h) => h.key === "mailbox:esp");
  }

  it("a dry-run send with no delivery event leaves the provider check ok", async () => {
    await sent("campaigns:step:dry", "mock");
    expect((await health())?.status).toBe("ok");
  });

  it("a real provider send with no delivery event still warns (positive control)", async () => {
    await sent("campaigns:step:real", "resend");
    const check = await health();
    expect(check?.status).toBe("warn");
    expect(check?.detail).toContain("1 message went out through the provider");
  });
});

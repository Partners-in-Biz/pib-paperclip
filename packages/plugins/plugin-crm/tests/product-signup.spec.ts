import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { handleLeadWebhook, LeadRejected, SIGNUP_NO_SECRET } from "../src/lead-capture.js";
import {
  conversionCaptureKey,
  keyId,
  MAX_BODY_BYTES,
  parseProductSignup,
  SIGNATURE_SKEW_MS,
  signupCaptureKey,
} from "../src/lead-form.js";
import { CO, crmIssues, tool, toolRaw } from "./helpers/crm.js";
import { bootLeads, delivery, makeSource, makeSourceAsPerson, signedDelivery } from "./helpers/leads.js";

describe("parseProductSignup & permanent keys", () => {
  it("parses trimmed signup fields and ignores touches, extra, and pageUrl", () => {
    const parsed = parseProductSignup({
      externalUserId: "  usr_42  ",
      eventType: "signup",
      eventId: " evt_1 ",
      signedUpAt: "2026-09-10T12:00:00Z",
      plan: " pro ",
      referralCode: " REF-ABC ",
      valueMinor: 4900,
      currency: " zar ",
      utm: { source: "google", medium: "cpc", campaign: "spring-launch", term: "crm", content: "v1" },
      gclid: "gclid-123",
      fbclid: "fbclid-456",
      landingUrl: "https://app.acme.co.za/signup",
      referrer: "https://google.com/",
      email: "  Jane@Acme.Test  ",
      name: "  Jane Doe  ",
      phone: "+27 82 555 0100",
      pageUrl: "https://ignored.example/page",
      touches: { first: { s: "bing", m: "cpc" } },
      extra: { foo: "bar" },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.signup).toEqual({
      externalUserId: "usr_42",
      eventType: "signup",
      eventId: "evt_1",
      signedUpAt: "2026-09-10T12:00:00.000Z",
      plan: "pro",
      referralCode: "REF-ABC",
      valueMinor: 4900,
      currency: "ZAR",
      attribution: {
        utmSource: "google",
        utmMedium: "cpc",
        utmCampaign: "spring-launch",
        utmTerm: "crm",
        utmContent: "v1",
        gclid: "gclid-123",
        fbclid: "fbclid-456",
        landingUrl: "https://app.acme.co.za/signup",
        referrer: "https://google.com/",
      },
      email: "jane@acme.test",
      name: "Jane Doe",
      phone: "+27 82 555 0100",
    });
    expect("pageUrl" in parsed.signup.attribution).toBe(false);
    expect("ftSource" in parsed.signup.attribution).toBe(false);
    expect("extra" in parsed.signup).toBe(false);
  });

  it("rejects missing externalUserId, invalid eventType, missing eventId on conversion, bad values", () => {
    expect(parseProductSignup({}).ok).toBe(false);
    expect(parseProductSignup({ externalUserId: "u1", eventType: "other" }).ok).toBe(false);
    expect(parseProductSignup({ externalUserId: "u1", eventType: "conversion" }).ok).toBe(false);
    expect(parseProductSignup({ externalUserId: "u1", signedUpAt: "not-a-date" }).ok).toBe(false);
    expect(parseProductSignup({ externalUserId: "u1", valueMinor: -5 }).ok).toBe(false);
    expect(parseProductSignup({ externalUserId: "u1", valueMinor: 12.5 }).ok).toBe(false);
    expect(parseProductSignup({ externalUserId: "u1", currency: "US" }).ok).toBe(false);
    expect(parseProductSignup({ externalUserId: "u1", email: "not-an-email" }).ok).toBe(false);
  });

  it("builds permanent signup and conversion keys without date suffixes", () => {
    const k1 = signupCaptureKey("src-1", "usr_42", "salt-a");
    const k2 = signupCaptureKey("src-1", "usr_42", "salt-a");
    const c1 = conversionCaptureKey("src-1", "evt_99", "salt-a");
    expect(k1).toMatch(/^signup:src-1:[0-9a-f]{16}$/);
    expect(k1).toBe(k2);
    expect(c1).toMatch(/^conversion:src-1:[0-9a-f]{16}$/);
    expect(c1).not.toBe(k1);
  });
});

describe("product signup intake (unit + fake-db)", () => {
  it("requires a client scope, defaults rateLimitPerHour to 1000, and has no browser embed", async () => {
    const booted = await bootLeads();
    const ownErr = await toolRaw(booted.harness, "create-lead-endpoint", { intake: "signup", label: "Own Signups" });
    expect(ownErr.error).toMatch(/belongs to a client/);

    const agentMade = await makeSource(booted, { client: "company:acme", intake: "signup", label: "Acme App" });
    expect(agentMade.created).toBe(true);
    expect(agentMade.source).toMatchObject({
      intake: "signup",
      client: "company:acme",
      rateLimitPerHour: 1000,
      embed: null,
      turnstile: false,
      serverSecret: { set: false },
    });
    expect(agentMade.next).toBe(SIGNUP_NO_SECRET);
  });

  it("stores valid signed client signup with verified attestation & UTM/referral attribution, without creating PiB contact or issue", async () => {
    const booted = await bootLeads();
    const made = await makeSourceAsPerson(booted, { client: "company:acme", intake: "signup", label: "Acme App", serverSecret: true });
    const secret = made.serverSecret!;
    const contactsBefore = booted.store.contacts!.length;
    const now = new Date("2026-09-15T10:00:00.000Z");
    const body = {
      key: made.source.key,
      externalUserId: "usr_1001",
      eventType: "signup",
      eventId: "evt_sig_1",
      signedUpAt: "2026-09-15T09:55:00Z",
      plan: "starter",
      referralCode: "PARTNER-42",
      utm: { source: "google", medium: "cpc", campaign: "q3-launch" },
      gclid: "gclid-xyz",
      landingUrl: "https://app.acme.co.za/start",
      referrer: "https://www.google.com/",
      email: "newuser@customer.test",
      name: "Thabo Mokoena",
      phone: "+27 82 999 0000",
    };
    const deliveryIn = signedDelivery(secret, body, { at: now.getTime() });
    const expectedSha = createHash("sha256").update(deliveryIn.rawBody!, "utf8").digest("hex");

    const res = await handleLeadWebhook(booted.harness.ctx, deliveryIn, { now });
    expect(res).toMatchObject({ status: "stored", sourceId: made.source.id, client: "company:acme", contactId: null });

    // Never creates a PiB contact or follow-up issue.
    expect(booted.store.contacts!.length).toBe(contactsBefore);
    expect(await crmIssues(booted.harness)).toHaveLength(0);

    // Stores client_leads row with source: "product_signup", attribution, signup, and verified attestation.
    expect(booted.store.client_leads).toHaveLength(1);
    const leadRow = booted.store.client_leads![0]!;
    expect(leadRow).toMatchObject({
      client_kind: "company",
      client_ref: "acme",
      source: "product_signup",
      name: "Thabo Mokoena",
      email: "newuser@customer.test",
      phone: "+27 82 999 0000",
      outcome: "new",
      issue_id: null,
    });
    expect(leadRow.meta.attribution).toMatchObject({
      utmSource: "google",
      utmMedium: "cpc",
      utmCampaign: "q3-launch",
      gclid: "gclid-xyz",
      landingUrl: "https://app.acme.co.za/start",
      referrer: "https://www.google.com/",
    });
    expect(leadRow.meta.signup).toMatchObject({
      externalUserId: "usr_1001",
      plan: "starter",
      referralCode: "PARTNER-42",
      missingPriorSignup: false,
    });
    expect(leadRow.meta.verified).toEqual({
      keyId: keyId(secret),
      signedAt: now.toISOString(),
      payloadSha256: expectedSha,
      receivedAt: now.toISOString(),
      eventId: "evt_sig_1",
    });

    // Stores lead_captures row with verified attestation.
    expect(booted.store.lead_captures).toHaveLength(1);
    expect(booted.store.lead_captures![0]!.attribution.verified).toEqual(leadRow.meta.verified);

    // list-client-leads surfaces product signup fields and never leaks raw email or phone.
    type ListedLeads = { count: number; leads: Array<Record<string, unknown>> };
    const listed = await tool<ListedLeads>(booted.harness, "list-client-leads", { client: "company:acme", period: "2026-09" });
    expect(listed.count).toBe(1);
    expect(JSON.stringify(listed)).not.toMatch(/newuser@customer\.test|\+27 82 999 0000/);
    expect(listed.leads[0]).toMatchObject({
      from: "product_signup",
      firstTouch: "paid",
      lastTouch: "paid",
      externalUserId: "usr_1001",
      referralCode: "PARTNER-42",
      plan: "starter",
      verifiedKeyId: keyId(secret),
      payloadSha256: expectedSha,
      outcome: "new",
      valueMinor: null,
      currency: null,
    });
  });

  it("rejects own-company, missing secret, unsigned, bad signature, stale timestamp, and >16 KiB body with zero rows written; rate limit throws RATE_LIMITED", async () => {
    const booted = await bootLeads();
    const noSecret = await makeSource(booted, { client: "company:acme", intake: "signup", label: "No Secret" });
    const withSecret = await makeSourceAsPerson(booted, { client: "company:acme", intake: "signup", label: "With Secret", serverSecret: true });
    const secret = withSecret.serverSecret!;

    // Manually insert an own-company signup row (null client scope) to verify webhook defense-in-depth.
    booted.store.lead_sources!.push({
      ...booted.store.lead_sources!.find((s) => s.id === withSecret.source.id)!,
      id: "own-signup-src",
      client_kind: null,
      client_ref: null,
      public_key: "pibl_aaaaaaaaaaaaaaaaaaaaaaaa",
      signing_secret: secret,
    });

    const now = new Date("2026-09-15T10:00:00.000Z");
    const assertZeroRows = () => {
      expect(booted.store.lead_hits).toHaveLength(0);
      expect(booted.store.lead_captures).toHaveLength(0);
      expect(booted.store.client_leads).toHaveLength(0);
      for (const s of booted.store.lead_sources!) expect(s.rejected_count).toBe(0);
    };

    // 1. Own-company signup (null client scope)
    await expect(
      handleLeadWebhook(booted.harness.ctx, signedDelivery(secret, { key: "pibl_aaaaaaaaaaaaaaaaaaaaaaaa", externalUserId: "u1" }, { at: now.getTime() }), { now }),
    ).rejects.toThrow(LeadRejected);
    assertZeroRows();

    // 2. Missing signing_secret
    await expect(
      handleLeadWebhook(booted.harness.ctx, signedDelivery(secret, { key: noSecret.source.key, externalUserId: "u1" }, { at: now.getTime() }), { now }),
    ).rejects.toThrow(LeadRejected);
    assertZeroRows();

    // 3. Unsigned
    await expect(
      handleLeadWebhook(booted.harness.ctx, delivery({ key: withSecret.source.key, externalUserId: "u1" }), { now }),
    ).rejects.toThrow(LeadRejected);
    assertZeroRows();

    // 4. Bad signature
    await expect(
      handleLeadWebhook(booted.harness.ctx, signedDelivery("pibs_wrongsecret0000000000000000000000000000", { key: withSecret.source.key, externalUserId: "u1" }, { at: now.getTime() }), { now }),
    ).rejects.toThrow(LeadRejected);
    assertZeroRows();

    // 5. Stale timestamp (> 5 min)
    await expect(
      handleLeadWebhook(booted.harness.ctx, signedDelivery(secret, { key: withSecret.source.key, externalUserId: "u1" }, { at: now.getTime() - SIGNATURE_SKEW_MS - 1_000 }), { now }),
    ).rejects.toThrow(LeadRejected);
    assertZeroRows();

    // 6. >16 KiB body
    const hugeBody = { key: withSecret.source.key, externalUserId: "u1", name: "a".repeat(MAX_BODY_BYTES + 100) };
    await expect(
      handleLeadWebhook(booted.harness.ctx, signedDelivery(secret, hugeBody, { at: now.getTime() }), { now }),
    ).rejects.toThrow(LeadRejected);
    assertZeroRows();

    // 7. Rate limit -> PLUGIN_RPC_ERROR_CODES.RATE_LIMITED (HTTP 429)
    const srcRow = booted.store.lead_sources!.find((s) => s.id === withSecret.source.id)!;
    srcRow.rate_limit_per_hour = 1;
    await handleLeadWebhook(booted.harness.ctx, signedDelivery(secret, { key: withSecret.source.key, externalUserId: "u-ok" }, { at: now.getTime() }), { now });
    const rateErr = await handleLeadWebhook(
      booted.harness.ctx,
      signedDelivery(secret, { key: withSecret.source.key, externalUserId: "u-over" }, { at: now.getTime() }),
      { now },
    ).then(() => null, (e: unknown) => e);
    expect(rateErr).toBeInstanceOf(LeadRejected);
    expect((rateErr as LeadRejected).code).toBe(PLUGIN_RPC_ERROR_CODES.RATE_LIMITED);
    expect(booted.store.client_leads).toHaveLength(1);
  });

  it("handles out-of-order conversion -> signup upgrade while preserving outcome, value_minor, value_currency, and outcome_at", async () => {
    const booted = await bootLeads();
    const made = await makeSourceAsPerson(booted, { client: "company:acme", intake: "signup", label: "Acme App", serverSecret: true });
    const secret = made.serverSecret!;
    const t1 = new Date("2026-09-15T10:00:00.000Z");
    const t2 = new Date("2026-09-15T10:05:00.000Z");

    // Conversion arrives first
    const convRes = await handleLeadWebhook(
      booted.harness.ctx,
      signedDelivery(secret, { key: made.source.key, externalUserId: "usr_ooo", eventType: "conversion", eventId: "inv_1", valueMinor: 25000, currency: "ZAR" }, { at: t1.getTime() }),
      { now: t1 },
    );
    expect(convRes.status).toBe("stored");
    expect(booted.store.client_leads).toHaveLength(1);
    expect(booted.store.client_leads![0]).toMatchObject({
      outcome: "won",
      value_minor: 25000,
      value_currency: "ZAR",
      outcome_at: t1.toISOString(),
    });
    expect(booted.store.client_leads![0]!.meta.signup.missingPriorSignup).toBe(true);

    // Later signup arrives with attribution, referralCode, plan
    const sigRes = await handleLeadWebhook(
      booted.harness.ctx,
      signedDelivery(
        secret,
        {
          key: made.source.key,
          externalUserId: "usr_ooo",
          eventType: "signup",
          plan: "growth",
          referralCode: "AFF-99",
          utm: { source: "linkedin", medium: "social", campaign: "founders" },
          landingUrl: "https://app.acme.co.za/welcome",
          name: "Lerato",
        },
        { at: t2.getTime() },
      ),
      { now: t2 },
    );
    expect(sigRes.status).toBe("stored");
    expect(booted.store.client_leads).toHaveLength(1);
    const upgraded = booted.store.client_leads![0]!;
    expect(upgraded).toMatchObject({
      name: "Lerato",
      outcome: "won",
      value_minor: 25000,
      value_currency: "ZAR",
      outcome_at: t1.toISOString(),
    });
    expect(upgraded.meta.signup).toMatchObject({
      externalUserId: "usr_ooo",
      plan: "growth",
      referralCode: "AFF-99",
      missingPriorSignup: false,
    });
    expect(upgraded.meta.attribution).toMatchObject({
      utmSource: "linkedin",
      utmMedium: "social",
      utmCampaign: "founders",
    });
  });

  it("enforces two-client isolation across list-client-leads and attribution-report", async () => {
    const booted = await bootLeads();
    const acmeSrc = await makeSourceAsPerson(booted, { client: "company:acme", intake: "signup", label: "Acme App", serverSecret: true });
    const globexSrc = await makeSourceAsPerson(booted, { client: "company:globex", intake: "signup", label: "Globex App", serverSecret: true });
    const now = new Date("2026-09-15T10:00:00.000Z");

    await handleLeadWebhook(
      booted.harness.ctx,
      signedDelivery(acmeSrc.serverSecret!, { key: acmeSrc.source.key, externalUserId: "acme_u1", utm: { source: "google", medium: "cpc", campaign: "acme-camp" } }, { at: now.getTime() }),
      { now },
    );
    await handleLeadWebhook(
      booted.harness.ctx,
      signedDelivery(globexSrc.serverSecret!, { key: globexSrc.source.key, externalUserId: "globex_u1", utm: { source: "newsletter", medium: "email", campaign: "globex-camp" } }, { at: now.getTime() }),
      { now },
    );

    type ListedLeads = { leads: Array<{ externalUserId?: string }> };
    type AttributionResult = { channels: Array<{ channel: string }>; topCampaigns: Array<{ campaign: string; leads: number }> };
    const acmeList = await tool<ListedLeads>(booted.harness, "list-client-leads", { client: "company:acme", period: "2026-09" });
    const globexList = await tool<ListedLeads>(booted.harness, "list-client-leads", { client: "company:globex", period: "2026-09" });
    expect(acmeList.leads.map((l) => l.externalUserId)).toEqual(["acme_u1"]);
    expect(globexList.leads.map((l) => l.externalUserId)).toEqual(["globex_u1"]);

    const acmeReport = await tool<AttributionResult>(booted.harness, "attribution-report", { client: "company:acme", period: "2026-09" });
    const globexReport = await tool<AttributionResult>(booted.harness, "attribution-report", { client: "company:globex", period: "2026-09" });
    expect(acmeReport.channels.map((c) => c.channel)).toEqual(["paid"]);
    expect(globexReport.channels.map((c) => c.channel)).toEqual(["email"]);
    expect(acmeReport.topCampaigns).toEqual([{ campaign: "acme-camp", leads: 1 }]);
    expect(globexReport.topCampaigns).toEqual([{ campaign: "globex-camp", leads: 1 }]);
  });
});

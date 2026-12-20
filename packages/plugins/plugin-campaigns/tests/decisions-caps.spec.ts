/**
 * PAR-17829 T2b: Campaigns' Gemini Decisions cap (kit namespace `gemini-decisions-spend`, USD 0.25 a month, 0.05 a day)
 * on the reply reader. Without Jev's answer a person decides what the reply means.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDecisionBudgetWarnings } from "@partnersinbiz/pib-plugin-kit";
import { exhaustDecisionsDay, reserveTracker } from "@partnersinbiz/pib-plugin-kit/decisions-testing";
import { DECISIONS_GEMINI_CAPS } from "../src/decisions-caps.js";
import { resetInboundGuard } from "../src/inbound.js";
import { setMessagingProvider } from "../src/messaging.js";
import { boot, campaign, CO, contact, enrollment, PUBLIC_URL, seed, step } from "./helpers/harness.js";
import { MockProvider, reply } from "./helpers/mock-provider.js";
import type { Store } from "./helpers/fake-db.js";

/** `decide` makes at most `maxRetries + 1` = 4 attempts, each holding its reserve. */
const ATTEMPTS = 4;
const JEV_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
const TZ = "Africa/Johannesburg";
const ADA = "+27821234567";
const BOB = "+27835550001";
const OWN_NUMBER = "+14155550100";
const CLIENT_NUMBER = "+27820000001";
const OPEN = { weekdays: "00:00-24:00", saturday: "00:00-24:00", sunday: "00:00-24:00" };
const SECRET = "0123456789abcdef-shared-secret";

function store(): Store {
  const s = seed();
  s.crm_contacts = [
    contact("ada", "Ada Lovelace", ["ada@acme.test"], { phones: ["082 123 4567"], account_ids: ["acme"] }),
    contact("bob", "Bob Builder", ["bob@beta.test"], { phones: ["083 555 0001"] }),
  ];
  s.campaigns!.push(
    campaign("camp-own", { delivery: "auto" }),
    campaign("camp-acme", { delivery: "auto", client_kind: "company", client_ref: "acme", client_name: "Acme Plumbing" }),
  );
  s.campaign_steps!.push(
    ...["camp-own", "camp-acme"].flatMap((id) => [{ ...step(id, 1, "a", "", "Hello"), channel: "sms" }, { ...step(id, 2, "a", "", "Again", 2), channel: "sms" }]),
  );
  s.channel_consents = [];
  s.channel_suppressions = [];
  s.channel_messages = [];
  s.sender_identities = [{ company_id: CO, sender_key: "company:acme", from_address: null, from_name: "Acme Plumbing", reply_to: null, sms_from: CLIENT_NUMBER, whatsapp_from: null }];
  return s;
}

const sentMessage = (enrollmentId: string, campaignId: string, to: string, senderKey: string, extra: Record<string, unknown> = {}) => ({
  key: `campaigns:msg:${enrollmentId}:1`, company_id: CO, campaign_id: campaignId, enrollment_id: enrollmentId, step_position: 1, channel: "sms", to_address: to, contact_id: "ada",
  sender_key: senderKey, body: "x", segments: 1, status: "sent", provider_id: `SMsent${enrollmentId}`, provider_status: "queued", error_code: null, error: null, attempts: 1, created_at: new Date().toISOString(), ...extra,
});

async function bootInbound(options: { store?: Store; jev?: boolean; messaging?: Record<string, unknown> } = {}) {
  resetInboundGuard();
  const mock = new MockProvider();
  const s = options.store ?? store();
  const config = {
    timezone: TZ,
    publicBaseUrl: PUBLIC_URL,
    ...(options.jev ? { jev: { apiKey: "test-key" } } : {}),
    messaging: { smsFrom: OWN_NUMBER, ...OPEN, inboundWebhookSecret: SECRET, ...options.messaging },
  };
  const booted = await boot({ store: s, config });
  setMessagingProvider(() => mock);
  return { ...booted, mock, store: s };
}


const interested = () => new Response(JSON.stringify({ model: "gemini-decision-1", answers: { reply_kind: { type: "choice", choice: "interested", probabilities: { interested: 0.97 }, confidence: 0.97 } } }), { status: 200 });

beforeEach(() => resetDecisionBudgetWarnings());
afterEach(() => {
  setMessagingProvider(null);
  vi.unstubAllGlobals();
});

describe("Campaigns Gemini Decisions cap", () => {
  it("is USD 0.25 a month and USD 0.05 a day, all of it open to one company", () => {
    expect(DECISIONS_GEMINI_CAPS).toEqual({ monthCapMicroUsd: 250_000, dayCapMicroUsd: 50_000, companyShare: 1 });
  });

  it("over the day cap: no request, the reply is not read by Jev (a person decides), and the refusal is logged once", async () => {
    const fetchMock = vi.fn(async (_url: string) => interested());
    vi.stubGlobal("fetch", fetchMock);
    const s = store();
    s.campaign_enrollments!.push(enrollment("e-own", "camp-own", "ada"));
    s.channel_messages!.push(sentMessage("e-own", "camp-own", ADA, "own"));
    const { harness, mock } = await bootInbound({ store: s, jev: true });
    await exhaustDecisionsDay(harness.ctx.state, DECISIONS_GEMINI_CAPS);
    mock.inboundQueue.push(reply(ADA, OWN_NUMBER, "Yes please, send a quote", "SMcap1"));
    mock.inboundQueue.push(reply(ADA, OWN_NUMBER, "Yes please, call me", "SMcap2"));
    await harness.runJob("poll-messaging");
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === JEV_URL)).toHaveLength(0);
    // The enrollment is not stopped on Jev's word, and the reply is recorded for a person.
    expect(s.campaign_enrollments![0]).toMatchObject({ status: "running" });
    expect(s.campaign_step_events!.some((e) => e.event_type === "reply")).toBe(true);
    expect(harness.logs.filter((l) => l.level === "warn" && l.message.includes("Gemini Decisions budget"))).toHaveLength(1);
  });

  it("the largest reply state (clipped to 500 characters), held for every attempt, fits the day cap", async () => {
    const tracker = { current: null as ReturnType<typeof reserveTracker> | null };
    vi.stubGlobal("fetch", vi.fn(async () => {
      await tracker.current!.seen();
      return new Response(JSON.stringify({ model: "gemini-decision-1", answers: {} }), { status: 200 });
    }));
    const s = store();
    s.campaign_enrollments!.push(enrollment("e-own", "camp-own", "ada"));
    s.channel_messages!.push(sentMessage("e-own", "camp-own", ADA, "own"));
    const { harness, mock } = await bootInbound({ store: s, jev: true });
    tracker.current = reserveTracker(harness.ctx.state);
    mock.inboundQueue.push(reply(ADA, OWN_NUMBER, "r".repeat(20_000), "SMcap3"));
    await harness.runJob("poll-messaging");
    expect(tracker.current.requests).toBeGreaterThan(0);
    expect(tracker.current.max).toBeGreaterThan(50); // measured 69 micro
    expect(tracker.current.max * ATTEMPTS).toBeLessThanOrEqual(DECISIONS_GEMINI_CAPS.dayCapMicroUsd);
  });
});

/**
 * Stage 4d (plan PAR-9192 revision 2, 5.5 and 7): a person on a client's list (`member:<id>`) has the stop paths a
 * contact has. An unsubscribe, a bounce or a STOP text stops their campaigns and no further step goes out; their
 * reply is matched; a suppressed address is not enrolled; a text without an opt-in for that sender is not sent.
 */
import { afterEach, describe, expect, it } from "vitest";
import { HANDOFF_EVENTS } from "@partnersinbiz/pib-plugin-kit";
import { launchAudience } from "../src/audience.js";
import { getCampaign, listSteps } from "../src/db.js";
import { handleReply } from "../src/mail.js";
import { resetInboundGuard } from "../src/inbound.js";
import { setMessagingProvider } from "../src/messaging.js";
import { suppressAddress } from "../src/suppress.js";
import { boot, campaign, CO, enrollment, member, PAST, PUBLIC_URL, seed, step } from "./helpers/harness.js";
import { MockProvider, reply } from "./helpers/mock-provider.js";
import type { Store } from "./helpers/fake-db.js";

const MIA = "+27" + "821234567";
const CLIENT_NUMBER = "+27" + "835550001";
const OPEN = { weekdays: "00:00-24:00", saturday: "00:00-24:00", sunday: "00:00-24:00" };
const ACME = "company:acme";

afterEach(() => setMessagingProvider(null));

/** Acme's list (Mia, Uma) with an email campaign and an SMS campaign of Acme's, each two steps, and Mia due on both. */
function store(): Store {
  const s = seed();
  s.audience_members = [member("m-mia", { name: "Mia", email: "mia@expo.test", phone: MIA }), member("m-uma", { name: "Uma", email: "uma@expo.test", phone: null })];
  const client = { client_kind: "company", client_ref: "acme", client_name: "Acme Plumbing", audience_mode: "client_list", delivery: "auto" };
  s.campaigns!.push(campaign("camp-mail", client), campaign("camp-sms", client));
  s.campaign_steps!.push(
    step("camp-mail", 1, "a", "Hello", "Hi {{first_name|there}}"), step("camp-mail", 2, "a", "Again", "Hi again", 2),
    { ...step("camp-sms", 1, "a", "", "Hi {{first_name|there}}."), channel: "sms" }, { ...step("camp-sms", 2, "a", "", "Again.", 2), channel: "sms" },
  );
  s.campaign_enrollments!.push(enrollment("e-mail", "camp-mail", "member:m-mia", { next_due_at: PAST }), enrollment("e-sms", "camp-sms", "member:m-mia", { next_due_at: PAST }));
  s.sender_identities = [{ company_id: CO, sender_key: ACME, from_address: "hello@acme.test", from_name: "Acme Plumbing", reply_to: null, sms_from: CLIENT_NUMBER, whatsapp_from: null }];
  s.channel_consents = [{ company_id: CO, channel: "sms", address: MIA, sender_key: ACME, granted: true, basis: "consent", source: "import", evidence: "expo sheet", contact_id: null, recorded_at: PAST, recorded_by: null }];
  s.channel_suppressions = [];
  s.channel_messages = [];
  return s;
}

async function bootList(s: Store = store()) {
  resetInboundGuard();
  const mock = new MockProvider();
  const booted = await boot({ store: s, config: { timezone: "Africa/Johannesburg", publicBaseUrl: PUBLIC_URL, messaging: { smsFrom: "+1" + "4155550100", ...OPEN } } });
  setMessagingProvider(() => mock);
  return { ...booted, mock, store: s };
}

const mails = (s: Store) => (s.outbox ?? []).filter((row) => row.event === "mail.send.requested");
const status = (s: Store, id: string) => s.campaign_enrollments!.find((row) => row.id === id)!.status;

describe("a list member's campaign steps go out like a contact's", () => {
  it("emails and texts the member from the client's sender (the control for every test below)", async () => {
    const { harness, store: s, mock } = await bootList();
    await harness.runJob("open-due-steps");
    expect(mails(s)).toHaveLength(1);
    expect(mails(s)[0]!.payload).toMatchObject({ from: "hello@acme.test", to: [{ email: "mia@expo.test", name: "Mia" }] });
    expect(mock.sent.map((m) => m.to)).toEqual([MIA]);
  });
});

describe("a member who unsubscribes, bounces or texts STOP gets no further step", () => {
  it("email: an unsubscribe for the client's sender stops their campaigns of that sender; nothing more is emailed", async () => {
    const { harness, store: s } = await bootList();
    const out = await suppressAddress(harness.ctx, { companyId: CO, email: "MIA@expo.test", reason: "unsubscribe", scope: "marketing", source: "partnersinbiz.mailbox", senderKey: ACME });
    expect(out.stoppedContacts).toBe(1);
    expect(status(s, "e-mail")).toBe("stopped");
    await harness.runJob("open-due-steps");
    expect(mails(s)).toHaveLength(0);
  });

  it("email: a hard bounce stops every campaign of the member; nothing more is emailed or texted", async () => {
    const { harness, store: s, mock } = await bootList();
    await suppressAddress(harness.ctx, { companyId: CO, email: "mia@expo.test", reason: "bounce", scope: "all", source: "partnersinbiz.mailbox", senderKey: "" });
    expect([status(s, "e-mail"), status(s, "e-sms")]).toEqual(["stopped", "stopped"]);
    await harness.runJob("open-due-steps");
    expect(mails(s)).toHaveLength(0);
    expect(mock.sent).toHaveLength(0);
  });

  it("SMS: STOP to the client's number blocks the number for that sender and stops the member; nothing more is texted", async () => {
    const { harness, store: s, mock, emit } = await bootList();
    mock.inboundQueue.push(reply(MIA, CLIENT_NUMBER, "STOP", "SMstop-mia"));
    await harness.runJob("poll-messaging");
    expect(s.channel_suppressions).toEqual([expect.objectContaining({ address: MIA, sender_key: ACME, reason: "stop_keyword", contact_id: "member:m-mia" })]);
    expect(status(s, "e-sms")).toBe("stopped");
    // A member is not a CRM contact: the CRM hears the withdrawn consent on the number, for the client.
    const consent = emit.mock.calls.filter(([name]) => name === HANDOFF_EVENTS.consentRecorded).map((call) => call[2] as Record<string, any>);
    expect(consent).toEqual([expect.objectContaining({ granted: false, subject: expect.objectContaining({ phone: MIA, contactId: null, clientRef: "acme" }) })]);
    await harness.runJob("open-due-steps");
    expect(mock.sent.filter((m) => m.to === MIA)).toHaveLength(0);
  });
});

describe("a member's reply is matched", () => {
  it("email: a reply from the member's address is recorded on their enrollment and handed to a person by member id", async () => {
    const { harness, store: s } = await bootList();
    const out = await handleReply(harness.ctx, CO, {
      key: "mail:r-1", accountAddress: "hello@acme.test", messageId: "r-1", threadId: "t-1", from: { email: "mia@expo.test", name: "Mia" }, to: [{ email: "hello@acme.test" }],
      subject: "Re: Hello", snippet: "Tell me more", receivedAt: "2026-11-26T09:00:00Z", attachments: [], triage: { category: "reply", urgency: null, needsReply: null, phishing: null, confidence: null }, replyTo: null,
    } as never);
    expect(out).toMatchObject({ matched: true, enrollmentId: "e-mail", campaignId: "camp-mail" });
    expect(s.campaign_step_events!.find((row) => row.event_type === "reply")).toMatchObject({ enrollment_id: "e-mail" });
    const issue = (await harness.ctx.issues.list({ companyId: CO })).find((row) => row.id === out.issueId);
    expect(issue?.description).toContain("`member:m-mia`");
  });
});

describe("enrolling and sending respect suppression and opt-in", () => {
  it("a suppressed address is not enrolled; a member without an opt-in for the sender cannot join a text campaign", async () => {
    const s = store();
    s.suppressions = [{ company_id: CO, email: "uma@expo.test", reason: "unsubscribe", scope: "marketing", sender_key: ACME, contact_id: null, campaign_id: null }];
    s.audience_members!.push(member("m-ola", { name: "Ola", email: null, phone: "+27" + "829990000" }));
    const { harness } = await bootList(s);
    const mail = (await getCampaign(harness.ctx, "camp-mail"))!;
    const byEmail = await launchAudience(harness.ctx, CO, mail, await listSteps(harness.ctx, "camp-mail"));
    // Ola has no email: she is enrolled and her step goes to a person, as for a contact without an address.
    expect(byEmail.eligible.map((c) => c.id)).toEqual(["member:m-mia", "member:m-ola"]);
    expect(byEmail.suppressedCount).toBe(1);
    const sms = (await getCampaign(harness.ctx, "camp-sms"))!;
    const byText = await launchAudience(harness.ctx, CO, sms, await listSteps(harness.ctx, "camp-sms"));
    expect(byText.eligible.map((c) => c.id)).toEqual(["member:m-mia"]);
  });

  it("SMS without an opt-in for this sender is not sent: the step is skipped", async () => {
    const s = store();
    s.channel_consents = [{ ...s.channel_consents![0]!, sender_key: "own" }];
    const { harness, mock } = await bootList(s);
    await harness.runJob("open-due-steps");
    expect(mock.sent).toHaveLength(0);
    expect(s.campaign_step_events).toContainEqual(expect.objectContaining({ enrollment_id: "e-sms", event_type: "skipped", meta: expect.objectContaining({ why: "no opt-in on record for this sender" }) }));
  });

  it("a member is never sent to by another sender than their list's: PiB's own campaign stops them unsent", async () => {
    const s = store();
    s.campaigns!.push(campaign("camp-own", { delivery: "auto" }), campaign("camp-own-sms", { delivery: "auto" }));
    s.campaign_steps!.push(step("camp-own", 1, "a", "Ours", "Hi"), { ...step("camp-own-sms", 1, "a", "", "Hi."), channel: "sms" });
    s.campaign_enrollments = [enrollment("e-own", "camp-own", "member:m-mia", { next_due_at: PAST }), enrollment("e-own-sms", "camp-own-sms", "member:m-mia", { next_due_at: PAST })];
    s.sender_identities!.push({ company_id: CO, sender_key: "own", from_address: "peet@partnersinbiz.online", from_name: "PiB", reply_to: null, sms_from: null, whatsapp_from: null });
    // Even an opt-in for PiB's own number does not make Acme's list member PiB's to text.
    s.channel_consents!.push({ ...s.channel_consents![0]!, sender_key: "own" });
    const { harness, mock } = await bootList(s);
    await harness.runJob("open-due-steps");
    expect(mails(s)).toHaveLength(0);
    expect(mock.sent).toHaveLength(0);
    expect([status(s, "e-own"), status(s, "e-own-sms")]).toEqual(["stopped", "stopped"]);
  });
});

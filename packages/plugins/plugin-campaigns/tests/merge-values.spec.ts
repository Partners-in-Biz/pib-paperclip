/**
 * A campaign's own merge fields through the worker (PAR-15826 plan rev 2, AC 2, 6, 7, 8): the two tools, the Q5 rule
 * on a launched campaign, launch and late enrollment on the real audience, the send guard on every path, the detail
 * view and the approver's sample. The SQL itself runs on Postgres in merge-values.pg.spec.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { getCampaign, listSteps, enrollmentById } from "../src/db.js";
import { failStep, handSentEmail } from "../src/mail.js";
import { setMessagingProvider } from "../src/messaging.js";
import { boot, campaign, CO, contact, enrollment, PAST, PUBLIC_URL, seed, seedIssue, step } from "./helpers/harness.js";
import { MockProvider } from "./helpers/mock-provider.js";
import type { Row, Store } from "./helpers/fake-db.js";

afterEach(() => setMessagingProvider(null));

const OTHER = "22222222-2222-4222-8222-222222222222";
const BOARD = { type: "user" as const, userId: "user-peet" };
const AGENT = { companyId: CO, agentId: "agent-camp" };
const ORIGIN = "plugin:partnersinbiz.campaigns";
const REDEEM = "https://apps.apple.com/redeem?ctx=offercodes&id=6761457423&code={{offer_code}}";
const FILLED = (code: string) => `https://apps.apple.com/redeem?ctx=offercodes&id=6761457423&code=${code}`;

type Booted = Awaited<ReturnType<typeof boot>>;
type Out = { data?: Record<string, any>; error?: string };

function store(status: string, extra: Row = {}): Store {
  const s = seed();
  s.campaigns!.push(campaign("camp-v", { status, audience_tags: ["vip"], owner_user_id: "user-peet", ...extra }));
  s.campaign_steps!.push(step("camp-v", 1, "a", "Your Velox code, {{first_name|there}}", `Hi {{first_name}}, redeem here: ${REDEEM}`), step("camp-v", 2, "a", "Reminder", `Still yours: ${REDEEM}`, 3));
  s.campaign_merge_values = [];
  return s;
}
const value = (email: string, v: string, campaignId = "camp-v") => ({ company_id: CO, campaign_id: campaignId, field_key: "offer_code", email, value: v, set_by: null });
const set = (b: Booted, params: Record<string, unknown>, ctx: { companyId: string; agentId?: string } = AGENT) => b.harness.executeTool<Out>("set-campaign-merge-values", { campaignId: "camp-v", field: "offer_code", ...params }, ctx as never);
const list = (b: Booted, params: Record<string, unknown> = {}, ctx: { companyId: string; agentId?: string } = AGENT) => b.harness.executeTool<Out>("list-campaign-merge-values", { campaignId: "camp-v", ...params }, ctx as never);
const stepIssues = async (b: Booted) => (await b.harness.ctx.issues.list({ companyId: CO, originKind: ORIGIN })).filter((issue) => /^campaigns:step:/.test(String(issue.originId)));

describe("set-campaign-merge-values and list-campaign-merge-values", () => {
  it("checks every row first and writes nothing when one is bad", async () => {
    const b = await boot({ store: store("draft") });
    const bad = await set(b, { rows: [{ email: "ada@acme.test", value: "OK1" }, { email: "not-an-email", value: "X" }, { email: "bob@beta.test", value: "has<angle" }, { email: "uma@x.test", value: "" }, { email: "ADA@acme.test", value: "dup" }] });
    expect(bad.data).toMatchObject({ written: false, set: 0 });
    expect(bad.data!.rejected.map((r: { index: number }) => r.index)).toEqual([1, 2, 3, 4]);
    expect(b.store.campaign_merge_values).toEqual([]);
    expect((await set(b, { field: "first_name", rows: [] })).error).toMatch(/built-in/);
    expect((await set(b, { field: "Offer-Code", rows: [] })).error).toMatch(/lower case/);
    const many = Array.from({ length: 1001 }, (_, i) => ({ email: `p${i}@x.test`, value: `C${i}` }));
    expect((await set(b, { rows: many })).error).toMatch(/At most 1000/);
  });

  it("upserts, reports unchanged rows, removes, replaces; list returns the same rowsHash; the log has counts only", async () => {
    const b = await boot({ store: store("draft") });
    const first = await set(b, { rows: [{ email: "Ada@Acme.test", value: "SCHTEST01" }, { email: "bob@beta.test", value: "SCHTEST02" }] });
    expect(first.data).toMatchObject({ written: true, set: 2, unchanged: 0, removed: 0, count: 2 });
    const read = await list(b);
    expect(read.data!.fields).toEqual([{ field: "offer_code", count: 2, rowsHash: first.data!.rowsHash, rows: [{ email: "ada@acme.test", value: "SCHTEST01" }, { email: "bob@beta.test", value: "SCHTEST02" }], capped: false }]);
    const again = await set(b, { rows: [{ email: "ada@acme.test", value: "SCHTEST01" }, { email: "bob@beta.test", value: "SCHTEST09" }] });
    expect(again.data).toMatchObject({ set: 1, unchanged: 1, removed: 0 });
    const replaced = await set(b, { rows: [{ email: "uma@x.test", value: "SCHTEST03" }], replace: true });
    expect(replaced.data).toMatchObject({ set: 1, removed: 2, count: 1 });
    expect((await set(b, { remove: ["uma@x.test"] })).data).toMatchObject({ removed: 1, count: 0 });
    const logged = JSON.stringify(b.harness.activity);
    expect(b.harness.activity.map((a) => a.metadata?.action)).toEqual(["set-merge-values", "set-merge-values", "set-merge-values", "set-merge-values"]);
    expect(logged).not.toMatch(/SCHTEST/);
  });

  it("a change on a draft cancels its open approval", async () => {
    const s = store("draft", { approval_issue_id: "appr-1" });
    const b = await boot({ store: s });
    seedIssue(b.harness, s, { id: "appr-1", status: "todo", assigneeUserId: "user-peet" });
    const out = await set(b, { rows: [{ email: "ada@acme.test", value: "A1" }] });
    expect(out.data!.approvalReset).toBe(true);
    expect((await b.harness.ctx.issues.get("appr-1", CO))!.status).toBe("cancelled");
    expect(s.campaigns![0]!.approval_issue_id).toBeNull();
  });

  it("another company can neither set nor list this campaign's values", async () => {
    const s = store("draft");
    s.campaign_merge_values!.push(value("ada@acme.test", "A1"));
    const b = await boot({ store: s });
    b.harness.seed({ companies: [{ id: OTHER, issuePrefix: "OTH", name: "Other" } as never], agents: [{ id: "agent-other", companyId: OTHER, name: "other", status: "idle" } as never] });
    const other = { companyId: OTHER, agentId: "agent-other" };
    expect((await set(b, { rows: [{ email: "ada@acme.test", value: "EVIL" }] }, other)).error).toMatch(/not found/);
    expect((await list(b, {}, other)).error).toMatch(/not found/);
    expect(s.campaign_merge_values).toEqual([value("ada@acme.test", "A1")]);
  });
});

describe("Q5: values on a launched campaign", () => {
  function launched(): Store {
    const s = store("active");
    s.campaign_enrollments!.push(
      enrollment("e-ada", "camp-v", "ada"),
      // Bob was sent step 1 (which carries the field) and waits for step 2.
      enrollment("e-bob", "camp-v", "bob", { step_position: 2 }),
    );
    s.campaign_merge_values!.push(value("ada@acme.test", "A1"), value("bob@beta.test", "B1"));
    return s;
  }

  it("adds a missing value, changes one nobody was sent, and refuses one already sent with the way out", async () => {
    const s = launched();
    const b = await boot({ store: s });
    expect((await set(b, { rows: [{ email: "uma@x.test", value: "U1" }, { email: "ada@acme.test", value: "A2" }] })).data).toMatchObject({ written: true, set: 2 });
    const refused = await set(b, { rows: [{ email: "ada@acme.test", value: "A3" }, { email: "bob@beta.test", value: "B2" }] });
    expect(refused.data).toMatchObject({ written: false });
    expect(refused.data!.rejected).toEqual([{ index: 1, email: "bob@beta.test", reason: expect.stringMatching(/stop-enrollment.*enroll-contact/) }]);
    expect((await set(b, { remove: ["bob@beta.test"] })).data!.rejected[0].reason).toMatch(/already sent/);
    expect(s.campaign_merge_values!.find((r) => r.email === "ada@acme.test")!.value).toBe("A2");
  });

  it("stop, set, enroll again: the person path works", async () => {
    const s = launched();
    const b = await boot({ store: s });
    expect((await b.harness.executeTool<Out>("stop-enrollment", { enrollmentId: "e-bob" }, AGENT as never)).error).toBeUndefined();
    expect((await set(b, { rows: [{ email: "bob@beta.test", value: "B2" }] })).data).toMatchObject({ written: true, set: 1 });
    const enrolled = await b.harness.performAction<Record<string, unknown>>("campaigns.enroll", { campaignId: "camp-v", contactId: "bob" }, { companyId: CO, actor: BOARD as never });
    expect(enrolled).toBeTruthy();
    expect(s.campaign_enrollments!.filter((r) => r.contact_id === "bob" && r.status === "running")).toHaveLength(1);
  });

  it("enroll-contact into a running campaign refuses a contact without a value", async () => {
    const s = launched();
    const b = await boot({ store: s });
    await expect(b.harness.performAction("campaigns.enroll", { campaignId: "camp-v", contactId: "uma" }, { companyId: CO, actor: BOARD as never })).rejects.toThrow(/Uma Gone cannot be enrolled yet: \{\{offer_code\}\} has no value/);
  });
});

describe("launch on the real audience", () => {
  function approvedDraft(): Store {
    const s = store("draft", { audience_tags: [], approval_issue_id: "appr-1" });
    s.campaign_merge_values!.push(value("ada@acme.test", "A1"));
    return s;
  }

  it("refuses with the names and the contactIds way out, then launches the people who have values", async () => {
    const s = approvedDraft();
    const b = await boot({ store: s });
    b.harness.seed({ issues: [{ id: "appr-1", companyId: CO, title: "Approve", status: "done", description: "- **Audience:** All contacts (4)." } as never] });
    const refused = await b.harness.performAction("campaigns.launch", { campaignId: "camp-v" }, { companyId: CO, actor: BOARD as never }).then(() => "", (error: Error) => error.message);
    // Carl has no email address, so he can never have a value: he is named too.
    expect(refused).toContain("{{offer_code}} has no value for 3 contacts: Bob Builder, Carl NoMail, Uma Gone.");
    expect(refused).toContain("launch-campaign contactIds");
    expect(s.campaign_enrollments).toEqual([]);
    const out = await b.harness.performAction<{ enrolled: number }>("campaigns.launch", { campaignId: "camp-v", contactIds: ["ada"] }, { companyId: CO, actor: BOARD as never });
    expect(out.enrolled).toBe(1);
  });
});

describe("the send guard", () => {
  function due(delivery: string, contactId = "ada"): Store {
    const s = store("active", { delivery });
    s.campaign_enrollments!.push(enrollment("e1", "camp-v", contactId, { next_due_at: PAST }));
    // The field is declared (Bob has a value), Ada has none yet.
    s.campaign_merge_values!.push(value("bob@beta.test", "B1"));
    return s;
  }
  const stillDue = (s: Store) => expect(s.campaign_enrollments![0]).toMatchObject({ status: "running", step_position: 1, next_due_at: PAST, sending_key: null, open_issue_id: null });

  it("automatic email: nothing goes to the Mailbox, the step stays due and goes out once the value is added", async () => {
    const s = due("email");
    const b = await boot({ store: s });
    await b.harness.runJob("open-due-steps");
    expect(s.outbox).toEqual([]);
    expect(b.emit).not.toHaveBeenCalledWith("mail.send.requested", expect.anything(), expect.anything());
    stillDue(s);
    expect(await stepIssues(b)).toEqual([]);
    await set(b, { rows: [{ email: "ada@acme.test", value: "SCHTEST01" }] });
    await b.harness.runJob("open-due-steps");
    expect(s.outbox).toHaveLength(1);
    expect(s.outbox![0]!.payload.text).toContain(`redeem here: ${FILLED("SCHTEST01")}`);
    expect(s.outbox![0]!.payload.html).toContain(FILLED("SCHTEST01").replace(/&/g, "&amp;"));
  });

  it("a values read that fails holds the send", async () => {
    const s = due("email");
    s.campaign_merge_values!.push(value("ada@acme.test", "SCHTEST01"));
    const b = await boot({ store: s });
    const query = b.db.query.bind(b.db);
    (b.db as { query: typeof query }).query = (async (sql: string, params?: unknown[]) => {
      if (/campaign_merge_values/.test(sql) && /email = \$3/.test(sql)) throw new Error("db down");
      return query(sql, params);
    }) as typeof query;
    await b.harness.runJob("open-due-steps");
    expect(s.outbox).toEqual([]);
    stillDue(s);
  });

  it("issue delivery: no step issue with a token; it opens with the code once the value is added", async () => {
    const s = due("issue");
    const b = await boot({ store: s });
    await b.harness.runJob("open-due-steps");
    expect(await stepIssues(b)).toEqual([]);
    stillDue(s);
    await set(b, { rows: [{ email: "ada@acme.test", value: "SCHTEST01" }] });
    await b.harness.runJob("open-due-steps");
    const [issue] = await stepIssues(b);
    expect(issue!.description).toContain(FILLED("SCHTEST01"));
    expect(issue!.description).not.toContain("{{offer_code}}");
  });

  it("no address (the issue fallback): no step issue, still due", async () => {
    const s = due("email", "carl");
    const b = await boot({ store: s });
    await b.harness.runJob("open-due-steps");
    expect(await stepIssues(b)).toEqual([]);
    stillDue(s);
  });

  it("handSentEmail returns the gaps and never throws; failStep never shows the token", async () => {
    const s = due("email");
    const b = await boot({ store: s });
    const ctx = b.harness.ctx;
    const camp = (await getCampaign(ctx, "camp-v"))!;
    const steps = await listSteps(ctx, "camp-v");
    const ada = { name: "Ada Lovelace", emails: ["ada@acme.test"], account_ids: [] as string[] };
    expect((await handSentEmail(ctx, { companyId: CO, campaign: camp, step: steps[0]!, contact: ada })).gaps).toEqual(["{{offer_code}}"]);
    const broken = { ...ctx, db: { ...ctx.db, query: async () => { throw new Error("boom"); } } } as typeof ctx;
    const out = await handSentEmail(broken, { companyId: CO, campaign: camp, step: steps[0]!, contact: ada });
    expect(out.gaps.length).toBeGreaterThan(0);
    await failStep(ctx, (await enrollmentById(ctx, "e1"))!, steps, "The Mailbox said no");
    const issues = await ctx.issues.list({ companyId: CO, originKind: ORIGIN });
    const failed = issues.find((issue) => /not sent/.test(issue.title));
    expect(failed!.description).toContain("set-campaign-merge-values");
    expect(failed!.title).not.toContain("{{");
    expect(failed!.description).not.toContain("{{offer_code}}");
  });

  it("SMS and a WhatsApp template: no message row, no provider call, until the value is there", async () => {
    for (const channel of ["sms", "whatsapp"] as const) {
      const s = due("auto");
      s.campaign_steps = [{ ...step("camp-v", 1, "a", "", "Your code {{offer_code}}"), channel, ...(channel === "whatsapp" ? { template_ref: "HX0123456789abcdef0123456789abcdef", template_vars: ["{{first_name}}", "{{offer_code}}"] } : {}) }];
      s.crm_contacts = [contact("ada", "Ada Lovelace", ["ada@acme.test"], { phones: ["082 123 4567"], tags: ["vip"] }), contact("bob", "Bob Builder", ["bob@beta.test"], { tags: ["vip"] })];
      s.channel_consents = [{ company_id: CO, channel, address: "+27821234567", sender_key: "own", granted: true, basis: "consent", source: "form", evidence: "form", contact_id: null, recorded_at: PAST, recorded_by: null }];
      s.channel_suppressions = [];
      s.channel_messages = [];
      const mock = new MockProvider();
      const b = await boot({ store: s, config: { timezone: "Africa/Johannesburg", publicBaseUrl: PUBLIC_URL, messaging: { smsFrom: "+14155550100", whatsappFrom: "+14155558886", weekdays: "00:00-24:00", saturday: "00:00-24:00", sunday: "00:00-24:00" } } });
      setMessagingProvider(() => mock);
      await b.harness.runJob("open-due-steps");
      expect(mock.sent, channel).toEqual([]);
      expect(s.channel_messages, channel).toEqual([]);
      stillDue(s);
      await set(b, { rows: [{ email: "ada@acme.test", value: "SCHTEST01" }] });
      await b.harness.runJob("open-due-steps");
      expect(mock.sent, channel).toHaveLength(1);
      if (channel === "sms") expect(mock.sent[0]!.body).toContain("Your code SCHTEST01");
      else expect(mock.sent[0]!.template).toEqual({ ref: "HX0123456789abcdef0123456789abcdef", vars: { "1": "Ada", "2": "SCHTEST01" } });
    }
  });
});

describe("what a person sees", () => {
  it("the detail view of a running campaign counts the enrolled contacts without a value", async () => {
    const s = store("active");
    s.campaign_enrollments!.push(enrollment("e-ada", "camp-v", "ada"), enrollment("e-bob", "camp-v", "bob"), enrollment("e-uma", "camp-v", "uma"));
    s.campaign_merge_values!.push(value("ada@acme.test", "A1"));
    const b = await boot({ store: s });
    const detail = await b.harness.performAction<Record<string, any>>("campaigns.detail", { campaignId: "camp-v" }, { companyId: CO, actor: BOARD as never });
    expect(detail.mergeMissing).toEqual([{ field: "offer_code", count: 2 }]);
  });

  it("the approval request shows each step filled in for one person, with the final link", async () => {
    const s = store("draft");
    s.campaign_merge_values!.push(value("ada@acme.test", "SCHTEST01"), value("bob@beta.test", "SCHTEST02"), value("uma@x.test", "SCHTEST03"));
    const b = await boot({ store: s });
    const out = await b.harness.executeTool<Out>("request-campaign-approval", { campaignId: "camp-v" }, AGENT as never);
    expect(out.error).toBeUndefined();
    const issue = await b.harness.ctx.issues.get(String(out.data!.approvalIssueId), CO);
    expect(issue!.description).toContain("**Filled in for one person**");
    expect(issue!.description).toContain(`For Ada Lovelace: **Your Velox code, Ada**\nHi Ada, redeem here: ${FILLED("SCHTEST01")}`);
    expect(issue!.description).toContain(`2. For Ada Lovelace: **Reminder**\nStill yours: ${FILLED("SCHTEST01")}`);
  });
});

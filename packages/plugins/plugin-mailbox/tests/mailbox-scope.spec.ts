import { describe, expect, it, vi } from "vitest";
import { canManageAccount, canSeeAccount, visibleAccountIds, type MailboxViewer } from "../src/mailbox-scope.js";
import { defaultMailboxes } from "../src/delegations.js";
import { openReplyIssues } from "../src/gmail/sync.js";
import type { AccountRow, MessageRow } from "../src/gmail/types.js";
import type { Env } from "../src/gmail/env.js";
import type { LoadedConfig } from "../src/config.js";

function makeAccount(overrides: Partial<AccountRow> = {}): AccountRow {
  return {
    id: "acc-1",
    company_id: "co-1",
    provider: "gmail",
    address: "user@example.com",
    status: "connected",
    token_sealed: "sealed",
    token_expires_at: null,
    scopes: null,
    history_id: null,
    last_sync_at: null,
    last_error: null,
    sync_stats: {},
    connected_by_user_id: "u-owner",
    connected_at: null,
    alert_issue_id: null,
    is_default: false,
    label_ids: {},
    owner_user_id: "u-owner",
    visibility: "private",
    shared_with_user_ids: [],
    auto_tasks_mode: "company_default",
    client_kind: null,
    client_ref: null,
    from_name: null,
    reply_to: null,
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeMessage(overrides: Partial<MessageRow> = {}): MessageRow {
  return {
    id: "msg-1",
    company_id: "co-1",
    account_id: "acc-1",
    subject: "Need a quote",
    body: "",
    direction: "inbound",
    status: "synced",
    created_at: "2026-12-02T08:00:00.000Z",
    read_at: null,
    gmail_message_id: "gm-1",
    gmail_thread_id: "th-1",
    rfc_message_id: "<1@example.com>",
    in_reply_to: null,
    refs: [],
    from_addr: { email: "client@acme.com", name: "Client" },
    to_addrs: [{ email: "user@example.com" }],
    cc_addrs: [],
    bcc_addrs: [],
    snippet: "Can you send a quote?",
    labels: ["INBOX", "UNREAD"],
    attachments: [],
    bulk: false,
    received_at: new Date().toISOString(),
    triage: {
      category: "client",
      urgency: 2,
      needsReply: 0.9,
      phishing: 0,
      confidence: 0.9,
      source: "rules",
      clientKind: null,
      clientRef: null,
      clientName: null,
      clientSource: null,
      decisionIds: {},
      model: null,
      labels: [],
    },
    triaged_at: new Date().toISOString(),
    category: "client",
    urgency: 2,
    needs_reply: 0.9,
    phishing: 0,
    client_kind: null,
    client_ref: null,
    reply_to: null,
    sent_context: null,
    send_key: null,
    draft: null,
    send_error: null,
    bounce: null,
    reply_to_addr: null,
    map_state: null,
    map_id: null,
    ...overrides,
  };
}

describe("mailbox-scope visibility and management", () => {
  const owner: MailboxViewer = { userId: "u-peet", isAdmin: true, ownCompanyIds: null };
  const employeeA: MailboxViewer = { userId: "u-stean", isAdmin: false, ownCompanyIds: new Set(["crm-co-1"]) };
  const employeeB: MailboxViewer = { userId: "u-other", isAdmin: false, ownCompanyIds: new Set() };

  const peetPrivate = makeAccount({ id: "acc-peet", owner_user_id: "u-peet", visibility: "private" });
  const steanPrivate = makeAccount({ id: "acc-stean", owner_user_id: "u-stean", visibility: "private", auto_tasks_mode: "off" });
  const sharedEveryone = makeAccount({ id: "acc-hello", owner_user_id: "agent:op", visibility: "shared", shared_with_user_ids: [] });
  const sharedWithStean = makeAccount({ id: "acc-sales", owner_user_id: "u-peet", visibility: "shared", shared_with_user_ids: ["u-stean"] });
  const clientCo1 = makeAccount({ id: "acc-c1", owner_user_id: "agent:op", client_kind: "company", client_ref: "crm-co-1" });
  const clientCo2 = makeAccount({ id: "acc-c2", owner_user_id: "agent:op", client_kind: "company", client_ref: "crm-co-2" });

  it("isolates private mailboxes in both directions (including hiding employee private mail from owners)", () => {
    expect(canSeeAccount(owner, peetPrivate)).toBe(true);
    expect(canSeeAccount(owner, steanPrivate)).toBe(false);
    expect(canSeeAccount(employeeA, steanPrivate)).toBe(true);
    expect(canSeeAccount(employeeA, peetPrivate)).toBe(false);
    expect(canSeeAccount(employeeB, steanPrivate)).toBe(false);
  });

  it("handles shared mailboxes for everyone and for specific team members", () => {
    expect(canSeeAccount(owner, sharedEveryone)).toBe(true);
    expect(canSeeAccount(employeeA, sharedEveryone)).toBe(true);
    expect(canSeeAccount(employeeB, sharedEveryone)).toBe(true);

    expect(canSeeAccount(owner, sharedWithStean)).toBe(true);
    expect(canSeeAccount(employeeA, sharedWithStean)).toBe(true);
    expect(canSeeAccount(employeeB, sharedWithStean)).toBe(false);
  });

  it("scopes client mailboxes to owners and linked employees who manage that CRM company", () => {
    expect(canSeeAccount(owner, clientCo1)).toBe(true);
    expect(canSeeAccount(owner, clientCo2)).toBe(true);
    expect(canSeeAccount(employeeA, clientCo1)).toBe(true);
    expect(canSeeAccount(employeeA, clientCo2)).toBe(false);
    expect(canSeeAccount(employeeB, clientCo1)).toBe(false);
  });

  it("restricts management so employees can only manage their own mailbox", () => {
    expect(canManageAccount(employeeA, steanPrivate)).toBe(true);
    expect(canManageAccount(employeeA, sharedEveryone)).toBe(false);
    expect(canManageAccount(employeeA, sharedWithStean)).toBe(false);
    expect(canManageAccount(employeeA, clientCo1)).toBe(false);
    expect(canManageAccount(owner, peetPrivate)).toBe(true);
    expect(canManageAccount(owner, sharedEveryone)).toBe(true);
    expect(canManageAccount(owner, clientCo1)).toBe(true);
    expect(canManageAccount(owner, steanPrivate)).toBe(false);
  });

  it("computes visibleAccountIds accurately", () => {
    const all = [peetPrivate, steanPrivate, sharedEveryone, sharedWithStean, clientCo1, clientCo2];
    expect([...visibleAccountIds(owner, all)].sort()).toEqual(["acc-c1", "acc-c2", "acc-hello", "acc-peet", "acc-sales"]);
    expect([...visibleAccountIds(employeeA, all)].sort()).toEqual(["acc-c1", "acc-hello", "acc-sales", "acc-stean"]);
    expect([...visibleAccountIds(employeeB, all)].sort()).toEqual(["acc-hello"]);
  });

  it("excludes private non-company-default mailboxes from default agent delegations", () => {
    const list = [
      peetPrivate,
      steanPrivate,
      makeAccount({ id: "acc-owner-mode", owner_user_id: "u-stean", auto_tasks_mode: "owner" }),
      clientCo1,
    ];
    expect(defaultMailboxes(list).map((a) => a.id)).toEqual(["acc-peet"]);
  });
});

describe("openReplyIssues auto_tasks_mode", () => {
  function makeEnv() {
    const created: Array<Record<string, unknown>> = [];
    const ctx = {
      issues: {
        create: vi.fn(async (input: Record<string, unknown>) => {
          created.push(input);
          return { id: `iss-${created.length}` };
        }),
        requestWakeup: vi.fn(async () => undefined),
      },
      agents: { list: vi.fn(async () => [{ id: "ag-triage", name: "Operator", status: "idle" }]) },
      state: { get: vi.fn(async () => null) },
      logger: { info: vi.fn() },
    };
    const store = {
      claimThreadIssue: vi.fn(async () => true),
      setThreadIssue: vi.fn(async () => undefined),
      listAccounts: vi.fn(async () => []),
      replyThread: vi.fn(async () => []),
    };
    const env = { ctx, store, now: () => Date.now() } as unknown as Env;
    const loaded = {
      companyId: "co-1",
      config: { replyIssues: true, triageAssignee: { agentId: "ag-triage" } },
    } as unknown as LoadedConfig;
    return { env, loaded, created };
  }

  it("creates no reply tasks when auto_tasks_mode is off", async () => {
    const { env, loaded, created } = makeEnv();
    const acc = makeAccount({ owner_user_id: "u-stean", auto_tasks_mode: "off" });
    const count = await openReplyIssues(env, loaded, acc, [makeMessage()]);
    expect(count).toBe(0);
    expect(created).toHaveLength(0);
  });

  it("assigns reply tasks to the mailbox owner with actingUserId when auto_tasks_mode is owner", async () => {
    const { env, loaded, created } = makeEnv();
    const acc = makeAccount({ owner_user_id: "u-stean", auto_tasks_mode: "owner" });
    const count = await openReplyIssues(env, loaded, acc, [makeMessage()]);
    expect(count).toBe(1);
    expect(created[0]).toMatchObject({
      assigneeUserId: "u-stean",
      actor: { actorUserId: "u-stean" },
    });
  });

  it("opens no reply task for team mail, where every sender and recipient is ours (PAR-17319)", async () => {
    const { env, loaded, created } = makeEnv();
    const acc = makeAccount({ owner_user_id: "u-peet", auto_tasks_mode: "company_default", address: "peet.stander@partnersinbiz.online" });
    const team = makeMessage({ from_addr: { email: "stean@partnersinbiz.online", name: "Stean" }, to_addrs: [{ email: "peet.stander@partnersinbiz.online" }] });
    expect(await openReplyIssues(env, loaded, acc, [team])).toBe(0);
    expect(created).toHaveLength(0);
    // The same mail with a client on copy is a client's mail and opens one.
    expect(await openReplyIssues(env, loaded, acc, [{ ...team, cc_addrs: [{ email: "client@acme.com" }] }])).toBe(1);
  });

  it("routes reply tasks to company default triage while tagging actingUserId when auto_tasks_mode is company_default", async () => {
    const { env, loaded, created } = makeEnv();
    const acc = makeAccount({ owner_user_id: "u-peet", auto_tasks_mode: "company_default" });
    const count = await openReplyIssues(env, loaded, acc, [makeMessage()]);
    expect(count).toBe(1);
    expect(created[0]).toMatchObject({
      assigneeAgentId: "ag-triage",
      actor: { actorUserId: "u-peet" },
    });
  });
});

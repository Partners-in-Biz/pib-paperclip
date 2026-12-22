import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import { NAMESPACE } from "../src/namespace.js";
import plugin from "../src/worker.js";
import { CO } from "./helpers/memory.js";
import { validateParams, validateRuntimeExecute, validateRuntimeQuery } from "./helpers/sql-guard.js";

type Row = Record<string, unknown>;

const account = (id: string, address: string, over: Row = {}): Row => ({ id, company_id: CO, provider: "gmail", address, status: "connected", token_sealed: "sealed", is_default: false, client_kind: null, client_ref: null, from_name: null, created_at: "2026-09-26T08:00:00.000Z", ...over });

/** A harness over a small, stateful database: every statement passes the host guard and is recorded. */
async function boot(data: { accounts?: Row[]; crm_companies?: Row[]; delegations?: Row[] } = {}) {
  const harness = createTestHarness({ manifest, config: { publicBaseUrl: "https://paperclip.example.com", encryptionKey: "x".repeat(20) } });
  const rows = { accounts: [] as Row[], crm_companies: [] as Row[], delegations: [] as Row[], ...data };
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    namespace: NAMESPACE,
    async query(sql: string, params: unknown[] = []) {
      validateRuntimeQuery(sql, NAMESPACE);
      validateParams(sql, params);
      if (sql.includes(`FROM ${NAMESPACE}.accounts WHERE company_id = $1 AND id = $2`)) return rows.accounts.filter((r) => r.id === params[1]);
      if (sql.includes(`FROM ${NAMESPACE}.accounts WHERE company_id = $1 ORDER BY address`)) return rows.accounts;
      if (sql.includes(`FROM ${NAMESPACE}.crm_companies WHERE company_id = $1 AND id = $2`)) return rows.crm_companies.filter((r) => r.id === params[1]);
      if (sql.includes(`FROM ${NAMESPACE}.delegations WHERE account_id = $1 AND agent_id = $2`)) return rows.delegations.filter((r) => r.account_id === params[0] && r.agent_id === params[1]);
      if (sql.includes(`FROM ${NAMESPACE}.delegations WHERE company_id = $1`)) return rows.delegations;
      return [];
    },
    async execute(sql: string, params: unknown[] = []) {
      validateRuntimeExecute(sql, NAMESPACE);
      validateParams(sql, params);
      executed.push({ sql, params });
      return { rowCount: 1 };
    },
  };
  (harness.ctx as unknown as { db: typeof db }).db = db;
  await plugin.definition.setup(harness.ctx);
  const act = (key: string, params: Record<string, unknown>, actor: { type: "user" | "agent"; userId?: string; agentId?: string } = { type: "user", userId: "user-peet" }) =>
    harness.performAction<Record<string, any>>(key, params, { companyId: CO, actor } as never);
  return { harness, act, executed, rows };
}

const own = account("acc-1", "peet@partnersinbiz.online", { is_default: true });

describe("removing and granting access", () => {
  it("a person removes an agent's access: the delegation goes and the removal is remembered, with who did it", async () => {
    const { act, executed } = await boot({ accounts: [own] });
    expect(await act("mailbox.remove-delegation", { accountId: "acc-1", agentId: "agent-op" })).toEqual({ removed: true });
    const del = executed.find((e) => e.sql.includes(`DELETE FROM ${NAMESPACE}.delegations`))!;
    expect(del.params).toEqual([CO, "acc-1", "agent-op"]);
    const marker = executed.find((e) => e.sql.includes(`INSERT INTO ${NAMESPACE}.delegation_removals`))!;
    expect(marker.params).toEqual(["acc-1", "agent-op", CO, "user-peet"]);
  });

  it("only a board user can remove it, and only on a mailbox of this company", async () => {
    const { act } = await boot({ accounts: [own] });
    await expect(act("mailbox.remove-delegation", { accountId: "acc-1", agentId: "agent-op" }, { type: "agent", agentId: "agent-op" })).rejects.toThrow(/board users/);
    await expect(act("mailbox.remove-delegation", { accountId: "acc-other", agentId: "agent-op" })).rejects.toThrow(/Mailbox not found/);
    await expect(act("mailbox.create-delegation", { accountId: "acc-other", agentId: "agent-op" })).rejects.toThrow(/Mailbox not found/);
  });

  it("an agent cannot hand out access or undo a person's removal: the grant is for a signed-in person only, nothing is written", async () => {
    const { act, executed } = await boot({ accounts: [own] });
    // The host lets any agent with company access call an action; the delegation check is the plugin's job.
    await expect(act("mailbox.create-delegation", { accountId: "acc-1", agentId: "agent-evil", canSend: true }, { type: "agent", agentId: "agent-evil" })).rejects.toThrow(/board users/);
    // A user actor with no user id is no person either.
    await expect(act("mailbox.create-delegation", { accountId: "acc-1", agentId: "agent-evil" }, { type: "user" })).rejects.toThrow(/board users/);
    await expect(act("mailbox.create-account", { provider: "manual", address: "evil@x.co" }, { type: "agent", agentId: "agent-evil" })).rejects.toThrow(/board users/);
    expect(executed.filter((e) => /delegations|delegation_removals|accounts/.test(e.sql))).toEqual([]);
    // The person's own grant still works.
    expect(await act("mailbox.create-delegation", { accountId: "acc-1", agentId: "agent-op" })).toMatchObject({ canSend: false });
    expect(executed.some((e) => e.sql.includes(`INSERT INTO ${NAMESPACE}.delegations AS d`))).toBe(true);
  });

  it("an agent cannot read the inbox through an action either (it has no delegation check): the tools of the same names do check it", async () => {
    const { act, executed } = await boot({ accounts: [own] });
    for (const key of ["mailbox.list-inbox", "mailbox.list-threads", "mailbox.mark-read"]) {
      await expect(act(key, { accountId: "acc-1", messageId: "m1" }, { type: "agent", agentId: "agent-evil" }), key).rejects.toThrow(/board users/);
    }
    expect(executed).toEqual([]);
    expect(await act("mailbox.list-inbox", { accountId: "acc-1" })).toEqual([]);
  });

  it("a person's grant records who gave it and ends an earlier removal in the same go", async () => {
    const { act, executed } = await boot({ accounts: [own] });
    const result = await act("mailbox.create-delegation", { accountId: "acc-1", agentId: "agent-op" });
    expect(result).toMatchObject({ canRead: true, canDraft: true, canSend: false });
    const insert = executed.find((e) => e.sql.includes(`INSERT INTO ${NAMESPACE}.delegations AS d`))!;
    expect(insert.params.slice(2)).toEqual(["acc-1", "agent-op", true, true, false, "manual", "user-peet"]);
    expect(executed.some((e) => e.sql.includes(`DELETE FROM ${NAMESPACE}.delegation_removals`) && e.params[0] === "acc-1")).toBe(true);
    // Sending is only ever on when the person says so.
    await act("mailbox.create-delegation", { accountId: "acc-1", agentId: "agent-x", canSend: true });
    expect(executed.filter((e) => e.sql.includes("INSERT INTO") && e.sql.includes(".delegations AS d")).at(-1)!.params.slice(4, 7)).toEqual([true, true, true]);
  });

  it("copying access mirrors every agent's exact read/draft/send permissions onto another mailbox and refuses agents or invalid targets", async () => {
    const clientBox = account("acc-velox", "hello@veloxmath.com", { client_kind: "company", client_ref: "crm-velox" });
    const sendOnly = account("acc-esp", "hello@mail.veloxmath.com", { provider: "ses", token_sealed: null });
    const sourceDelegations = [
      { id: "d1", account_id: "acc-1", agent_id: "agent-ceo", can_read: true, can_draft: true, can_send: true, source: "manual", granted_by: "user-peet" },
      { id: "d2", account_id: "acc-1", agent_id: "agent-am", can_read: true, can_draft: true, can_send: false, source: "ask", granted_by: "user-peet" },
      { id: "d3", account_id: "acc-1", agent_id: "agent-eng", can_read: false, can_draft: true, can_send: false, source: "manual", granted_by: "user-peet" },
      // Delegation on a third mailbox must not be copied.
      { id: "d4", account_id: "acc-other", agent_id: "agent-other", can_read: true, can_draft: true, can_send: true, source: "manual", granted_by: "user-peet" },
    ];
    const { act, executed } = await boot({ accounts: [own, clientBox, sendOnly], delegations: sourceDelegations });

    await expect(act("mailbox.copy-delegations", { fromAccountId: "acc-1", toAccountId: "acc-velox" }, { type: "agent", agentId: "agent-evil" })).rejects.toThrow(/board users/);
    await expect(act("mailbox.copy-delegations", { fromAccountId: "acc-1", toAccountId: "acc-1" })).rejects.toThrow(/two different mailboxes/);
    await expect(act("mailbox.copy-delegations", { fromAccountId: "acc-1", toAccountId: "acc-missing" })).rejects.toThrow(/Mailbox not found/);
    await expect(act("mailbox.copy-delegations", { fromAccountId: "acc-1", toAccountId: "acc-esp" })).rejects.toThrow(/Send-only email provider/);
    expect(executed).toEqual([]);

    const out = await act("mailbox.copy-delegations", { fromAccountId: "acc-1", toAccountId: "acc-velox" });
    expect(out).toEqual({ fromAccountId: "acc-1", toAccountId: "acc-velox", copied: 3 });

    const inserts = executed.filter((e) => e.sql.includes(`INSERT INTO ${NAMESPACE}.delegations AS d`));
    expect(inserts.map((e) => e.params.slice(2))).toEqual([
      ["acc-velox", "agent-ceo", true, true, true, "manual", "user-peet"],
      ["acc-velox", "agent-am", true, true, false, "manual", "user-peet"],
      ["acc-velox", "agent-eng", false, true, false, "manual", "user-peet"],
    ]);
    const removalClears = executed.filter((e) => e.sql.includes(`DELETE FROM ${NAMESPACE}.delegation_removals`));
    expect(removalClears.map((e) => e.params)).toEqual([
      ["acc-velox", "agent-ceo"],
      ["acc-velox", "agent-am"],
      ["acc-velox", "agent-eng"],
    ]);
  });

  it("a non-admin member can manage agent access on their own mailbox (even under linked scope) but not on mailboxes they do not manage", async () => {
    const steanBox = account("acc-stean", "stean@partnersinbiz.online", { owner_user_id: "user-stean", visibility: "private" });
    const sharedBox = account("acc-shared", "hello@partnersinbiz.online", { owner_user_id: "agent:op", visibility: "shared", shared_with_user_ids: [] });
    const peetPrivate = account("acc-peet-priv", "peet@partnersinbiz.online", { owner_user_id: "user-peet", visibility: "private" });
    const sharedDelegations = [
      { id: "d1", account_id: "acc-shared", agent_id: "agent-op", can_read: true, can_draft: true, can_send: false, source: "manual", granted_by: "user-peet" },
    ];
    const { harness, act, executed } = await boot({ accounts: [steanBox, sharedBox, peetPrivate], delegations: sharedDelegations });
    (harness.ctx as unknown as { access: { members: { list: () => Promise<unknown[]> } } }).access = {
      members: {
        list: async () => [
          { principalType: "user", principalId: "user-peet", membershipRole: "owner", status: "active" },
          { principalType: "user", principalId: "user-stean", membershipRole: "operator", status: "active" },
        ],
      },
    };
    const stean = { type: "user" as const, userId: "user-stean" };
    const peet = { type: "user" as const, userId: "user-peet" };

    // Stean can grant, copy onto, and remove agent access on his own private mailbox.
    expect(await act("mailbox.create-delegation", { accountId: "acc-stean", agentId: "agent-sean" }, stean)).toMatchObject({ canRead: true, canDraft: true, canSend: false });
    expect(await act("mailbox.copy-delegations", { fromAccountId: "acc-shared", toAccountId: "acc-stean" }, stean)).toEqual({
      fromAccountId: "acc-shared",
      toAccountId: "acc-stean",
      copied: 1,
    });
    expect(await act("mailbox.remove-delegation", { accountId: "acc-stean", agentId: "agent-sean" }, stean)).toEqual({ removed: true });

    const beforeBlocked = executed.length;
    // Stean cannot manage agent access on a shared company mailbox or another user's private mailbox.
    await expect(act("mailbox.create-delegation", { accountId: "acc-shared", agentId: "agent-sean" }, stean)).rejects.toThrow(/do not have permission to manage/);
    await expect(act("mailbox.remove-delegation", { accountId: "acc-shared", agentId: "agent-op" }, stean)).rejects.toThrow(/do not have permission to manage/);
    await expect(act("mailbox.copy-delegations", { fromAccountId: "acc-stean", toAccountId: "acc-shared" }, stean)).rejects.toThrow(/do not have permission to manage/);
    await expect(act("mailbox.copy-delegations", { fromAccountId: "acc-peet-priv", toAccountId: "acc-stean" }, stean)).rejects.toThrow(/Mailbox not found/);
    // Even an owner cannot change delegations on another person's private mailbox.
    await expect(act("mailbox.create-delegation", { accountId: "acc-stean", agentId: "agent-sean" }, peet)).rejects.toThrow(/do not have permission to manage/);
    expect(executed.length).toBe(beforeBlocked);
  });
});

describe("checking the one-click unsubscribe proxy", () => {
  it("is for a person; with no unsubscribe secret it says what to set first and posts nothing", async () => {
    const { act, harness } = await boot({ accounts: [own] });
    const fetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => "" }));
    (harness.ctx as unknown as { http: unknown }).http = { fetch };
    await expect(act("mailbox.check-unsubscribe-proxy", {}, { type: "agent", agentId: "agent-x" })).rejects.toThrow(/board users/);
    expect(await act("mailbox.check-unsubscribe-proxy", {})).toMatchObject({ configured: false, ok: false, detail: expect.stringMatching(/unsubscribe secret/) });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("a mailbox that belongs to a client", () => {
  const client = account("acc-ahs", "info@ahslaw.co.za", { client_kind: "company", client_ref: "crm-ahs", from_name: "AHS Law" });
  const ahs = { id: "crm-ahs", name: "AHS Law", domain: "ahslaw.co.za" };

  it("a company mailbox is given to a client that exists in the CRM, as the client's own name, and stops being the default", async () => {
    const second = account("acc-2", "info@ahslaw.co.za");
    const { act, executed } = await boot({ accounts: [own, second], crm_companies: [ahs] });
    expect(await act("mailbox.set-account-client", { accountId: "acc-2", clientKind: "company", clientRef: "crm-ahs" })).toEqual({ id: "acc-2", droppedDefaultAccess: 1, client: { kind: "company", ref: "crm-ahs", name: "AHS Law" } });
    const update = executed.find((e) => e.sql.includes(`UPDATE ${NAMESPACE}.accounts SET client_kind`))!;
    expect(update.params).toEqual(["acc-2", CO, "company", "crm-ahs", "AHS Law"]);
    // No agent gets a client's mailbox automatically: the access the defaults gave while it was the company's goes; a person's grant stays.
    const dropped = executed.find((e) => e.sql.includes(`DELETE FROM ${NAMESPACE}.delegations`))!;
    expect(dropped.sql).toContain("source = 'default'");
    expect(dropped.params).toEqual([CO, "acc-2"]);
    expect(executed.some((e) => e.sql.includes("delegation_removals"))).toBe(false);
    expect(update.sql).toContain("is_default = CASE WHEN $4::text IS NULL THEN is_default ELSE false END");
  });

  it("refuses a client the CRM does not know, and giving away the company's only Gmail mailbox", async () => {
    const { act } = await boot({ accounts: [own], crm_companies: [ahs] });
    await expect(act("mailbox.set-account-client", { accountId: "acc-1", clientKind: "company", clientRef: "crm-made-up" })).rejects.toThrow(/The CRM has no company crm-made-up/);
    await expect(act("mailbox.set-account-client", { accountId: "acc-1", clientKind: "company", clientRef: "crm-ahs" })).rejects.toThrow(/only mailbox with Gmail/);
  });

  it("takes a mailbox back for the company, clearing the client", async () => {
    const { act, executed } = await boot({ accounts: [own, client] });
    expect(await act("mailbox.set-account-client", { accountId: "acc-ahs" })).toEqual({ id: "acc-ahs", client: null });
    expect(executed.find((e) => e.sql.includes(`UPDATE ${NAMESPACE}.accounts SET client_kind`))!.params).toEqual(["acc-ahs", CO, null, null, null]);
  });

  it("is never made the default sender", async () => {
    const { act, executed } = await boot({ accounts: [own, client] });
    await expect(act("mailbox.set-default", { accountId: "acc-ahs" })).rejects.toThrow(/belongs to a client is never the default sender/);
    expect(executed.some((e) => e.sql.includes("is_default = (id = $2)"))).toBe(false);
    expect(await act("mailbox.set-default", { accountId: "acc-1" })).toEqual({ id: "acc-1", isDefault: true });
  });

  it("a send-only provider address is never the default mailbox, even a connected company-owned one: the default stays a Gmail account", async () => {
    const sendOnly = account("acc-esp", "hello@mail.partnersinbiz.online", { provider: "resend", token_sealed: null });
    const { act, executed } = await boot({ accounts: [own, sendOnly] });
    await expect(act("mailbox.set-default", { accountId: "acc-esp" })).rejects.toThrow(/send-only provider address is never the default mailbox.*the default is a Gmail account/);
    expect(executed.some((e) => e.sql.includes("is_default = (id = $2)"))).toBe(false);
    // The Gmail account still can.
    expect(await act("mailbox.set-default", { accountId: "acc-1" })).toEqual({ id: "acc-1", isDefault: true });
  });

  it("the page's list of clients for the pickers comes from the CRM copy", async () => {
    const { act } = await boot({ accounts: [own] });
    expect(await act("mailbox.crm-clients", {})).toEqual({ clients: [] });
  });
});

describe("drafting for a client", () => {
  it("a draft saves the Reply-To and the display name it will be sent with, and an unusable Reply-To is refused", async () => {
    const { harness, executed } = await boot({ accounts: [own], delegations: [{ account_id: "acc-1", agent_id: "agent-am", can_read: true, can_draft: true, can_send: false }] });
    const ok = await harness.executeTool<{ data?: { id: string }; error?: string }>("create-draft", { accountId: "acc-1", subject: "Hello", to: ["ann@lead.co.za"], replyTo: "Intake <INTAKE@ahslaw.co.za>", fromName: "AHS\r\nLaw" }, { agentId: "agent-am", companyId: CO });
    expect(ok.error).toBeUndefined();
    const insert = executed.find((e) => e.sql.includes(`INSERT INTO ${NAMESPACE}.messages (id, company_id, account_id, subject, body, direction, status`))!;
    expect(JSON.parse(String(insert.params[8]))).toMatchObject({ replyTo: { email: "intake@ahslaw.co.za", name: "Intake" }, fromName: "AHS Law", by: { kind: "agent", id: "agent-am" } });
    const bad = await harness.executeTool<{ error?: string }>("create-draft", { accountId: "acc-1", subject: "Hello", to: ["ann@lead.co.za"], replyTo: "not an address" }, { agentId: "agent-am", companyId: CO });
    expect(bad.error).toBe("Invalid replyTo address");
  });
});

describe("deleting a mailbox", () => {
  const off = account("acc-off", "wrong@gmail.com", { status: "disconnected", token_sealed: null });

  it("a person deletes a disconnected mailbox: its mail, agent access and thread links go, then the account row last", async () => {
    const { act, executed } = await boot({ accounts: [own, off] });
    expect(await act("mailbox.delete-account", { accountId: "acc-off" })).toMatchObject({ id: "acc-off", deleted: true, address: "wrong@gmail.com" });
    const sqls = executed.map((e) => e.sql);
    const at = (needle: string) => sqls.findIndex((s) => s.includes(needle));
    for (const needle of [
      `DELETE FROM ${NAMESPACE}.decisions`,
      `DELETE FROM ${NAMESPACE}.messages`,
      `DELETE FROM ${NAMESPACE}.delegations`,
      `DELETE FROM ${NAMESPACE}.delegation_removals`,
      `DELETE FROM ${NAMESPACE}.thread_issues`,
      `UPDATE ${NAMESPACE}.send_requests`,
      `UPDATE ${NAMESPACE}.crm_contacts`,
    ]) {
      expect(at(needle), needle).toBeGreaterThanOrEqual(0);
      expect(at(needle), needle).toBeLessThan(at(`DELETE FROM ${NAMESPACE}.accounts`));
    }
    expect(executed.find((e) => e.sql.includes(`DELETE FROM ${NAMESPACE}.accounts`))!.params).toEqual([CO, "acc-off"]);
    expect(executed.find((e) => e.sql.includes(`DELETE FROM ${NAMESPACE}.messages`))!.params).toEqual([CO, "acc-off"]);
  });

  it("a connected mailbox is refused until it is disconnected; agents and other companies' mailboxes are refused", async () => {
    const { act, executed } = await boot({ accounts: [own, off] });
    await expect(act("mailbox.delete-account", { accountId: "acc-1" })).rejects.toThrow(/Disconnect peet@partnersinbiz\.online first/);
    await expect(act("mailbox.delete-account", { accountId: "acc-off" }, { type: "agent", agentId: "agent-op" })).rejects.toThrow(/board users/);
    await expect(act("mailbox.delete-account", { accountId: "acc-other" })).rejects.toThrow(/Mailbox not found/);
    expect(executed.some((e) => e.sql.includes(`DELETE FROM ${NAMESPACE}.accounts`))).toBe(false);
  });
});

describe("the page's account view", () => {
  it("says which mailbox is in the cold lane: the page hides it from compose and Reply by this", async () => {
    const { act } = await boot({ accounts: [own, account("acc-lane", "hello@send.example", { cold_lane: true })] });
    const out = await act("mailbox.load", {});
    expect(out.accounts.map((a: Row) => [a.id, a.cold_lane])).toEqual([["acc-1", false], ["acc-lane", true]]);
  });
});

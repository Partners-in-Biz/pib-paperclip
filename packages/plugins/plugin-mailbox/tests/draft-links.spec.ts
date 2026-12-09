import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { NAMESPACE } from "../src/namespace.js";
import type { MessageRow } from "../src/gmail/types.js";
import { validateParams, validateRuntimeExecute, validateRuntimeQuery } from "./helpers/sql-guard.js";

// Gmail itself is faked: the send path up to and after the provider call is the real one (PAR-17319 review round 2).
const send = vi.hoisted(() => ({ result: { status: "sent", messageId: "gm-77", threadId: "t-9", sentAt: "2026-12-08T09:01:00.000Z" } as Record<string, unknown>, calls: 0 }));
vi.mock("../src/gmail/send.js", async (original) => ({ ...(await original<object>()), performSend: async () => { send.calls += 1; return send.result; } }));

/** Drafts linked to an issue or a support case, through the page action and the agent tool (PAR-17319). */
const CO = "co-1";
const T = Date.parse("2026-12-08T09:00:00.000Z");
const iso = (ms: number) => new Date(T + ms).toISOString();

function msg(id: string, extra: Partial<MessageRow> = {}): MessageRow {
  return {
    id, company_id: CO, account_id: "acc-1", subject: "Re: Our website is down", body: "We are on it.", direction: "outbound", status: "draft", created_at: iso(0), read_at: null,
    gmail_message_id: null, gmail_thread_id: null, rfc_message_id: null, in_reply_to: null, refs: [], from_addr: null,
    to_addrs: [{ email: "ada@acme.co.za" }], cc_addrs: [], bcc_addrs: [], snippet: "", labels: [], attachments: [], bulk: false, received_at: null, triage: null, triaged_at: null,
    category: null, urgency: null, needs_reply: null, phishing: null, client_kind: null, client_ref: null, reply_to: null, sent_context: null, send_key: null,
    draft: { replyToMessageId: "in-1", threadId: "t-9", by: { kind: "agent", id: "am-1" }, sourceIssueId: "task-1", supportCaseId: "case-1" },
    send_error: null, bounce: null, reply_to_addr: null, map_state: null, map_id: null, ...extra,
  } as MessageRow;
}

const comments = (harness: { ctx: { issues: { createComment: unknown } } }, issueId: string) =>
  (harness.ctx.issues.createComment as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((call) => call[0] === issueId).map((call) => String(call[1]));

describe("delete-draft on the page", () => {
  async function boot(row: MessageRow) {
    const harness = createTestHarness({ manifest, config: { publicBaseUrl: "https://paperclip.example.com", encryptionKey: "x".repeat(20) } });
    harness.seed({ issues: [{ id: "task-1", companyId: CO, title: "Answer Acme", status: "todo", createdAt: new Date() } as never] });
    const rows = new Map<string, MessageRow>([[row.id, row]]);
    const db = {
      namespace: NAMESPACE,
      async query(sql: string, params: unknown[] = []) {
        validateRuntimeQuery(sql, NAMESPACE);
        validateParams(sql, params);
        if (sql.includes(`FROM ${NAMESPACE}.messages WHERE company_id = $1 AND id = $2`)) return rows.has(String(params[1])) ? [rows.get(String(params[1]))] : [];
        if (sql.includes(".delegations WHERE account_id")) return [{ can_read: true, can_draft: true, can_send: false }];
        if (sql.includes("draft ->> 'purposeKey'")) return [...rows.values()].filter((r) => r.draft?.purposeKey === params[2] && r.status === "draft").reverse();
        return [];
      },
      async execute(sql: string, params: unknown[] = []) {
        validateRuntimeExecute(sql, NAMESPACE);
        validateParams(sql, params);
        if (sql.startsWith("DELETE FROM") && sql.includes(".messages")) return { rowCount: rows.delete(String(params[1])) ? 1 : 0 };
        if (sql.includes(".messages (id, company_id, account_id, subject, body, direction, status")) {
          rows.set(String(params[0]), { ...msg(String(params[0])), subject: String(params[3]), draft: JSON.parse(String(params[8])) });
        }
        return { rowCount: 1 };
      },
    };
    (harness.ctx as unknown as { db: typeof db }).db = db;
    vi.spyOn(harness.ctx.issues, "createComment");
    const emit = vi.spyOn(harness.ctx.events, "emit");
    await plugin.definition.setup(harness.ctx);
    const act = (params: Record<string, unknown>) => harness.performAction<Record<string, unknown>>("mailbox.delete-draft", params, { companyId: CO, actor: { type: "user", userId: "user-peet" } } as never);
    const outcomes = () => emit.mock.calls.filter((call) => call[0] === "mail.draft.outcome");
    return { harness, rows, act, outcomes };
  }

  it("a person's own draft linked to an issue needs a reason, which goes on that issue", async () => {
    const { harness, rows, act } = await boot(msg("d-1", { draft: { by: { kind: "user", id: "user-peet" }, issueId: "task-1" } }));
    await expect(act({ messageId: "d-1" })).rejects.toThrow(/Say why/);
    expect(rows.has("d-1")).toBe(true);
    await act({ messageId: "d-1", reason: "Answered by phone" });
    expect(rows.has("d-1")).toBe(false);
    expect(comments(harness as never, "task-1")[0]).toContain("**Draft deleted** by a person on the Mailbox page: `Answered by phone`");
  });

  it("create-draft stores the issue and support case it is for, and refuses an issue of another company", async () => {
    const { harness, rows } = await boot(msg("seed"));
    const agent = { agentId: "am-1", companyId: CO };
    const made = await harness.executeTool<{ data?: { id: string }; error?: string }>("create-draft", { accountId: "acc-1", subject: "Re: down", to: "ada@acme.co.za", issueId: "task-1", supportCaseId: "case-1" }, agent);
    expect(rows.get(made.data!.id)!.draft).toMatchObject({ issueId: "task-1", supportCaseId: "case-1" });
    harness.seed({ issues: [{ id: "foreign-1", companyId: "co-2", title: "Not ours", status: "todo", createdAt: new Date() } as never] });
    const refused = await harness.executeTool<{ error?: string }>("create-draft", { accountId: "acc-1", subject: "x", to: "ada@acme.co.za", issueId: "foreign-1" }, agent);
    expect(refused.error).toMatch(/not an issue of this company/);
  });

  it("a linked draft that a person edits, or a newer draft replaces, announces no outcome: it was neither sent nor deleted", async () => {
    const { harness, rows, outcomes } = await boot(msg("d-3", { draft: { by: { kind: "user", id: "user-peet" }, issueId: "task-1" } }));
    await harness.performAction("mailbox.update-draft", { messageId: "d-3", subject: "Re: down (v2)" }, { companyId: CO, actor: { type: "user", userId: "user-peet" } } as never);
    const agent = { agentId: "am-1", companyId: CO };
    const first = await harness.executeTool<{ data?: { id: string } }>("create-draft", { accountId: "acc-1", subject: "Re: down", to: "ada@acme.co.za", issueId: "task-1", purposeKey: "acme:reply" }, agent);
    const second = await harness.executeTool<{ data?: { id: string; replaced?: string[] } }>("create-draft", { accountId: "acc-1", subject: "Re: down", to: "ada@acme.co.za", issueId: "task-1", purposeKey: "acme:reply" }, agent);
    expect(second.data!.replaced).toEqual([first.data!.id]);
    expect(rows.has(first.data!.id)).toBe(false);
    expect(outcomes()).toEqual([]);
    expect(comments(harness as never, "task-1")).toEqual([]);
  });

  it("a person's own draft linked to nothing is deleted without a reason", async () => {
    const { rows, act } = await boot(msg("d-2", { draft: { by: { kind: "user", id: "user-peet" } } }));
    await act({ messageId: "d-2" });
    expect(rows.has("d-2")).toBe(false);
  });
});


describe("sending a linked draft through the real send path (PAR-17319)", () => {
  const ACCOUNT = { id: "acc-1", company_id: CO, provider: "gmail", address: "peet@partnersinbiz.online", status: "connected", token_sealed: "sealed", visibility: "shared", shared_with_user_ids: [], owner_user_id: "user-peet", is_default: true };

  async function boot(row: MessageRow) {
    send.calls = 0;
    send.result = { status: "sent", messageId: "gm-77", threadId: "t-9", sentAt: "2026-12-08T09:01:00.000Z" };
    const harness = createTestHarness({ manifest, config: { publicBaseUrl: "https://paperclip.example.com", encryptionKey: "x".repeat(20) } });
    harness.seed({ issues: [{ id: "task-1", companyId: CO, title: "SLA breached (first response): Acme", status: "in_progress", createdAt: new Date() } as never] });
    const rows = new Map<string, MessageRow>([[row.id, row]]);
    const db = {
      namespace: NAMESPACE,
      async query(sql: string, params: unknown[] = []) {
        validateRuntimeQuery(sql, NAMESPACE);
        validateParams(sql, params);
        if (sql.includes(`FROM ${NAMESPACE}.messages WHERE company_id = $1 AND id = $2`)) return rows.has(String(params[1])) ? [rows.get(String(params[1]))] : [];
        if (sql.includes(`FROM ${NAMESPACE}.accounts WHERE company_id = $1 AND id = $2`)) return [ACCOUNT];
        if (sql.includes(`FROM ${NAMESPACE}.accounts WHERE company_id = $1`)) return [ACCOUNT];
        if (sql.includes(".delegations WHERE account_id")) return [{ can_read: true, can_draft: true, can_send: true }];
        return [];
      },
      async execute(sql: string, params: unknown[] = []) {
        validateRuntimeExecute(sql, NAMESPACE);
        validateParams(sql, params);
        return { rowCount: 1 };
      },
    };
    (harness.ctx as unknown as { db: typeof db }).db = db;
    vi.spyOn(harness.ctx.issues, "createComment");
    const emit = vi.spyOn(harness.ctx.events, "emit");
    await plugin.definition.setup(harness.ctx);
    const outcomes = () => emit.mock.calls.filter((call) => call[0] === "mail.draft.outcome").map((call) => call[2] as Record<string, unknown>);
    return { harness, outcomes };
  }

  const linked = () => msg("d-1", { draft: { by: { kind: "user", id: "user-peet" }, issueId: "task-1", supportCaseId: "case-1" } });

  it("a person's send from the page comments on the linked issue and announces the outcome for the case", async () => {
    const { harness, outcomes } = await boot(linked());
    const out = await harness.performAction<Record<string, unknown>>("mailbox.send-draft", { messageId: "d-1" }, { companyId: CO, actor: { type: "user", userId: "user-peet" } } as never);
    expect(out).toMatchObject({ status: "sent" });
    expect(send.calls).toBe(1);
    const [comment] = comments(harness as never, "task-1");
    expect(comment).toContain("Sent by a person on the Mailbox page at 2026-12-08T09:01:00.000Z, message `gm-77`");
    expect(outcomes()).toEqual([expect.objectContaining({ key: "draft:sent:d-1", status: "sent", supportCaseId: "case-1", messageId: "gm-77", by: { kind: "user", id: "user-peet" }, issueIds: ["task-1"] })]);
  });

  it("an agent's send-draft says the agent sent it", async () => {
    const { harness, outcomes } = await boot(linked());
    const out = await harness.executeTool<{ data?: { status: string }; error?: string }>("send-draft", { messageId: "d-1" }, { agentId: "am-1", companyId: CO });
    expect(out.error).toBeUndefined();
    expect(out.data).toMatchObject({ status: "sent" });
    expect(outcomes()).toEqual([expect.objectContaining({ key: "draft:sent:d-1", status: "sent", supportCaseId: "case-1", by: { kind: "agent", id: "am-1" } })]);
    expect(comments(harness as never, "task-1")).toHaveLength(1);
  });

  it("a send Gmail refuses announces nothing and comments nothing", async () => {
    const { harness, outcomes } = await boot(linked());
    send.result = { status: "failed", error: "Gmail refused the message" };
    await expect(harness.performAction("mailbox.send-draft", { messageId: "d-1" }, { companyId: CO, actor: { type: "user", userId: "user-peet" } } as never)).rejects.toThrow(/Not sent: Gmail refused the message/);
    expect(send.calls).toBe(1);
    expect(outcomes()).toEqual([]);
    expect(comments(harness as never, "task-1")).toEqual([]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { MAIL_EVENTS, pluginEvent, PIB_PLUGINS, type MailSendRequested } from "@partnersinbiz/pib-plugin-kit";
import { ACCESS_TABLE } from "../src/access-table.js";
import { DRY_RUN_OWNER_ONLY, dryRunOutbox, forgetDryRunOutboxes, readDryRun, setDryRun } from "../src/dry-run.js";
import { handleSendRequested, retrySend } from "../src/gmail/send.js";
import manifest from "../src/manifest.js";
import { NAMESPACE } from "../src/namespace.js";
import plugin from "../src/worker.js";
import { CO } from "./helpers/memory.js";
import { sealedTokens, setup } from "./helpers/setup.js";

/** The canary company: dry run on. `CO` is the positive control: dry run off, its normal Gmail path. */
const CANARY = "co-canary";
const EVENT = pluginEvent(PIB_PLUGINS.campaigns, MAIL_EVENTS.sendRequested);

const request = (key: string, overrides: Partial<MailSendRequested> = {}): MailSendRequested => ({
  key,
  to: [{ email: "lead@prospect.co.za", name: "Lee Lead" }],
  subject: "Quick question",
  text: "Hi Lee, a quick question about your outbound.",
  context: { plugin: PIB_PLUGINS.campaigns, kind: "step", id: key },
  marketing: true,
  ...overrides,
});

const event = (companyId: string, payload: unknown): PluginEvent => ({
  eventId: crypto.randomUUID(),
  eventType: EVENT as PluginEvent["eventType"],
  occurredAt: new Date().toISOString(),
  companyId,
  payload,
});

const owner = (companyId: string) => [{ id: `m-${companyId}`, companyId, principalType: "user", principalId: "u-owner", status: "active", membershipRole: "owner", grants: [] }];

/** Switches dry run on for a company the way the owner's action does (the member list says u-owner owns it). */
async function switchOn(ctx: PluginContext, companyId: string) {
  const withAccess = { ...ctx, access: { members: { list: async () => owner(companyId) } } } as unknown as PluginContext;
  await setDryRun(withAccess, { companyId, actor: { type: "user", userId: "u-owner", agentId: null, runId: null, companyId } }, { dryRun: true }, Date.now());
}

beforeEach(() => forgetDryRunOutboxes());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("dry run (S10): a canary company sends nothing, another company takes its normal path", () => {
  it("under VERCEL_ENV=production: company A is recorded by the mock outbox with no network call; company B goes out through Gmail", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    const network = vi.spyOn(globalThis, "fetch");
    const { gmail, env, store, host } = setup();
    // The canary has a connected Gmail account too: dry run must not use it.
    store.addAccount({ id: "acc-canary", company_id: CANARY, address: "sales@canary.co.za", token_sealed: sealedTokens(), is_default: true });
    await switchOn(host.ctx, CANARY);

    const callsBefore = gmail.calls.length;
    const a = await handleSendRequested(env, event(CANARY, request("campaigns:step:a1")));
    expect(gmail.calls.length).toBe(callsBefore);
    expect(gmail.sent).toHaveLength(0);
    expect(network).not.toHaveBeenCalled();
    expect(a).toMatchObject({ key: "campaigns:step:a1", status: "sent", provider: "mock", dryRun: true, permanent: false });
    expect(a!.messageId).toMatch(/^mock:mock-/);
    const recorded = dryRunOutbox(CANARY).sent;
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.email).toMatchObject({ from: "sales@canary.co.za", to: ["lead@prospect.co.za"], subject: "Quick question" });
    expect(store.sends.get("campaigns:step:a1")).toMatchObject({ status: "sent", provider: "mock", company_id: CANARY });
    // The asking plugin hears the same answer, marked as a dry run.
    expect(host.emitted.filter((e) => e.name === MAIL_EVENTS.sendResult && e.companyId === CANARY).map((e) => e.payload)).toEqual([expect.objectContaining({ status: "sent", dryRun: true })]);

    // Positive control: dry run off, the normal path (Gmail) sends it.
    const b = await handleSendRequested(env, event(CO, request("campaigns:step:b1")));
    expect(b).toMatchObject({ status: "sent", messageId: "sent-1" });
    expect(b).not.toHaveProperty("dryRun");
    expect(gmail.sent).toHaveLength(1);
    expect(dryRunOutbox(CO).sent).toHaveLength(0);
  });

  it("a repeat delivery and a manual retry record the message once and answer from the stored row", async () => {
    const { env, host, store } = setup();
    store.addAccount({ id: "acc-canary", company_id: CANARY, address: "sales@canary.co.za", token_sealed: sealedTokens(), is_default: true });
    await switchOn(host.ctx, CANARY);
    await handleSendRequested(env, event(CANARY, request("campaigns:step:a2")));
    await handleSendRequested(env, event(CANARY, request("campaigns:step:a2")));
    expect(await retrySend(env, CANARY, "campaigns:step:a2")).toMatchObject({ status: "sent", dryRun: true, provider: "mock" });
    expect(dryRunOutbox(CANARY).sent).toHaveLength(1);
  });

  it("a canary with no connected mailbox still runs its flow: the mock records it under the named sender", async () => {
    const { env, host } = setup();
    await switchOn(host.ctx, CANARY);
    const named = await handleSendRequested(env, event(CANARY, request("campaigns:step:a3", { from: "nobody@canary.co.za" })));
    expect(named).toMatchObject({ status: "sent", dryRun: true });
    expect(dryRunOutbox(CANARY).sent[0]!.email.from).toBe("nobody@canary.co.za");
  });

  it("fails closed: when the setting cannot be read the send waits for the retry, nothing goes out", async () => {
    const { env, host, gmail, store } = setup();
    const get = host.ctx.state.get.bind(host.ctx.state);
    vi.spyOn(host.ctx.state, "get").mockImplementation(async (key) => {
      if ((key as { namespace?: string }).namespace === "mailbox-dry-run") throw new Error("state down");
      return get(key);
    });
    expect(await handleSendRequested(env, event(CO, request("campaigns:step:b2")))).toBeNull();
    expect(gmail.sent).toHaveLength(0);
    expect(store.sends.get("campaigns:step:b2")?.status).not.toBe("sent");
  });

  it("is off by default and when the stored value is not a dry-run setting", async () => {
    const { host } = setup();
    expect(await readDryRun(host.ctx, CANARY)).toEqual({ dryRun: false, at: null, by: null });
    await host.ctx.state.set({ scopeKind: "company", scopeId: CANARY, namespace: "mailbox-dry-run", stateKey: "setting" }, { dryRun: "yes" });
    expect((await readDryRun(host.ctx, CANARY)).dryRun).toBe(false);
  });
});

describe("dry run switch: owner only, through the real action route", () => {
  async function boot() {
    const harness = createTestHarness({ manifest, config: { publicBaseUrl: "https://paperclip.example.com", encryptionKey: "x".repeat(20) } });
    harness.seed({
      accessMembers: [
        { id: "m-1", companyId: CO, principalType: "user", principalId: "u-owner", status: "active", membershipRole: "owner", grants: [] },
        { id: "m-2", companyId: CO, principalType: "user", principalId: "u-admin", status: "active", membershipRole: "admin", grants: [] },
      ] as never,
    });
    const db = { namespace: NAMESPACE, query: async () => [], execute: async () => ({ rowCount: 1 }) };
    (harness.ctx as unknown as { db: typeof db }).db = db;
    await plugin.definition.setup(harness.ctx);
    const act = (actor: Record<string, unknown>, dryRun: unknown = true) =>
      harness.performAction<Record<string, unknown>>("mailbox.dry-run-save", { dryRun }, { companyId: CO, actor } as never);
    const status = async () => (await harness.executeTool<{ data?: Record<string, unknown> }>("mail-status", {}, { agentId: "agent-1", companyId: CO })).data;
    return { harness, act, status };
  }

  it("refuses an agent key, a run token and a person's session used inside a run; nothing changes", async () => {
    const { act, status } = await boot();
    await expect(act({ type: "agent", agentId: "agent-1" })).rejects.toThrow(DRY_RUN_OWNER_ONLY);
    await expect(act({ type: "agent", agentId: "agent-1", runId: "run-1" })).rejects.toThrow(DRY_RUN_OWNER_ONLY);
    await expect(act({ type: "user", userId: "u-owner", runId: "run-1" })).rejects.toThrow(DRY_RUN_OWNER_ONLY);
    await expect(act({ type: "user" })).rejects.toThrow(DRY_RUN_OWNER_ONLY);
    await expect(act({ type: "system" })).rejects.toThrow(DRY_RUN_OWNER_ONLY);
    // An admin is not the owner.
    await expect(act({ type: "user", userId: "u-admin" })).rejects.toThrow(DRY_RUN_OWNER_ONLY);
    expect(await status()).toEqual({ companyDryRun: false, dryRunSince: null });
  });

  it("the owner switches it on and off; mail-status shows it", async () => {
    const { act, status, harness } = await boot();
    await expect(act({ type: "user", userId: "u-owner" }, "on")).rejects.toThrow(/true or false/);
    expect(await act({ type: "user", userId: "u-owner" })).toMatchObject({ dryRun: true, by: "u-owner" });
    expect(await status()).toMatchObject({ companyDryRun: true });
    const missing = await harness.executeTool<{ data?: Record<string, unknown> }>("mail-status", { key: "nope" }, { agentId: "agent-1", companyId: CO });
    expect(missing.data).toEqual({ key: "nope", status: "unknown", companyDryRun: true });
    expect(await act({ type: "user", userId: "u-owner" }, false)).toMatchObject({ dryRun: false });
    expect(await status()).toMatchObject({ companyDryRun: false });
  });

  it("has access-table rows: the switch is admin-only at the guard, and the owner check is the plugin's", () => {
    expect(ACCESS_TABLE["mailbox.dry-run-save"]).toBe("ADMIN_ONLY");
    expect(ACCESS_TABLE["mailbox.dry-run-load"]).toEqual({ resource: "mailbox.settings", action: "view" });
  });
});

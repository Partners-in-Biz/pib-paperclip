/**
 * W1-25 (PAR-20832, plan PAR-20807 rev 3, 4.3, 7 and 9; proof B1, transport refusal): a cold send never takes the
 * email provider (Resend, Amazon SES) or the default account. With no cold lane in wave 1 every cold send fails for
 * good, unless the company is in dry run (the mock outbox records it). Non-cold picks are unchanged.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { loadMailboxConfig } from "../src/config.js";
import { dryRunOutbox, forgetDryRunOutboxes, setDryRun } from "../src/dry-run.js";
import { handleSendRequested, normaliseRequest, retrySend } from "../src/gmail/send.js";
import { COLD_REFUSED, pickSender } from "../src/pick-sender.js";
import { addEspDomain, espSetup, FROM, invoice, marketing, sendEvent, SES_ON, sesSetup, WEBHOOK_SECRET, API_KEY } from "./helpers/esp.js";
import { CO } from "./helpers/memory.js";

const PREFERS = ["gmail", "transactional", "marketing"] as const;
const OWN_DOMAIN = "mail.pib.test";
const OWN_FROM = `hello@${OWN_DOMAIN}`;

/** Resend switched on with a client account and an own account, both verified: every non-cold path has somewhere to go. */
async function resend(prefer: (typeof PREFERS)[number]) {
  const t = espSetup({ esp: { enabled: true, apiKey: API_KEY, webhookSecret: WEBHOOK_SECRET, ratePerSecond: 10, prefer } });
  await addEspDomain(t);
  await addEspDomain(t, { domain: OWN_DOMAIN, client: null, replyTo: null, id: "esp-own" });
  return t;
}

/** Amazon SES switched on the same way. */
async function ses(prefer: (typeof PREFERS)[number]) {
  const t = sesSetup({ esp: { ...SES_ON.esp, prefer } });
  await addEspDomain(t, { provider: "ses" });
  await addEspDomain(t, { provider: "ses", domain: OWN_DOMAIN, client: null, replyTo: null, id: "esp-own" });
  return t;
}

const cold = (overrides: Parameters<typeof marketing>[0] = {}) => marketing({ cold: true, ...overrides });

async function switchDryRunOn(ctx: PluginContext) {
  const withAccess = { ...ctx, access: { members: { list: async () => [{ id: "m", companyId: CO, principalType: "user", principalId: "u-owner", status: "active", membershipRole: "owner", grants: [] }] } } } as unknown as PluginContext;
  await setDryRun(withAccess, { companyId: CO, actor: { type: "user", userId: "u-owner", agentId: null, runId: null, companyId: CO } }, { dryRun: true }, Date.now());
}

beforeEach(() => forgetDryRunOutboxes());

describe("cold mail never takes Resend, SES or the default account (B1)", () => {
  describe.each([
    ["Resend", resend],
    ["Amazon SES", ses],
  ] as const)("%s", (_name, make) => {
    it.each(PREFERS)("prefer = %s: every cold request (client, own, a named Gmail or provider from, no from) fails for good and never reaches the provider or Gmail", async (prefer) => {
      const t = await make(prefer);
      const network = vi.spyOn(globalThis, "fetch");
      const loaded = await loadMailboxConfig(t.env.ctx, CO);
      const requests = [
        cold(),
        cold({ from: undefined }),
        cold({ from: undefined, context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: "own" } }),
        cold({ from: OWN_FROM, context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: "own" } }),
        cold({ from: t.gmail.email, context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: "own" } }),
      ];
      for (const [i, request] of requests.entries()) {
        expect(await pickSender(t.env, loaded, CO, request, { send: true })).toEqual({ kind: "failed", account: null, domain: null, problem: COLD_REFUSED });
        const result = await handleSendRequested(t.env, sendEvent({ ...request, key: `campaigns:step:cold-${i}:1` }));
        expect(result).toMatchObject({ status: "failed", permanent: true, error: COLD_REFUSED });
      }
      // Nothing went anywhere: no provider message, no Gmail call, no SES call, no mock outbox entry.
      if ("provider" in t) expect(t.provider.sent).toHaveLength(0);
      if ("ses" in t) expect(t.ses.sends).toHaveLength(0);
      expect(t.gmail.sent).toHaveLength(0);
      expect(t.gmail.calls).toHaveLength(0);
      expect(dryRunOutbox(CO).sent).toHaveLength(0);
      expect(network).not.toHaveBeenCalled();
      network.mockRestore();
    });
  });

  it("a draft-style pick (no send) of a cold request is refused too", async () => {
    const t = await resend("gmail");
    expect(await pickSender(t.env, await loadMailboxConfig(t.env.ctx, CO), CO, cold())).toMatchObject({ kind: "failed", problem: COLD_REFUSED });
  });

  it("the flag survives the stored row: a retry by hand is refused the same way and sends nothing", async () => {
    const t = await resend("transactional");
    await handleSendRequested(t.env, sendEvent(cold()));
    const row = t.store.sends.get("campaigns:step:e1:1")!;
    expect(row).toMatchObject({ status: "failed", permanent: true });
    expect(await retrySend(t.env, CO, "campaigns:step:e1:1")).toMatchObject({ status: "failed", permanent: true, error: COLD_REFUSED });
    expect(t.provider.sent).toHaveLength(0);
    expect(t.gmail.sent).toHaveLength(0);
  });

  it("normaliseRequest keeps cold and makes it marketing; anything but true is not cold", () => {
    expect(normaliseRequest({ ...invoice(), cold: true }, "x")!.request).toMatchObject({ cold: true, marketing: true });
    expect(normaliseRequest({ ...marketing(), cold: "true" }, "x")!.request).not.toHaveProperty("cold");
    expect(normaliseRequest(marketing(), "x")!.request).not.toHaveProperty("cold");
  });

  it.each(PREFERS)("dry run, prefer = %s: a cold send goes to the mock outbox and nowhere else", async (prefer) => {
    const t = await resend(prefer);
    await switchDryRunOn(t.host.ctx);
    const network = vi.spyOn(globalThis, "fetch");
    const result = await handleSendRequested(t.env, sendEvent(cold()));
    expect(result).toMatchObject({ status: "sent", provider: "mock", dryRun: true });
    expect(dryRunOutbox(CO).sent).toHaveLength(1);
    expect(dryRunOutbox(CO).sent[0]!.email).toMatchObject({ to: ["ann@x.co"], subject: "Spring offer" });
    expect(t.provider.sent).toHaveLength(0);
    expect(t.gmail.sent).toHaveLength(0);
    expect(t.gmail.calls).toHaveLength(0);
    expect(network).not.toHaveBeenCalled();
    network.mockRestore();
  });

  it("dry run with SES and no usable account: the cold send still goes to the mock outbox (it never needed a live sender)", async () => {
    const t = sesSetup({ esp: { ...SES_ON.esp, prefer: "marketing" } });
    await switchDryRunOn(t.host.ctx);
    const result = await handleSendRequested(t.env, sendEvent(cold({ from: undefined, context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: "own" } })));
    expect(result).toMatchObject({ status: "sent", provider: "mock", dryRun: true });
    expect(t.ses.sends).toHaveLength(0);
    expect(t.gmail.sent).toHaveLength(0);
  });
});

describe("non-cold picks are unchanged (table snapshot)", () => {
  it("every prefer x provider x request kind picks exactly as before W1-25", async () => {
    const table: Record<string, string> = {};
    const requests = {
      "client marketing, no from": marketing({ from: undefined }),
      "client marketing, provider from": marketing(),
      "own marketing, no from": marketing({ from: undefined, context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: "own" } }),
      "own marketing, own provider from": marketing({ from: OWN_FROM, context: { plugin: "partnersinbiz.campaigns", kind: "campaign_step", id: "own" } }),
      "invoice, no from": invoice(),
      "invoice, own provider from": invoice({ from: OWN_FROM }),
      "invoice, cold false": invoice({ cold: false }),
    };
    for (const [providerName, make] of [["resend", resend], ["ses", ses]] as const) {
      for (const prefer of PREFERS) {
        const t = await make(prefer);
        const loaded = await loadMailboxConfig(t.env.ctx, CO);
        for (const [label, request] of Object.entries(requests)) {
          const picked = await pickSender(t.env, loaded, CO, request, { send: true });
          table[`${providerName} ${prefer} | ${label}`] = `${picked.kind} ${picked.account?.address ?? "-"}${picked.fromAddress ? ` as ${picked.fromAddress}` : ""}`;
        }
      }
    }
    expect(FROM).toBe("hello@updates.client.co.za");
    expect(table).toMatchInlineSnapshot(`
      {
        "resend gmail | client marketing, no from": "esp hello@updates.client.co.za",
        "resend gmail | client marketing, provider from": "esp hello@updates.client.co.za",
        "resend gmail | invoice, cold false": "gmail peet@partnersinbiz.online",
        "resend gmail | invoice, no from": "gmail peet@partnersinbiz.online",
        "resend gmail | invoice, own provider from": "esp hello@mail.pib.test",
        "resend gmail | own marketing, no from": "gmail peet@partnersinbiz.online",
        "resend gmail | own marketing, own provider from": "esp hello@mail.pib.test",
        "resend marketing | client marketing, no from": "esp hello@updates.client.co.za",
        "resend marketing | client marketing, provider from": "esp hello@updates.client.co.za",
        "resend marketing | invoice, cold false": "gmail peet@partnersinbiz.online",
        "resend marketing | invoice, no from": "gmail peet@partnersinbiz.online",
        "resend marketing | invoice, own provider from": "esp hello@mail.pib.test",
        "resend marketing | own marketing, no from": "esp hello@mail.pib.test",
        "resend marketing | own marketing, own provider from": "esp hello@mail.pib.test",
        "resend transactional | client marketing, no from": "esp hello@updates.client.co.za",
        "resend transactional | client marketing, provider from": "esp hello@updates.client.co.za",
        "resend transactional | invoice, cold false": "esp hello@mail.pib.test",
        "resend transactional | invoice, no from": "esp hello@mail.pib.test",
        "resend transactional | invoice, own provider from": "esp hello@mail.pib.test",
        "resend transactional | own marketing, no from": "gmail peet@partnersinbiz.online",
        "resend transactional | own marketing, own provider from": "esp hello@mail.pib.test",
        "ses gmail | client marketing, no from": "esp hello@updates.client.co.za",
        "ses gmail | client marketing, provider from": "esp hello@updates.client.co.za",
        "ses gmail | invoice, cold false": "gmail peet@partnersinbiz.online",
        "ses gmail | invoice, no from": "gmail peet@partnersinbiz.online",
        "ses gmail | invoice, own provider from": "esp hello@mail.pib.test",
        "ses gmail | own marketing, no from": "gmail peet@partnersinbiz.online",
        "ses gmail | own marketing, own provider from": "esp hello@mail.pib.test",
        "ses marketing | client marketing, no from": "esp hello@updates.client.co.za",
        "ses marketing | client marketing, provider from": "esp hello@updates.client.co.za",
        "ses marketing | invoice, cold false": "gmail peet@partnersinbiz.online",
        "ses marketing | invoice, no from": "gmail peet@partnersinbiz.online",
        "ses marketing | invoice, own provider from": "failed -",
        "ses marketing | own marketing, no from": "esp hello@mail.pib.test",
        "ses marketing | own marketing, own provider from": "esp hello@mail.pib.test",
        "ses transactional | client marketing, no from": "esp hello@updates.client.co.za",
        "ses transactional | client marketing, provider from": "esp hello@updates.client.co.za",
        "ses transactional | invoice, cold false": "esp hello@mail.pib.test",
        "ses transactional | invoice, no from": "esp hello@mail.pib.test",
        "ses transactional | invoice, own provider from": "esp hello@mail.pib.test",
        "ses transactional | own marketing, no from": "gmail peet@partnersinbiz.online",
        "ses transactional | own marketing, own provider from": "esp hello@mail.pib.test",
      }
    `);
  });
});

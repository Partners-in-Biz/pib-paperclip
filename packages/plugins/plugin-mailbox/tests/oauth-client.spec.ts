/**
 * Per-account Google OAuth client (PAR-20329 T1): routing by domain, fail-closed internal domains, the callback's domain
 * check and the refresh on the row's own client.
 */
import { describe, expect, it } from "vitest";
import type { PluginApiRequestInput } from "@paperclipai/plugin-sdk";
import { classifyAddress, readInternalDomains, validateMailboxConfig } from "../src/config.js";
import { MailboxError } from "../src/domain.js";
import { idTokenEmail } from "../src/gmail/api.js";
import { connectStart, oauthComplete } from "../src/gmail/oauth.js";
import { accessToken } from "../src/gmail/tokens.js";
import { CO } from "./helpers/memory.js";
import { sealedTokens, setup } from "./helpers/setup.js";

const LEGACY = { clientId: "client-id", clientSecret: "client-secret" };
const INTERNAL = { clientId: "internal-id", clientSecret: "internal-secret" };
const AGENT = { clientId: "agent-id", clientSecret: "agent-secret" };

function routed(google: Record<string, unknown> = {}) {
  return { google: { ...LEGACY, internal: INTERNAL, agent: AGENT, internalDomains: ["partnersinbiz.online", "veloxmath.com"], ...google } };
}

function idToken(email: string, verified = true): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256" })}.${part({ email, email_verified: verified, sub: "1" })}.sig`;
}

function grant(email: string) {
  return () =>
    new Response(
      JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3599, scope: "openid email https://www.googleapis.com/auth/gmail.modify", id_token: idToken(email) }),
      { status: 200 },
    );
}

function completeInput(state: string): PluginApiRequestInput {
  return {
    routeKey: "oauth-complete",
    method: "POST",
    path: "/oauth/complete",
    params: {},
    query: {},
    body: { companyId: CO, state, params: { code: "auth-code", state } },
    actor: { actorType: "user", actorId: "user-7", userId: "user-7" },
    companyId: CO,
    headers: {},
  };
}

const tokenCalls = (gmail: { calls: Array<{ url: URL; body?: string | null }> }) =>
  gmail.calls.filter((c) => c.url.host === "oauth2.googleapis.com").map((c) => new URLSearchParams(c.body ?? ""));

describe("internal domains fail closed", () => {
  it("reads a list or a comma list, lower-cased and de-duplicated", () => {
    expect(readInternalDomains({ google: { internalDomains: ["PartnersInBiz.online", "@veloxmath.com", "partnersinbiz.online"] } })).toEqual(["partnersinbiz.online", "veloxmath.com"]);
    expect(readInternalDomains({ google: { internalDomains: "a.co, b.co" } })).toEqual(["a.co", "b.co"]);
    expect(classifyAddress(routed(), "Peet@PartnersInBiz.online")).toBe("internal");
    expect(classifyAddress(routed(), "someone@gmail.com")).toBe("agent");
  });

  it("an empty, missing, malformed or throwing internal domains setting throws instead of classing the address", () => {
    const throwing = { google: { get internalDomains(): unknown { throw new Error("config read failed"); } } };
    for (const raw of [{}, { google: {} }, { google: { internalDomains: [] } }, { google: { internalDomains: ["", "  "] } }, { google: { internalDomains: [42] } }, { google: { internalDomains: ["not a domain"] } }, throwing]) {
      expect(() => readInternalDomains(raw as Record<string, unknown>)).toThrow(/no Gmail can connect/);
      expect(() => classifyAddress(raw as Record<string, unknown>, "someone@gmail.com")).toThrow(/no Gmail can connect/);
    }
  });

  it("saving routing without internal domains is a config error", () => {
    expect(validateMailboxConfig(routed({ internalDomains: [] })).errors.join(" ")).toMatch(/internal domains are empty/);
    expect(validateMailboxConfig({ google: LEGACY }).errors).toEqual([]);
  });
});

describe("connect picks the client by the address's domain", () => {
  it("routing off (no new client saved): connects on the legacy client as before, no address needed", async () => {
    const { env, store } = setup();
    const start = await connectStart(env, CO, "user-7", {});
    expect(new URL(start.authorizeUrl).searchParams.get("client_id")).toBe("client-id");
    expect((await store.getOAuthSession(start.state))?.oauthClient).toBeNull();
  });

  it("an internal domain goes to the internal client, any other address to the agent client", async () => {
    const { env, store } = setup(routed());
    const internal = await connectStart(env, CO, "user-7", { address: "peet@partnersinbiz.online" });
    const url = new URL(internal.authorizeUrl);
    expect(url.searchParams.get("client_id")).toBe("internal-id");
    expect(url.searchParams.get("login_hint")).toBe("peet@partnersinbiz.online");
    expect((await store.getOAuthSession(internal.state))?.oauthClient).toBe("internal");
    const external = await connectStart(env, CO, "user-7", { loginHint: "demo@gmail.com" });
    expect(new URL(external.authorizeUrl).searchParams.get("client_id")).toBe("agent-id");
    expect((await store.getOAuthSession(external.state))?.oauthClient).toBe("agent");
  });

  it("routing on: connect without an address is refused", async () => {
    const { env } = setup(routed());
    await expect(connectStart(env, CO, "user-7", {})).rejects.toThrow(/Type the Gmail address/);
  });

  for (const [name, google] of [
    ["empty", { internalDomains: [] }],
    ["missing", { internalDomains: undefined }],
  ] as const) {
    it(`internal domains ${name}: connect is refused on both clients and never falls back to the agent client`, async () => {
      const { env, store } = setup(routed(google));
      for (const address of ["demo@gmail.com", "peet@partnersinbiz.online"]) {
        const refused = connectStart(env, CO, "user-7", { address });
        await expect(refused).rejects.toBeInstanceOf(MailboxError);
        await expect(connectStart(env, CO, "user-7", { address })).rejects.toThrow(/no Gmail can connect/);
      }
      expect(store.sessions.size).toBe(0);
    });
  }

  it("internal domains throwing on read: connect is refused and no session (agent or other) is started", async () => {
    const { env, store, host } = setup(routed());
    const google = (host.config as Record<string, unknown>).google as Record<string, unknown>;
    Object.defineProperty(google, "internalDomains", { get() { throw new Error("config read failed"); } });
    await expect(connectStart(env, CO, "user-7", { address: "demo@gmail.com" })).rejects.toThrow(/cannot be read/);
    expect(store.sessions.size).toBe(0);
  });

  it("a class whose own client is not saved yet keeps the legacy client (the internal client can go live first)", async () => {
    const { env, store } = setup(routed({ agent: undefined }));
    const external = await connectStart(env, CO, "user-7", { address: "demo@gmail.com" });
    expect(new URL(external.authorizeUrl).searchParams.get("client_id")).toBe("client-id");
    expect((await store.getOAuthSession(external.state))?.oauthClient).toBeNull();
    const internal = await connectStart(env, CO, "user-7", { address: "peet@partnersinbiz.online" });
    expect(new URL(internal.authorizeUrl).searchParams.get("client_id")).toBe("internal-id");
  });
});

describe("the callback checks the signed-in email against the chosen client", () => {
  it("an internal address on the internal client connects and the row records the client", async () => {
    const { env, store, gmail } = setup(routed());
    store.accounts.clear();
    gmail.tokenResponse = grant(gmail.email);
    const start = await connectStart(env, CO, "user-7", { address: gmail.email });
    const res = await oauthComplete(env, completeInput(start.state));
    expect(res.status).toBe(200);
    const exchange = tokenCalls(gmail)[0]!;
    expect(exchange.get("client_id")).toBe("internal-id");
    expect(exchange.get("client_secret")).toBe("internal-secret");
    expect([...store.accounts.values()][0]).toMatchObject({ address: gmail.email, oauth_client: "internal", status: "connected" });
  });

  it("an external (gmail.com) email signed in on the internal client is refused and nothing is stored", async () => {
    const { env, store, gmail } = setup(routed());
    store.accounts.clear();
    gmail.email = "someone@gmail.com";
    gmail.tokenResponse = grant("someone@gmail.com");
    // Started as an internal address, then a personal Google account was picked on the consent screen.
    const start = await connectStart(env, CO, "user-7", { address: "peet@partnersinbiz.online" });
    const res = await oauthComplete(env, completeInput(start.state));
    expect(res).toMatchObject({ status: 400, body: { error: expect.stringMatching(/not on one of the company's own domains/) } });
    expect(store.accounts.size).toBe(0);
  });

  it("an internal email on the agent client is refused too", async () => {
    const { env, store, gmail } = setup(routed());
    store.accounts.clear();
    gmail.tokenResponse = grant(gmail.email);
    const start = await connectStart(env, CO, "user-7", { address: "demo@gmail.com" });
    expect(await oauthComplete(env, completeInput(start.state))).toMatchObject({ status: 400, body: { error: expect.stringMatching(/must use the internal Google sign-in/) } });
    expect(store.accounts.size).toBe(0);
  });

  it("no verified email claim, or a claim that differs from the Gmail profile, is refused on a new client", async () => {
    const { env, store, gmail } = setup(routed());
    store.accounts.clear();
    gmail.tokenResponse = () => new Response(JSON.stringify({ access_token: "a", refresh_token: "r", expires_in: 3599, scope: "https://www.googleapis.com/auth/gmail.modify" }), { status: 200 });
    let start = await connectStart(env, CO, "user-7", { address: gmail.email });
    expect(await oauthComplete(env, completeInput(start.state))).toMatchObject({ status: 400, body: { error: expect.stringMatching(/did not return the signed-in email/) } });
    gmail.tokenResponse = grant("other@partnersinbiz.online");
    start = await connectStart(env, CO, "user-7", { address: gmail.email });
    expect(await oauthComplete(env, completeInput(start.state))).toMatchObject({ status: 400, body: { error: expect.stringMatching(/different addresses/) } });
    expect(store.accounts.size).toBe(0);
    expect(idTokenEmail(idToken("x@y.co", false))).toBeNull();
  });

  it("internal domains emptied between start and callback: the callback is refused", async () => {
    const { env, store, gmail, host } = setup(routed());
    store.accounts.clear();
    gmail.tokenResponse = grant(gmail.email);
    const start = await connectStart(env, CO, "user-7", { address: gmail.email });
    ((host.config as Record<string, unknown>).google as Record<string, unknown>).internalDomains = [];
    expect(await oauthComplete(env, completeInput(start.state))).toMatchObject({ status: 400, body: { error: expect.stringMatching(/no Gmail can connect/) } });
    expect(store.accounts.size).toBe(0);
  });

  it("reconnecting a legacy mailbox on the internal client moves the row to that client", async () => {
    const { env, store, gmail } = setup(routed());
    expect(store.accounts.get("acc-1")!.oauth_client).toBeNull();
    gmail.tokenResponse = grant(gmail.email);
    const start = await connectStart(env, CO, "user-7", { loginHint: gmail.email });
    expect((await oauthComplete(env, completeInput(start.state))).status).toBe(200);
    expect(store.accounts.get("acc-1")).toMatchObject({ oauth_client: "internal", status: "connected" });
  });
});

describe("token refresh uses the row's own client", () => {
  for (const [kind, expected] of [
    [null, LEGACY],
    ["internal", INTERNAL],
    ["agent", AGENT],
  ] as const) {
    it(`oauth_client ${kind ?? "NULL"} refreshes with ${expected.clientId}`, async () => {
      const { env, store, account, gmail, loaded } = setup(routed());
      account.oauth_client = kind;
      account.token_sealed = sealedTokens({ expiresAt: Date.now() - 1000 });
      store.accounts.get("acc-1")!.token_sealed = account.token_sealed;
      expect(await accessToken(env, await loaded(), account)).toBe("fresh-token");
      const refresh = tokenCalls(gmail)[0]!;
      expect(refresh.get("grant_type")).toBe("refresh_token");
      expect(refresh.get("client_id")).toBe(expected.clientId);
      expect(refresh.get("client_secret")).toBe(expected.clientSecret);
    });
  }

  it("a legacy row keeps the default legacy client id when none is saved", async () => {
    const { env, store, account, gmail, loaded } = setup({ google: { clientSecret: "client-secret" } });
    account.token_sealed = sealedTokens({ expiresAt: Date.now() - 1000 });
    store.accounts.get("acc-1")!.token_sealed = account.token_sealed;
    await accessToken(env, await loaded(), account);
    expect(tokenCalls(gmail)[0]!.get("client_id")).toMatch(/^430887310034-6hc/);
  });

  it("a row on a client whose secret was removed fails with a config error instead of trying another client", async () => {
    const { env, store, account, gmail, loaded } = setup(routed({ agent: { clientId: "agent-id" } }));
    account.oauth_client = "agent";
    account.token_sealed = sealedTokens({ expiresAt: Date.now() - 1000 });
    store.accounts.get("acc-1")!.token_sealed = account.token_sealed;
    await expect(accessToken(env, await loaded(), account)).rejects.toThrow(/agent client secret is not set/);
    expect(tokenCalls(gmail)).toHaveLength(0);
  });
});

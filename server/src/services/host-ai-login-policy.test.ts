import { describe, expect, it } from "vitest";
import {
  createCompanySchema,
  HOST_AI_LOGIN_NOT_ALLOWED_CODE,
  HOST_AI_LOGIN_POLICY_UNAVAILABLE_CODE,
  HOST_COMMANDS_NOT_ALLOWED_CODE,
  updateCompanySchema,
} from "@paperclipai/shared";
import {
  agentInheritedEnv,
  buildAgentChildEnv,
} from "@paperclipai/adapter-utils/server-utils";
import {
  assertAgentConfigAllowedForCompany,
  assertCompanyAllowsHostCommands,
  buildHostProviderEnvBlanks,
  companyMayUseHostAiLogin,
  HostAiLoginPolicyUnavailableError,
  isLoopbackLiteralHost,
  isSshEnvironmentRemoteAndKeyed,
  usesHostAiLogin,
} from "./host-ai-login-policy.js";

function fakeDbForFlag(result: { hostAiLoginAllowed: boolean } | null | Error) {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          then: (resolve: (rows: Array<{ hostAiLoginAllowed: boolean }>) => unknown) => {
            if (result instanceof Error) return Promise.reject(result);
            return Promise.resolve(resolve(result ? [result] : []));
          },
        }),
      }),
    }),
  } as unknown as Parameters<typeof companyMayUseHostAiLogin>[0];
}

describe("host-ai-login-policy", () => {
  describe("usesHostAiLogin classifier", () => {
    const apiKeyBinding = {
      provider: "anthropic" as const,
      method: "api_key" as const,
      mode: "responsible_user" as const,
    };

    it("permits managed local adapters when a managed AI binding is resolved", () => {
      for (const adapterType of [
        "claude_local",
        "codex_local",
        "cursor",
        "gemini_local",
        "grok_local",
        "kimi_local",
        "opencode_local",
        "pi_local",
        "paperclip_runner",
        "antigravity_runtime",
      ]) {
        expect(
          usesHostAiLogin({
            adapterType,
            aiBinding: apiKeyBinding,
            homeMode: "isolated",
            environment: { driver: "local" },
          }),
          `expected ${adapterType} with managed binding to be allowed`,
        ).toBe(false);
      }
    });

    it("refuses local adapters without a managed AI binding", () => {
      expect(
        usesHostAiLogin({
          adapterType: "claude_local",
          aiBinding: null,
          environment: { driver: "local" },
        }),
      ).toBe(true);
      expect(
        usesHostAiLogin({
          adapterType: "codex_local",
          aiBinding: undefined,
          environment: null,
        }),
      ).toBe(true);
    });

    it("refuses paperclip_runner with homeMode=preconfigured even with a binding", () => {
      expect(
        usesHostAiLogin({
          adapterType: "paperclip_runner",
          aiBinding: apiKeyBinding,
          homeMode: "preconfigured",
          environment: { driver: "local" },
        }),
      ).toBe(true);
    });

    it("refuses hermes_local, process, gateway adapters, cursor_cloud, and unknown adapters", () => {
      for (const adapterType of [
        "hermes_local",
        "process",
        "hermes_gateway",
        "openclaw_gateway",
        "cursor_cloud",
        "custom_plugin_adapter",
        "",
      ]) {
        expect(
          usesHostAiLogin({
            adapterType,
            aiBinding: apiKeyBinding,
            environment: { driver: "local" },
          }),
          `expected ${adapterType} to be refused`,
        ).toBe(true);
      }
    });

    it("permits http adapter for public origins and refuses private-allowlisted or invalid URLs", () => {
      expect(
        usesHostAiLogin({
          adapterType: "http",
          adapterConfig: { url: "https://example.com/webhook" },
          privateEndpointAllowlist: new Set(),
        }),
      ).toBe(false);

      expect(
        usesHostAiLogin({
          adapterType: "http",
          adapterConfig: { url: "http://internal.local:8080/hook" },
          privateEndpointAllowlist: new Set(["http://internal.local:8080"]),
        }),
      ).toBe(true);

      expect(
        usesHostAiLogin({
          adapterType: "http",
          adapterConfig: {},
        }),
      ).toBe(true);

      expect(
        usesHostAiLogin({
          adapterType: "http",
          adapterConfig: { url: "file:///etc/passwd" },
        }),
      ).toBe(true);
    });

    it("permits remote sandbox and plugin environments", () => {
      expect(
        usesHostAiLogin({
          adapterType: "hermes_local",
          aiBinding: null,
          environment: { driver: "sandbox" },
        }),
      ).toBe(false);
      expect(
        usesHostAiLogin({
          adapterType: "claude_local",
          aiBinding: null,
          environment: { driver: "plugin" },
        }),
      ).toBe(false);
    });

    it("permits ssh only with its own private key and a non-loopback literal host", () => {
      expect(
        usesHostAiLogin({
          adapterType: "claude_local",
          aiBinding: null,
          environment: {
            driver: "ssh",
            config: { host: "203.0.113.10", privateKeySecretRef: "sec-123" },
          },
        }),
      ).toBe(false);

      // Missing private key -> refused (would use host ~paperclip/.ssh/config)
      expect(
        usesHostAiLogin({
          adapterType: "claude_local",
          aiBinding: null,
          environment: {
            driver: "ssh",
            config: { host: "203.0.113.10", privateKey: null },
          },
        }),
      ).toBe(true);

      // Loopback literal hosts -> refused even with own key
      for (const host of [
        "127.0.0.1",
        "127.0.1.1",
        "localhost",
        "localhost.",
        "sub.localhost",
        "::1",
        "[::1]:22",
        "::ffff:127.0.0.1",
        "0.0.0.0",
        "paperclip@127.0.0.1",
      ]) {
        expect(isLoopbackLiteralHost(host), `expected ${host} to be loopback`).toBe(true);
        expect(
          isSshEnvironmentRemoteAndKeyed({ host, privateKey: "-----BEGIN KEY-----" }),
          `expected ssh to ${host} to be refused`,
        ).toBe(false);
        expect(
          usesHostAiLogin({
            adapterType: "claude_local",
            aiBinding: null,
            environment: { driver: "ssh", config: { host, privateKey: "key" } },
          }),
        ).toBe(true);
      }
    });
  });

  describe("fail-closed DB policy reads", () => {
    it("returns stored boolean when row exists", async () => {
      await expect(companyMayUseHostAiLogin(fakeDbForFlag({ hostAiLoginAllowed: true }), "co-1")).resolves.toBe(true);
      await expect(companyMayUseHostAiLogin(fakeDbForFlag({ hostAiLoginAllowed: false }), "co-1")).resolves.toBe(false);
    });

    it("throws 503 host_ai_login_policy_unavailable when company row is missing or DB throws", async () => {
      await expect(companyMayUseHostAiLogin(fakeDbForFlag(null), "co-missing")).rejects.toMatchObject({
        status: 503,
        details: { code: HOST_AI_LOGIN_POLICY_UNAVAILABLE_CODE },
      });
      await expect(
        companyMayUseHostAiLogin(fakeDbForFlag(new Error("connection lost")), "co-err"),
      ).rejects.toBeInstanceOf(HostAiLoginPolicyUnavailableError);
    });

    it("refuses host commands with 403 host_commands_not_allowed when disallowed", async () => {
      await expect(
        assertCompanyAllowsHostCommands(fakeDbForFlag({ hostAiLoginAllowed: true }), "co-1"),
      ).resolves.toBeUndefined();
      await expect(
        assertCompanyAllowsHostCommands(fakeDbForFlag({ hostAiLoginAllowed: false }), "co-2"),
      ).rejects.toMatchObject({
        status: 403,
        details: { code: HOST_COMMANDS_NOT_ALLOWED_CODE },
      });
    });

    it("refuses disallowed agent config with 403 host_ai_login_not_allowed", async () => {
      await expect(
        assertAgentConfigAllowedForCompany(fakeDbForFlag({ hostAiLoginAllowed: false }), "co-2", {
          adapterType: "claude_local",
          aiBinding: null,
          environment: { driver: "local" },
        }),
      ).rejects.toMatchObject({
        status: 403,
        details: { code: HOST_AI_LOGIN_NOT_ALLOWED_CODE },
      });
      await expect(
        assertAgentConfigAllowedForCompany(fakeDbForFlag({ hostAiLoginAllowed: false }), "co-2", {
          adapterType: "claude_local",
          aiBinding: { provider: "anthropic", method: "api_key", mode: "responsible_user" },
          environment: { driver: "local" },
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe("environment allowlist isolation", () => {
    it("excludes all host provider variables and SSH_AUTH_SOCK when excludeProviderEnv is true", () => {
      const serverEnv: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        HOME: "/home/paperclip",
        TZ: "UTC",
        ANTHROPIC_CUSTOM_HEADERS: "secret-header",
        CLAUDE_CODE_OAUTH_TOKEN: "secret-token",
        CURSOR_API_KEY: "cursor-secret",
        GEMINI_FOO: "gemini-secret",
        GOOGLE_APPLICATION_CREDENTIALS: "/etc/gcp.json",
        GH_TOKEN: "ghp_secret",
        SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
        OPENROUTER_API_KEY: "or-secret",
      };

      const restrictedInherited = agentInheritedEnv(serverEnv, { excludeProviderEnv: true });
      expect(restrictedInherited.PATH).toBe("/usr/bin");
      expect(restrictedInherited.TZ).toBe("UTC");
      expect(restrictedInherited.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
      expect(restrictedInherited.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(restrictedInherited.CURSOR_API_KEY).toBeUndefined();
      expect(restrictedInherited.GEMINI_FOO).toBeUndefined();
      expect(restrictedInherited.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
      expect(restrictedInherited.GH_TOKEN).toBeUndefined();
      expect(restrictedInherited.SSH_AUTH_SOCK).toBeUndefined();
      expect(restrictedInherited.OPENROUTER_API_KEY).toBeUndefined();

      const child = buildAgentChildEnv({
        inherited: serverEnv,
        configEnv: { HOME: "/tmp/managed-home", ANTHROPIC_API_KEY: "member-key" },
        excludeProviderEnv: true,
      });
      expect(child.HOME).toBe("/tmp/managed-home");
      expect(child.ANTHROPIC_API_KEY).toBe("member-key");
      expect(child.CURSOR_API_KEY).toBeUndefined();
      expect(child.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();

      const blanks = buildHostProviderEnvBlanks(serverEnv);
      expect(blanks.ANTHROPIC_CUSTOM_HEADERS).toBe("");
      expect(blanks.CURSOR_API_KEY).toBe("");
      expect(blanks.GEMINI_FOO).toBe("");
      expect(blanks.GOOGLE_APPLICATION_CREDENTIALS).toBe("");
      expect(blanks.GH_TOKEN).toBe("");
      expect(blanks.SSH_AUTH_SOCK).toBe("");
    });
  });

  describe("company validators strip hostAiLoginAllowed", () => {
    it("cannot mass-assign hostAiLoginAllowed via createCompanySchema or updateCompanySchema", () => {
      const created = createCompanySchema.parse({
        name: "Member Org",
        hostAiLoginAllowed: true,
        host_ai_login_allowed: true,
      }) as Record<string, unknown>;
      expect(created.hostAiLoginAllowed).toBeUndefined();
      expect(created.host_ai_login_allowed).toBeUndefined();

      const updated = updateCompanySchema.parse({
        name: "Renamed Org",
        hostAiLoginAllowed: true,
        host_ai_login_allowed: true,
      }) as Record<string, unknown>;
      expect(updated.hostAiLoginAllowed).toBeUndefined();
      expect(updated.host_ai_login_allowed).toBeUndefined();
    });
  });
});

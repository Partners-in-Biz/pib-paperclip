import { describe, expect, it } from "vitest";
import { AGENT_ADAPTER_TYPES } from "@paperclipai/shared";
import { LOCAL_MANAGED_AI_ADAPTER_TYPES, usesHostAiLogin, type HostAiLoginClassifierInput } from "./host-ai-login-policy.js";

/**
 * PAR-16389 (plan PAR-16383 rev 2, 5.2 and section 7 S1): one row per adapter
 * type and one row per condition. `true` means the run would use the host and
 * is refused in a not-allowed organization.
 */
const binding = { provider: "anthropic", method: "api_key", mode: "delegated" };
const local = { driver: "local", config: {} };
const sandbox = { driver: "sandbox", config: { provider: "fixture" } };
const publicUrl = { url: "https://agent.example.com/run" };
const noAllowlist = new Set<string>();

const adapterTypes = [...AGENT_ADAPTER_TYPES, "antigravity_runtime", "copilot_runtime", "plugin_adapter_fixture"];

describe("usesHostAiLogin: one row per adapter type", () => {
  it.each(adapterTypes)("%s", (adapterType) => {
    const run = (extra: Partial<HostAiLoginClassifierInput>) =>
      usesHostAiLogin({ adapterType, environment: local, adapterConfig: {}, privateEndpointAllowlist: noAllowlist, ...extra });
    const managedCapable = LOCAL_MANAGED_AI_ADAPTER_TYPES.has(adapterType);
    // Local environment, no managed connection: host for every adapter.
    expect(run({}), "no binding").toBe(true);
    // A managed connection makes a local run safe only for a managed-capable adapter.
    expect(run({ aiBinding: binding }), "with binding").toBe(!managedCapable);
    // A public URL makes only the http adapter safe (it connects through guardedRemoteHttpFetch).
    expect(run({ adapterConfig: publicUrl }), "public URL").toBe(adapterType !== "http");
    // An environment that is not on the server is safe for every adapter.
    expect(run({ environment: sandbox }), "sandbox environment").toBe(false);
  });
});

describe("usesHostAiLogin: one row per condition", () => {
  const sshKeyed = (host: string) => ({ driver: "ssh", config: { host, username: "runner", privateKey: "-----BEGIN KEY-----" } });
  it.each<[string, HostAiLoginClassifierInput, boolean]>([
    ["managed claude_local, local environment", { adapterType: "claude_local", aiBinding: binding, environment: local }, false],
    ["managed claude_local, no environment row", { adapterType: "claude_local", aiBinding: binding, environment: null }, false],
    ["claude_local without binding, no environment row", { adapterType: "claude_local", environment: null }, true],
    ["router pool binding", { adapterType: "codex_local", aiBinding: { mode: "router", connectionId: "pool-1" }, environment: local }, false],
    ["router binding without a pool id", { adapterType: "codex_local", aiBinding: { mode: "router" }, environment: local }, true],
    ["binding without provider and method", { adapterType: "codex_local", aiBinding: { mode: "delegated" }, environment: local }, true],
    ["paperclip_runner, isolated home, binding", { adapterType: "paperclip_runner", aiBinding: binding, homeMode: "isolated", environment: local }, false],
    ["paperclip_runner, preconfigured home, binding", { adapterType: "paperclip_runner", aiBinding: binding, homeMode: "preconfigured", environment: local }, true],
    ["hermes_local with a binding-shaped object", { adapterType: "hermes_local", aiBinding: binding, environment: local }, true],
    ["process", { adapterType: "process", environment: local }, true],
    ["http, public origin", { adapterType: "http", adapterConfig: publicUrl, environment: local, privateEndpointAllowlist: noAllowlist }, false],
    ["http, origin on the private-endpoint allowlist", { adapterType: "http", adapterConfig: { url: "http://10.0.0.5:8080/run" }, environment: local,
      privateEndpointAllowlist: new Set(["http://10.0.0.5:8080"]) }, true],
    ["http, no URL", { adapterType: "http", adapterConfig: {}, environment: local }, true],
    ["http, not an http(s) URL", { adapterType: "http", adapterConfig: { url: "file:///etc/passwd" }, environment: local }, true],
    ["hermes_gateway, public URL", { adapterType: "hermes_gateway", adapterConfig: publicUrl, environment: local }, true],
    ["hermes_gateway, loopback URL", { adapterType: "hermes_gateway", adapterConfig: { url: "http://127.0.0.1:8655" }, environment: local }, true],
    ["openclaw_gateway, public URL", { adapterType: "openclaw_gateway", adapterConfig: publicUrl, environment: local }, true],
    ["cursor_cloud (N10, fail closed)", { adapterType: "cursor_cloud", environment: local }, true],
    ["unknown adapter type", { adapterType: "plugin_adapter_fixture", aiBinding: binding, environment: local }, true],
    ["sandbox environment, no binding", { adapterType: "claude_local", environment: sandbox }, false],
    ["plugin environment, no binding", { adapterType: "hermes_local", environment: { driver: "plugin", config: {} } }, false],
    ["empty adapter type, even in a sandbox", { adapterType: "", environment: sandbox }, true],
    ["unknown environment driver", { adapterType: "claude_local", aiBinding: binding, environment: { driver: "docker", config: {} } }, true],
    ["ssh with its own key, remote host", { adapterType: "claude_local", environment: sshKeyed("build.example.com") }, false],
    ["ssh with a key secret reference, remote host", { adapterType: "claude_local",
      environment: { driver: "ssh", config: { host: "build.example.com", privateKeySecretRef: { secretId: "secret-1" } } } }, false],
    ["ssh without its own key (H13)", { adapterType: "claude_local", environment: { driver: "ssh", config: { host: "build.example.com", privateKey: null } } }, true],
    ["ssh with a key, 127.0.0.1", { adapterType: "claude_local", environment: sshKeyed("127.0.0.1") }, true],
    ["ssh with a key, localhost.", { adapterType: "claude_local", environment: sshKeyed("localhost.") }, true],
    ["ssh with a key, [::1]", { adapterType: "claude_local", environment: sshKeyed("[::1]:22") }, true],
    ["ssh with a key, ::ffff:127.0.0.1", { adapterType: "claude_local", environment: sshKeyed("::ffff:127.0.0.1") }, true],
    ["ssh with a key, no host", { adapterType: "claude_local", environment: { driver: "ssh", config: { privateKey: "-----BEGIN KEY-----" } } }, true],
  ])("%s", (_name, input, expected) => {
    expect(usesHostAiLogin(input)).toBe(expected);
  });
});

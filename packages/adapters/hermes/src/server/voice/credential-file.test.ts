import { describe, expect, it } from "vitest";
import { AcpRequestError } from "./acp-client.js";
import { renderVoiceCredentialFile, voiceCredentialPromptLine, withoutVoiceStrippedKeys } from "./credential-file.js";
import { isPromptUnavailableError, perSessionPromptMeta, supportsPerSessionPrompt } from "./session-instructions.js";

const input = { bridgeUrl: "http://127.0.0.1:41234", bridgeToken: "bridge-tok", agentId: "a1", companyId: "c1", chatId: "chat-1" };

describe("voice credential file", () => {
  it("sets the five keys only, quoted, and unsets the identity key and scratch keys first", () => {
    const text = renderVoiceCredentialFile(input);
    const lines = text.trim().split("\n");
    expect(lines[1]).toMatch(/^unset .*PAPERCLIP_AGENT_PRIVATE_KEY.*PAPERCLIP_TMPDIR/);
    expect(lines.filter((l) => l.startsWith("export "))).toEqual([
      "export PAPERCLIP_API_URL='http://127.0.0.1:41234/api'",
      "export PAPERCLIP_API_KEY='bridge-tok'",
      "export PAPERCLIP_AGENT_ID='a1'",
      "export PAPERCLIP_COMPANY_ID='c1'",
      "export PAPERCLIP_TASK_ID='chat-1'",
    ]);
  });

  it("refuses a bridge that is not loopback http, and values with control characters", () => {
    expect(() => renderVoiceCredentialFile({ ...input, bridgeUrl: "http://10.0.0.5:4000" })).toThrow(/loopback/);
    expect(() => renderVoiceCredentialFile({ ...input, bridgeUrl: "https://127.0.0.1:4000" })).toThrow(/loopback/);
    expect(() => renderVoiceCredentialFile({ ...input, chatId: "x\nexport EVIL=1" })).toThrow(/control character/);
    expect(() => renderVoiceCredentialFile({ ...input, bridgeToken: "" })).toThrow(/empty/);
  });

  it("quotes a single quote so a value cannot break out of the assignment", () => {
    expect(renderVoiceCredentialFile({ ...input, agentId: "a'; rm -rf /; '" })).toContain(`export PAPERCLIP_AGENT_ID='a'\\''; rm -rf /; '\\'''`);
  });

  it("the prompt line names the file and refuses an unsafe path", () => {
    expect(voiceCredentialPromptLine("/srv/state/cred-1.env")).toContain("`. '/srv/state/cred-1.env' &&`");
    expect(() => voiceCredentialPromptLine("relative/cred.env")).toThrow();
    expect(() => voiceCredentialPromptLine("/srv/it's.env")).toThrow();
  });

  it("strips the identity key and per-run scratch keys from an env", () => {
    expect(
      withoutVoiceStrippedKeys({ PATH: "/bin", PAPERCLIP_AGENT_PRIVATE_KEY: "k", PAPERCLIP_SCRATCH_DIR: "/s", tmpdir: "/s", HERMES_HOME: "/h" }),
    ).toEqual({ PATH: "/bin", HERMES_HOME: "/h" });
  });
});

describe("voice per-session instructions (PAR-15335 contract)", () => {
  it("reads the support only from agentCapabilities._meta, and only `true`", () => {
    expect(supportsPerSessionPrompt({ agentCapabilities: { _meta: { "pib.perSessionSystemPrompt": true } } })).toBe(true);
    for (const result of [
      null,
      {},
      { agentCapabilities: { loadSession: true } },
      { agentCapabilities: { _meta: null } },
      { agentCapabilities: { _meta: { "pib.perSessionSystemPrompt": "true" } } },
      { agentCapabilities: { _meta: { "pib.perSessionSystemPrompt": 1 } } },
    ]) {
      expect(supportsPerSessionPrompt(result)).toBe(false);
    }
  });

  it("builds the _meta and refuses empty or over 1 MiB instructions", () => {
    expect(perSessionPromptMeta("be brief")).toEqual({ "pib.systemPrompt": "be brief" });
    expect(() => perSessionPromptMeta("")).toThrow(/needs the agent instructions/);
    expect(() => perSessionPromptMeta("é".repeat(512 * 1024 + 1))).toThrow(/over 1 MiB/);
  });

  it("knows the fail-closed error only by data.details", () => {
    const unavailable = new AcpRequestError("session/load", -32603, "Internal error", { details: "pib_system_prompt_unavailable: old gateway" });
    expect(isPromptUnavailableError(unavailable)).toBe(true);
    expect(isPromptUnavailableError(new AcpRequestError("session/load", -32603, "Internal error", { details: "not_found" }))).toBe(false);
    expect(isPromptUnavailableError(new AcpRequestError("session/load", "exited", "pib_system_prompt_unavailable"))).toBe(false);
    expect(isPromptUnavailableError(new Error("pib_system_prompt_unavailable"))).toBe(false);
  });
});

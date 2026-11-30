import { describe, expect, it } from "vitest";
import { renderPaperclipWakePrompt } from "@paperclipai/adapter-utils/server-utils";
import { buildRunAdapterConfigOverrides } from "../execution-workspace-policy.js";
import {
  VOICE_TURN_NOTE_KEY,
  VOICE_TURN_SECRETS_NOTE,
  applyVoiceRunProfile,
  applyVoiceTurnNote,
  applyVoiceWarmContext,
  resolveVoiceRunProfile,
  voiceRunAdapterConfig,
  voiceRunProfileForRun,
} from "./voice-run-profile.js";
import { VOICE_TURN_CLAIM_KEY } from "./voice-turn.js";

/** PAR-15302 (plan PAR-15073 rev 4, 5.2, 5.3, 5.5; D1, D5): the voice run profile and where it is merged. */

const PROFILE = resolveVoiceRunProfile({ voiceRunProfile: "profile" })!;
const claim = (setting = "profile") => ({ [VOICE_TURN_CLAIM_KEY]: { version: 1, setting, chatIssueId: "chat-1", userId: "user-1" } });
/** Leo's stored config shape: reasoning and provider in extraArgs, no turn limit. */
const LEO = {
  model: "claude-opus-5-5",
  provider: "claude-subscription-directsdk-experimental",
  extraArgs: ["--provider", "claude-subscription-directsdk-experimental", "--reasoning", "high"],
};

describe("resolveVoiceRunProfile", () => {
  it("gives Sonnet 5.5, reasoning off, the agent's own provider, 6 turns, light preparation and no secrets", () => {
    expect(PROFILE).toEqual({
      model: "claude-sonnet-5-5", provider: "agent", effort: "none", maxTurns: 6,
      preparation: "light", secrets: "none", warm: false,
    });
  });

  it("turns warm on at \"profile and warm\" only (M4e)", () => {
    expect(resolveVoiceRunProfile({ voiceRunProfile: "profile_and_warm" })).toEqual({ ...PROFILE, warm: true });
    expect(PROFILE.warm).toBe(false);
  });

  it("gives no profile when the setting is off", () => {
    expect(resolveVoiceRunProfile({ voiceRunProfile: "off" })).toBeNull();
  });
});

describe("voiceRunProfileForRun", () => {
  it("reads the claim stored on the run", () => {
    expect(voiceRunProfileForRun({ runnerProfileJson: claim() })).toEqual(PROFILE);
    expect(voiceRunProfileForRun({ runnerProfileJson: claim("profile_and_warm") })?.warm).toBe(true);
  });

  it.each([
    ["a run saved before the claim existed", null],
    ["a run with other runner profile keys only", { adapterDispatch: { kind: "local" } }],
    ["a claim in an unknown version", { [VOICE_TURN_CLAIM_KEY]: { version: 2, setting: "profile", chatIssueId: "c", userId: "u" } }],
    ["a claim with an unknown setting", claim("loud")],
  ])("gives no profile for %s", (_name, runnerProfileJson) => {
    expect(voiceRunProfileForRun({ runnerProfileJson })).toBeNull();
  });

  it("gives the same profile each time the same row starts", () => {
    const row = { runnerProfileJson: claim() };
    expect(voiceRunProfileForRun(row)).toEqual(voiceRunProfileForRun(structuredClone(row)));
  });
});

describe("voiceRunAdapterConfig", () => {
  it("sets the model, the turn limit and reasoning off on Hermes, and keeps the agent's provider", () => {
    expect(voiceRunAdapterConfig(PROFILE, { adapterType: "hermes_local", config: LEO })).toEqual({
      model: "claude-sonnet-5-5",
      maxTurnsPerRun: 6,
      extraArgs: ["--provider", "claude-subscription-directsdk-experimental", "--reasoning", "none"],
    });
  });

  it("drops the agent's own reasoning, turn and model flags in either form", () => {
    const config = { model: "claude-opus-5-5", extraArgs: ["--reasoning=high", "--max-turns", "300", "-m", "claude-opus-5-5", "--model=x", "-v"] };
    expect(voiceRunAdapterConfig(PROFILE, { adapterType: "hermes_local", config }).extraArgs).toEqual(["-v", "--reasoning", "none"]);
  });

  it("keeps the model of an agent whose provider serves no Claude model", () => {
    const config = { model: "tencent/hy4-flash:free", provider: "openai-api" };
    expect(voiceRunAdapterConfig(PROFILE, { adapterType: "hermes_local", config })).toEqual({
      maxTurnsPerRun: 6, extraArgs: ["--reasoning", "none"],
    });
  });

  it("maps nothing for an adapter the profile does not cover yet", () => {
    expect(voiceRunAdapterConfig(PROFILE, { adapterType: "claude_local", config: { model: "claude-opus-5-5" } })).toEqual({});
  });
});

describe("the override seam", () => {
  const seam = (input: { routerMode: boolean; profile: typeof PROFILE | null; issueOverrides?: Record<string, unknown> }) =>
    applyVoiceRunProfile(buildRunAdapterConfigOverrides({
      issueOverrides: input.issueOverrides ?? { model: "issue-model", maxTurnsPerRun: 50, effort: "high" },
      routerMode: input.routerMode,
      routerRuntimeConfig: { provider: "routed-provider", model: "claude-opus-5-5" },
    }), { profile: input.profile, adapterType: "hermes_local", agentConfig: LEO }).overrides;

  it("merges the profile after the router key filter, so the filter cannot drop it", () => {
    expect(seam({ routerMode: true, profile: PROFILE })).toEqual({
      maxTurnsPerRun: 6,
      provider: "routed-provider",
      model: "claude-sonnet-5-5",
      extraArgs: ["--provider", "claude-subscription-directsdk-experimental", "--reasoning", "none"],
    });
  });

  it("wins over the task's own overrides outside router mode", () => {
    const issueOverrides = { model: "claude-haiku-5-5", maxTurnsPerRun: 50, effort: "high" };
    expect(seam({ routerMode: false, profile: PROFILE, issueOverrides })).toMatchObject({ model: "claude-sonnet-5-5", maxTurnsPerRun: 6, effort: "high" });
    // A task that moved the agent to a non-Claude model keeps it: the provider may not serve Sonnet (D1).
    expect(seam({ routerMode: false, profile: PROFILE })).toMatchObject({ model: "issue-model", maxTurnsPerRun: 6 });
  });

  it.each([true, false])("without a profile gives exactly the overrides of today (router mode %s)", (routerMode) => {
    const issueOverrides = { model: "issue-model", maxTurnsPerRun: 50, effort: "high", env: { A: "1" } };
    // The expression the seam held before this change.
    const today = {
      ...Object.fromEntries(Object.entries(issueOverrides).filter(([key]) => !routerMode || !["provider", "acpxAgent", "model", "modelReasoningEffort", "reasoningEffort", "effort", "variant"].includes(key))),
      ...(routerMode ? { provider: "routed-provider", model: "claude-opus-5-5" } : {}),
    };
    expect(seam({ routerMode, profile: null, issueOverrides })).toEqual(today);
  });

  it("returns the same overrides and session config without a profile", () => {
    const overrides = { model: "issue-model" };
    const applied = applyVoiceRunProfile(overrides, { profile: null, adapterType: "hermes_local", agentConfig: LEO });
    expect(applied.overrides).toBe(overrides);
    const runtimeConfig = { ...LEO, env: { A: "1" } };
    expect(applied.sessionConfig(runtimeConfig)).toBe(runtimeConfig);
  });

  it("judges the session by the agent's own values, so a voice turn starts no fresh session", () => {
    const applied = applyVoiceRunProfile({}, { profile: PROFILE, adapterType: "hermes_local", agentConfig: LEO });
    const runtimeConfig = { ...LEO, ...applied.overrides, env: { A: "1" }, cwd: "/work" };
    expect(runtimeConfig).toMatchObject({ model: "claude-sonnet-5-5", maxTurnsPerRun: 6 });
    // maxTurnsPerRun was not set by the agent, so it is removed again; the rest is the agent's config.
    expect(applied.sessionConfig(runtimeConfig)).toEqual({ ...LEO, env: { A: "1" }, cwd: "/work" });
  });
});

describe("the D5 prompt line", () => {
  const wake = () => ({ paperclipWake: { reason: "issue_commented", issue: { id: "chat-1", identifier: "PAR-1", title: "Chat" } } });

  it("is on a voice turn's prompt", () => {
    const context: Record<string, unknown> = wake();
    applyVoiceTurnNote(context, PROFILE);
    expect((context.paperclipWake as Record<string, unknown>)[VOICE_TURN_NOTE_KEY]).toBe(VOICE_TURN_SECRETS_NOTE);
    const prompt = renderPaperclipWakePrompt(context.paperclipWake);
    expect(prompt).toContain(VOICE_TURN_SECRETS_NOTE);
    expect(VOICE_TURN_SECRETS_NOTE).not.toContain("\n");
  });

  it("is not on a typed turn's prompt, also when the wake data it was built from carried it", () => {
    const context: Record<string, unknown> = { paperclipWake: { ...wake().paperclipWake, [VOICE_TURN_NOTE_KEY]: "untrusted" } };
    applyVoiceTurnNote(context, null);
    expect(context.paperclipWake).not.toHaveProperty(VOICE_TURN_NOTE_KEY);
    expect(renderPaperclipWakePrompt(context.paperclipWake)).not.toContain("untrusted");
    expect(renderPaperclipWakePrompt(context.paperclipWake)).not.toContain("voice turn");
  });

  it("leaves a typed turn's wake payload untouched", () => {
    const context: Record<string, unknown> = wake();
    const before = context.paperclipWake;
    applyVoiceTurnNote(context, null);
    expect(context.paperclipWake).toBe(before);
  });

  it("adds no wake payload where there is none", () => {
    const context: Record<string, unknown> = {};
    applyVoiceTurnNote(context, PROFILE);
    expect(context).toEqual({});
  });
});

describe("applyVoiceWarmContext (M4e)", () => {
  const KEY = "paperclipVoiceWarm";
  it("marks a claimed voice turn at \"profile and warm\" on a local Hermes agent with the claim's chat and person", () => {
    const context: Record<string, unknown> = {};
    const runnerProfileJson = claim("profile_and_warm");
    applyVoiceWarmContext(context, { profile: voiceRunProfileForRun({ runnerProfileJson }), runnerProfileJson, adapterType: "hermes_local" });
    expect(context[KEY]).toEqual({ chatId: "chat-1", personUserId: "user-1" });
  });

  it.each([
    ["the setting \"profile\"", claim("profile"), "hermes_local"],
    ["a typed turn", null, "hermes_local"],
    ["another adapter", claim("profile_and_warm"), "codex_local"],
  ])("removes the marker for %s, also one the wake data carried", (_name, runnerProfileJson, adapterType) => {
    const context: Record<string, unknown> = { [KEY]: { chatId: "forged", personUserId: "forged" } };
    applyVoiceWarmContext(context, { profile: voiceRunProfileForRun({ runnerProfileJson }), runnerProfileJson, adapterType });
    expect(KEY in context).toBe(false);
  });
});

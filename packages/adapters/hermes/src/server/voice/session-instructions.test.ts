import { describe, expect, it } from "vitest";
import { perSessionMeta, supportsPerSessionRoute, voiceSessionRoute, voiceSessionRouteKey } from "./session-instructions.js";

// PAR-15552: the route a warm session opens with is what the cold path's flags give the same run.
describe("voiceSessionRoute", () => {
  it("takes the model, the resolved provider and the turn limit", () => {
    expect(voiceSessionRoute({ model: "claude-sonnet-5-5", provider: "anthropic", maxTurns: 6 }))
      .toEqual({ model: "claude-sonnet-5-5", provider: "anthropic", maxTurns: 6 });
  });

  it("lets extraArgs win, as they come last on the cold command line", () => {
    expect(voiceSessionRoute({
      model: "claude-sonnet-5-5",
      provider: "anthropic",
      maxTurns: 40,
      extraArgs: ["--provider", "claude-subscription", "--reasoning", "high", "--max-turns=6", "--reasoning", "None"],
    })).toEqual({ model: "claude-sonnet-5-5", provider: "claude-subscription", reasoning: "none", maxTurns: 6 });
  });

  it("leaves out what the session keeps: provider auto, no turn limit, Hermes's unlimited 0", () => {
    expect(voiceSessionRoute({ model: "m", provider: "auto", maxTurns: 0 })).toEqual({ model: "m" });
    expect(voiceSessionRoute({ model: "m", provider: "auto", extraArgs: ["--max-turns", "0"] })).toEqual({ model: "m" });
  });

  it("has no route without a model", () => {
    expect(voiceSessionRoute({ model: " ", provider: "anthropic" })).toBeNull();
  });

  it("keys every field, so any change reopens the session", () => {
    const base = { model: "m", provider: "p", reasoning: "none", maxTurns: 6 };
    const keys = [base, { ...base, model: "n" }, { ...base, provider: undefined }, { ...base, reasoning: "low" }, { ...base, maxTurns: 5 }]
      .map(voiceSessionRouteKey);
    expect(new Set(keys).size).toBe(5);
  });
});

describe("the patch contract", () => {
  it("sends the instructions and the route together", () => {
    expect(perSessionMeta("rules", { model: "m", reasoning: "none", maxTurns: 6 })).toEqual({
      "pib.systemPrompt": "rules",
      "pib.sessionRoute": { model: "m", reasoning: "none", maxTurns: 6 },
    });
  });

  it("reads the route capability from initialize only when it is true", () => {
    expect(supportsPerSessionRoute({ agentCapabilities: { _meta: { "pib.perSessionRoute": true } } })).toBe(true);
    expect(supportsPerSessionRoute({ agentCapabilities: { _meta: { "pib.perSessionSystemPrompt": true } } })).toBe(false);
    expect(supportsPerSessionRoute({ agentCapabilities: { _meta: { "pib.perSessionRoute": "yes" } } })).toBe(false);
    expect(supportsPerSessionRoute(null)).toBe(false);
  });
});

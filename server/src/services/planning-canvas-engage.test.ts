import { randomUUID } from "node:crypto";
import { sanitizePlanningCanvasWordcloudText } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import {
  PlanningCanvasEngageSecretError,
  planningCanvasEngageVoterKey,
  planningCanvasEngageVoterKeyMaterial,
} from "./planning-canvas-engage-secret.js";
import { tallyPlanningCanvasEngage, validatePlanningCanvasEngageAnswer } from "./planning-canvas-engage.js";

/** PAR-21337: voter keys, answer validation and tallies, without a database. */

// Throwaway test values, never a real secret.
const SECRET_A = `unit-test-only-${"x1".repeat(20)}`;
const SECRET_B = `unit-test-only-${"y2".repeat(20)}`;
const options = [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }];

describe("voter keys", () => {
  it("are stable per session and person, differ across sessions, people and secrets, and never contain the user id", () => {
    const k = planningCanvasEngageVoterKeyMaterial(() => SECRET_A);
    const s1 = randomUUID();
    const s2 = randomUUID();
    const user = `user-${randomUUID()}`;
    const key = planningCanvasEngageVoterKey(k, s1, user);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(planningCanvasEngageVoterKey(planningCanvasEngageVoterKeyMaterial(() => SECRET_A), s1, user)).toBe(key);
    expect(planningCanvasEngageVoterKey(k, s2, user)).not.toBe(key);
    expect(planningCanvasEngageVoterKey(k, s1, `${user}x`)).not.toBe(key);
    expect(planningCanvasEngageVoterKey(planningCanvasEngageVoterKeyMaterial(() => SECRET_B), s1, user)).not.toBe(key);
    expect(key).not.toContain(user);
  });

  it.each([
    ["missing", () => undefined],
    ["empty", () => ""],
    ["31 bytes", () => "z".repeat(15) + "q".repeat(16)],
    ["dev default", () => "please-change-this-secret-in-production"],
    ["one repeated character", () => "0".repeat(64)],
    ["read throws", () => { throw new Error("boom"); }],
  ])("fail closed: %s", (_label, read) => {
    expect(() => planningCanvasEngageVoterKeyMaterial(read as () => string | undefined)).toThrow(PlanningCanvasEngageSecretError);
  });

  it("the error says nothing about the secret", () => {
    try {
      planningCanvasEngageVoterKeyMaterial(() => "short-secret-value");
    } catch (error) {
      expect(String(error)).not.toContain("short-secret-value");
    }
  });
});

describe("answer validation against the session", () => {
  it("vote: distinct option keys up to maxVotes", () => {
    const session = { mode: "vote" as const, options, maxVotes: 2, scaleMax: null };
    expect(validatePlanningCanvasEngageAnswer(session, ["a", "b"])).toEqual(["a", "b"]);
    for (const bad of [[], ["a", "a"], ["a", "b", "c"], ["z"], "a"]) expect(() => validatePlanningCanvasEngageAnswer(session, bad)).toThrow();
  });

  it("ranking: a permutation of every option", () => {
    const session = { mode: "ranking" as const, options, maxVotes: null, scaleMax: null };
    expect(validatePlanningCanvasEngageAnswer(session, ["c", "a", "b"])).toEqual(["c", "a", "b"]);
    for (const bad of [["a", "b"], ["a", "b", "b"], ["a", "b", "c", "a"]]) expect(() => validatePlanningCanvasEngageAnswer(session, bad)).toThrow();
  });

  it("wordcloud strips control, bidi and zero-width characters", () => {
    expect(sanitizePlanningCanvasWordcloudText("\u2066a\u2069\u200Bb\u0000c\u00ADd\uFEFF\n e ")).toBe("ab cd e");
    const session = { mode: "wordcloud" as const, options: [], maxVotes: null, scaleMax: null };
    expect(validatePlanningCanvasEngageAnswer(session, "\u202Ehi")).toBe("hi");
  });
});

describe("tallies", () => {
  it("Borda: first place n-1 points, last 0, sorted by points", () => {
    const tally = tallyPlanningCanvasEngage({ mode: "ranking", options, scaleMax: null }, [["a", "b", "c"], ["b", "a", "c"], ["b", "c", "a"]]);
    expect(tally).toEqual({ mode: "ranking", points: [{ id: "b", points: 5 }, { id: "a", points: 3 }, { id: "c", points: 1 }] });
  });

  it("word frequency is case-insensitive and keeps the top 100", () => {
    const words = [...Array.from({ length: 120 }, (_, i) => `w${i}`), "Go", "go", "GO"];
    const tally = tallyPlanningCanvasEngage({ mode: "wordcloud", options: [], scaleMax: null }, words);
    expect(tally.mode === "wordcloud" && tally.terms.length).toBe(100);
    expect(tally.mode === "wordcloud" && tally.terms[0]).toEqual({ text: "go", count: 3 });
  });

  it("scale: counts per value and the average", () => {
    expect(tallyPlanningCanvasEngage({ mode: "scale", options: [], scaleMax: 3 }, [1, 3, 3])).toEqual({
      mode: "scale", counts: [{ value: 1, count: 1 }, { value: 2, count: 0 }, { value: 3, count: 2 }], average: 2.33,
    });
  });
});

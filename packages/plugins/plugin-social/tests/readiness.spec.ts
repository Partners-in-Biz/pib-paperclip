/** PAR-17962 T1: the missing steps of a planned post (Q&A 9) and the escalation tiers. */
import { describe, expect, it } from "vitest";
import { escalationTier, firstLineOf, inlineText, missingSteps, NOT_SCHEDULED, oneLine, tiersReached, type ReadinessFacts } from "../src/readiness.js";

const ready: ReadinessFacts = { destinationCount: 1, destinationProblems: [], mediaProblems: [], missingStages: [] };
const steps = (status: string, facts: Partial<ReadinessFacts> = {}) => missingSteps({ status }, { ...ready, ...facts }).map((s) => s.step);

describe("missingSteps", () => {
  it("destination: none attached", () => {
    expect(steps("approved", { destinationCount: 0 })).toEqual(["destination", "schedule"]);
  });

  it("destination: an attached account is disconnected or needs reconnecting", () => {
    const out = missingSteps({ status: "approved" }, { ...ready, destinationProblems: ["Facebook (PIB) needs to be reconnected"] });
    expect(out[0]).toEqual({ step: "destination", detail: "Facebook (PIB) needs to be reconnected" });
  });

  it("media: a platform needs media the post does not have", () => {
    expect(steps("approved", { mediaProblems: ["Instagram (@pib) needs an image or a video"] })).toEqual(["media", "schedule"]);
  });

  it("review: a draft", () => {
    expect(steps("draft")).toEqual(["review"]);
  });

  it("approval: in review, naming the sign-offs still missing", () => {
    const [step] = missingSteps({ status: "review" }, { ...ready, missingStages: ["owner", "client"] });
    expect(step).toEqual({ step: "approval", detail: "In review, waiting for a team member's approval and the client's approval." });
  });

  it("schedule: approved, not scheduled", () => {
    expect(steps("approved")).toEqual(["schedule"]);
  });

  it("lists every step that applies, in order: destination, media, review", () => {
    expect(steps("draft", { destinationCount: 0, mediaProblems: ["Instagram needs an image or a video"] })).toEqual(["destination", "media", "review"]);
    expect(steps("review", { destinationProblems: ["X (pib) is disconnected"], mediaProblems: ["TikTok needs exactly one video"] })).toEqual(["destination", "media", "approval"]);
  });

  it("a scheduled, published or failed post has nothing missing", () => {
    expect(steps("scheduled")).toEqual([]);
    for (const status of ["publishing", "published", "partially_published", "failed"]) expect(steps(status, { destinationCount: 0 })).toEqual([]);
    expect([...NOT_SCHEDULED].sort()).toEqual(["approved", "draft", "review"]);
  });
});

describe("missingSteps: stored scheduled with no destination (PAR-22500)", () => {
  it("asks for a destination and nothing else", () => {
    expect(steps("scheduled", { destinationCount: 0 })).toEqual(["destination"]);
  });
});

describe("escalationTier", () => {
  it("72 h creator, 24 h PiB, 12 h Peet; nothing outside (0, 72]", () => {
    expect(escalationTier(72)).toBe(72);
    expect(escalationTier(70)).toBe(72);
    expect(escalationTier(24.01)).toBe(72);
    expect(escalationTier(24)).toBe(24);
    expect(escalationTier(23)).toBe(24);
    expect(escalationTier(12)).toBe(12);
    expect(escalationTier(11)).toBe(12);
    expect(escalationTier(0.1)).toBe(12);
    for (const h of [0, -1, 72.01, Number.NaN]) expect(escalationTier(h)).toBeNull();
  });

  it("a post first seen inside a lower tier has reached every tier above it", () => {
    expect(tiersReached(70)).toEqual([72]);
    expect(tiersReached(23)).toEqual([72, 24]);
    expect(tiersReached(11)).toEqual([72, 24, 12]);
    expect(tiersReached(-2)).toEqual([]);
  });
});

describe("oneLine and inlineText (external text in an issue, rule PAR-8137)", () => {
  it("no line break of any kind, no control character, no backtick", () => {
    expect(oneLine("a\rb\nc\r\nd\u2028e\u2029f\u0085g\u000bh\u0000i`j")).toBe("a b c d e f g h i'j");
    expect(inlineText("x\r# Missing steps\n```")).toBe("`x # Missing steps '''`");
    expect(inlineText("  ")).toBe("`(empty)`");
    expect(oneLine("y".repeat(300), 280)).toHaveLength(280);
  });

  it("firstLineOf splits on a lone carriage return and U+2028 too", () => {
    expect(firstLineOf("first\rsecond")).toBe("first");
    expect(firstLineOf("first\u2028second")).toBe("first");
    expect(firstLineOf("`tick`\nnext")).toBe("'tick'");
  });
});

describe("firstLineOf", () => {
  it("the first non-empty line, clipped", () => {
    expect(firstLineOf("\n  Launch day.  \nSecond line")).toBe("Launch day.");
    expect(firstLineOf("x".repeat(100), 80)).toHaveLength(80);
  });
});

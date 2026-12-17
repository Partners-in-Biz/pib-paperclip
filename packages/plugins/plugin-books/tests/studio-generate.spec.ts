import { describe, expect, it } from "vitest";
import { composePrompt, generateErrorText, makeRequestIds } from "../src/ui/StudioGeneratePanel.js";

const coded = (code: string, message = "m") => Object.assign(new Error(message), { code });

describe("composePrompt", () => {
  it("adds style notes and voice guide only when written", () => {
    expect(composePrompt("Cover.", { styleNotes: " dark ", voiceGuide: "" })).toBe("Cover.\n\nPen name style notes: dark");
    expect(composePrompt("Cover.", { styleNotes: "a", voiceGuide: "b" })).toContain("Pen name voice and tone: b");
    expect(composePrompt("Cover.")).toBe("Cover.");
  });
});

describe("makeRequestIds", () => {
  it("reuses one id on every retry of a confirm and makes a new one only after reset", () => {
    let n = 0;
    const ids = makeRequestIds(() => `id${++n}`);
    expect([ids.forConfirm(), ids.forConfirm(), ids.forConfirm()]).toEqual(["id1", "id1", "id1"]);
    ids.reset();
    expect(ids.forConfirm()).toBe("id2");
  });
});

describe("generateErrorText", () => {
  it("says Studio is still working on a timeout, not that it is off", () => {
    const t = generateErrorText(coded("no_ack", "Studio is still working on it. Press Refresh in a moment."));
    expect(t).toMatch(/still working/);
    expect(t).toMatch(/Refresh/);
    expect(t).not.toMatch(/switched off|is off/);
  });
  it("an estimate timeout says nothing was charged, not the Confirm text", () => {
    const t = generateErrorText(coded("no_ack"), "estimate");
    expect(t).toMatch(/Nothing was charged/);
    expect(t).not.toMatch(/Confirm again/);
  });
  it("has its own message for each typed failure", () => {
    const codes = ["no_ack", "cap_exceeded", "estimate_changed", "wrong_client", "forbidden", "viewer", "restricted", "restriction_unknown", "STUDIO_GENERATE_OFF", "STUDIO_PERSON_ONLY", "not_found"];
    const texts = codes.map((c) => generateErrorText(coded(c, "x")));
    expect(new Set(texts.filter((_, i) => codes[i] !== "viewer")).size).toBe(codes.length - 1);
    expect(generateErrorText(coded("estimate_changed"))).toMatch(/Estimate again/);
    expect(generateErrorText(coded("failed", "Studio couldn't answer."))).toBe("Studio couldn't answer.");
  });
});

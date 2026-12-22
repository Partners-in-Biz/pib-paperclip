import { describe, expect, it } from "vitest";
import { DEFAULT_MEDIA_RULE, CREATIVE_PASS_SCORE, REVIEWER_TONE_CAP, scoreCreative, type CreativeRubricInput } from "../src/index.js";

const good: CreativeRubricInput = {
  platform: "linkedin",
  text: "Why do most invoices arrive late?\nWe fixed ours in a week.\nBook a call with us today.",
  media: [{ altText: "A chart of days to payment falling from 40 to 12" }],
  landingUrl: "https://partnersinbiz.online/book",
};

describe("scoreCreative", () => {
  it("passes at exactly 80 with tone unscored", () => {
    const r = scoreCreative(good);
    expect(r.parts).toEqual({ hook: 20, clarity: 20, brand: 10, cta: 15, format: 15 });
    expect(r.score).toBe(80);
    expect(r.pass).toBe(true);
    expect(r.notes.join(" ")).toContain("Tone is not scored");
  });

  it("fails at 79", () => {
    const r = scoreCreative({ ...good, tone: { score: 9, source: "reviewer", reason: "Reads a little stiff." } });
    expect(r.score).toBe(79);
    expect(r.pass).toBe(false);
    expect(CREATIVE_PASS_SCORE).toBe(80);
  });

  it("fails on a blocker even at 95", () => {
    const r = scoreCreative({ ...good, tone: { score: 20, source: "reviewer", reason: "On brand." }, bannedWords: ["invoices"] });
    expect(r.blockers[0]?.rule).toBe("banned_word");
    expect(r.score).toBeGreaterThanOrEqual(80);
    expect(r.pass).toBe(false);
  });

  it("allows a reviewer's tone/craft score up to 20 with a reason", () => {
    const high = scoreCreative({ ...good, tone: { score: 20, source: "reviewer", reason: "Warm, specific and on brand." } });
    expect(high.parts.brand).toBe(REVIEWER_TONE_CAP);
    expect(REVIEWER_TONE_CAP).toBe(20);
    expect(high.score).toBe(90);
    expect(scoreCreative({ ...good, tone: { score: 20, source: "reviewer" } }).parts.brand).toBe(10);
  });

  it("does not let a self-awarded tone raise the score", () => {
    expect(scoreCreative({ ...good, tone: { score: 20, source: "self", reason: "Great." } }).parts.brand).toBe(10);
  });

  it("takes 5 off clarity for filler/hedges, but does not penalise story sentence length or semicolons", () => {
    const r = scoreCreative({ ...good, text: `${good.text} We might utilize it.` });
    expect(r.writing.length).toBe(2);
    expect(r.parts.clarity).toBe(10);

    const story = scoreCreative({
      ...good,
      text: "Why do most invoices arrive late?\nLast month a Cape Town supplier waited forty-two days for one signed PO; we cut that to three days without adding headcount or chasing a single spreadsheet.\nBook a call with us today.",
    });
    expect(story.writing.some((f) => f.rule === "long-sentence")).toBe(true);
    expect(story.writing.some((f) => f.rule === "semicolon")).toBe(true);
    expect(story.parts.clarity).toBe(20);
  });

  it("scores a long or hookless first line low", () => {
    const r = scoreCreative({ ...good, text: "Our team of experienced people is very happy to tell you about the new service we have built.\nBook a call." });
    expect(r.parts.hook).toBe(0);
  });

  it("scores the ask: none is 0, two is 5", () => {
    expect(scoreCreative({ ...good, text: "Why do invoices arrive late?" }).parts.cta).toBe(0);
    expect(scoreCreative({ ...good, text: "Why do invoices arrive late?\nBook a call with us and follow us." }).parts.cta).toBe(5);
  });

  it("counts \"get your/a/the\" only where it opens a line or sentence (PAR-22736)", () => {
    const caption = [
      "98% retention. That is the number we are proudest of on Athleet.",
      "",
      "Athleet is the platform we built for sports clubs. It now manages 500+ athletes across South Africa, and people stay.",
      "",
      "Book a 20-minute call and you get a written plan with scope and timeline within three working days: https://partnersinbiz.online/book-a-call?utm_source=linkedin&utm_medium=social&utm_campaign=jan-2027&utm_content=athleet-carousel",
      "",
      "#SportsTech #WebApp #SouthAfrica #SoftwareDevelopment #PartnersInBiz",
    ].join("\n");
    const r = scoreCreative({ ...good, text: caption });
    expect(r.parts.cta).toBe(15);
    expect(r.notes.join(" ")).not.toContain("asks");

    const cta = (line: string) => scoreCreative({ ...good, text: line }).parts.cta;
    for (const ask of ["Get your free guide", "Ready? Get a quote", "👉 Get the checklist"]) expect(cta(ask), ask).toBe(15);
    for (const description of ["you get a written plan", "Clubs get the dashboard"]) expect(cta(description), description).toBe(0);
  });

  it("checks alt text, the platform limit and an https landing page", () => {
    expect(scoreCreative({ ...good, media: [{ altText: " " }] }).parts.format).toBe(10);
    expect(scoreCreative({ ...good, platform: "x" , text: `${good.text} ${"a".repeat(300)}` }).parts.format).toBe(10);
    expect(scoreCreative({ ...good, landingUrl: "http://example.com" }).parts.format).toBe(10);
    expect(scoreCreative({ ...good, landingUrl: "not a url" }).parts.format).toBe(10);
  });

  it("blocks a claim with no approved wording, and allows an approved one", () => {
    const claimTerms = [{ re: /\bguarantee(d|s)?\b/i, why: "a guarantee" }];
    const text = "Why do invoices arrive late?\nWe guarantee payment in 7 days.\nBook a call.";
    const blocked = scoreCreative({ ...good, text, claimTerms });
    expect(blocked.blockers[0]?.rule).toBe("claim_unapproved");
    expect(blocked.pass).toBe(false);
    const ok = scoreCreative({ ...good, text, claimTerms, approvedFacts: ["We guarantee payment in 7 days, in writing."] });
    expect(ok.blockers).toEqual([]);
  });

  describe("media rule", () => {
    const bare = { ...good, media: [] };
    const block = { ...DEFAULT_MEDIA_RULE, enforce: "block" as const };
    const running = { id: "e1", status: "running", hypothesisType: "media", minPerArm: 3, noMediaPosts: 1 };

    it("does nothing without a rule", () => {
      expect(scoreCreative(bare).blockers).toEqual([]);
    });
    it("warns, never blocks, under enforce: advise", () => {
      const r = scoreCreative({ ...bare, mediaRule: DEFAULT_MEDIA_RULE });
      expect(r.blockers).toEqual([]);
      expect(r.notes.join(" ")).toContain("need one image or a video");
      expect(r.pass).toBe(true);
    });
    it("blocks media_required under enforce: block", () => {
      const r = scoreCreative({ ...bare, mediaRule: block });
      expect(r.blockers.map((b) => b.rule)).toEqual(["media_required"]);
      expect(r.pass).toBe(false);
    });
    it("lets a text-native post and an X post go without media", () => {
      expect(scoreCreative({ ...bare, mediaRule: block, textNative: true }).blockers).toEqual([]);
      expect(scoreCreative({ ...bare, platform: "x", mediaRule: block }).blockers).toEqual([]);
    });
    it("does not count a video over 30 seconds", () => {
      const r = scoreCreative({ ...bare, mediaRule: block, media: [{ kind: "video", durationSec: 45, altText: "A clip" }] });
      expect(r.blockers.map((b) => b.rule)).toEqual(["media_required"]);
    });
    it("blocks alt_text_missing under enforce: block", () => {
      const r = scoreCreative({ ...good, mediaRule: block, media: [{ altText: " " }] });
      expect(r.blockers.map((b) => b.rule)).toEqual(["alt_text_missing"]);
    });
    it("exempts only a no_media post in a running media experiment", () => {
      const tagged = { ...bare, mediaRule: block, experimentId: "e1", arm: "no_media" };
      expect(scoreCreative({ ...tagged, experiment: running }).blockers).toEqual([]);
      expect(scoreCreative({ ...tagged, experiment: { ...running, hypothesisType: "hook" } }).blockers).toHaveLength(1);
      expect(scoreCreative({ ...tagged, experiment: null }).blockers).toHaveLength(1);
      expect(scoreCreative({ ...tagged, experiment: { ...running, noMediaPosts: 4 } }).blockers).toHaveLength(1);
    });
  });
});

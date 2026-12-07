/** PAR-16197 T3: similarity and local-proof engines (pure), plus the calibration pairs of real SA service x city pages. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REFUSE_SIMILARITY, WARN_SIMILARITY, closestSibling, jaccard, shingles, similarity } from "../src/engine/similarity.js";
import { countLocalProof, parseLocalProof } from "../src/engine/local-proof.js";
import { htmlToText } from "../src/engine/claims.js";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/city-pages/${name}`, import.meta.url), "utf8").split("\n---\n")[1]!;

const TEMPLATE = (city: string) =>
  `<h2>Electrician in ${city}</h2><p>Our qualified electricians cover every suburb of ${city} and fix tripping breakers, dead plugs and faulty lights quickly. We test each circuit, find the real fault and explain it in plain language before any work starts. Call us today for a booked visit anywhere in ${city}.</p>`;

describe("similarity", () => {
  it("scores a city-swapped pair as the same page once the names are masked", () => {
    expect(similarity(htmlToText(TEMPLATE("Sandton")), htmlToText(TEMPLATE("Randburg")), ["Sandton", "Randburg"])).toBe(1);
    expect(similarity(htmlToText(TEMPLATE("Sandton")), htmlToText(TEMPLATE("Randburg")), ["Sandton", "Randburg"])).toBeGreaterThanOrEqual(REFUSE_SIMILARITY);
  });

  it("without the mask the swap still scores high but below 1 (the mask is what removes the place name)", () => {
    const raw = similarity(htmlToText(TEMPLATE("Sandton")), htmlToText(TEMPLATE("Randburg")), []);
    expect(raw).toBeLessThan(1);
  });

  it("masks a multi-word name whole, longest first", () => {
    expect(similarity("we serve Pretoria East every day of the week ok", "we serve Pretoria North every day of the week ok", ["Pretoria East", "Pretoria North"])).toBe(1);
  });

  it("scores two different pages near zero", () => {
    expect(similarity("alpha beta gamma delta epsilon zeta eta theta", "one two three four five six seven eight", [])).toBe(0);
  });

  it("handles empty and short texts without dividing by zero", () => {
    expect(jaccard(new Set(), new Set())).toBe(0);
    expect(similarity("", "", [])).toBe(0);
    expect(shingles(["a", "b"]).size).toBe(1);
  });

  it("names the closest sibling", () => {
    const sibs = [
      { pageUrl: "https://x.co.za/a", text: "completely different words about gate motors and fences in the area" },
      { pageUrl: "https://x.co.za/b", text: htmlToText(TEMPLATE("Randburg")) },
    ];
    expect(closestSibling(htmlToText(TEMPLATE("Sandton")), sibs, ["Sandton", "Randburg"])).toEqual({ pageUrl: "https://x.co.za/b", score: 1 });
    expect(closestSibling("x", [], [])).toBeNull();
  });

  it("calibration: a genuinely distinct real pair (one business, two cities) is far under the warning line", () => {
    // Source URLs are in the fixture headers. Text only, 2 kB each.
    const score = similarity(fixture("mthombeni-pretoria.txt"), fixture("mthombeni-johannesburg.txt"), ["Pretoria", "Johannesburg", "Joburg"]);
    expect(score).toBeLessThan(WARN_SIMILARITY);
    console.info(`calibration distinct pair (mthombenielectrical.co.za pretoria vs johannesburg): ${score}`);
  });

  it("calibration: a templated real pair (same layout, suburb lists swapped) is near, but under, the warning line at 2 kB", () => {
    const score = similarity(fixture("inc-pretoria.txt"), fixture("inc-centurion.txt"), ["Pretoria", "Centurion"]);
    expect(score).toBeGreaterThan(0.3);
    expect(score).toBeLessThan(REFUSE_SIMILARITY);
    console.info(`calibration templated pair (incunlimited.co.za pretoria vs centurion): ${score}`);
  });
});

describe("local proof", () => {
  const page = htmlToText(
    "<p>We work along Rivonia Road and Katherine Street. Near the Sandton City mall and Nelson Mandela Square. Over 4,200 homes in the suburb are on older wiring. Visit us at 12 Maude Street, Sandton. From the M1 take the Grayston exit and turn left.</p>",
  );
  const proof = parseLocalProof({
    roads: ["Rivonia Road", "Katherine Street"],
    landmarks: ["Sandton City"],
    stats: ["Over 4,200 homes in the suburb are on older wiring"],
    address: "12 Maude Street, Sandton",
    directions: "From the M1 take the Grayston exit and turn left",
  });

  it("counts five kinds present on this page only", () => {
    const r = countLocalProof(proof, page, [htmlToText("<p>Generic text for another city.</p>")], []);
    expect(r.kinds).toBe(5);
    expect(r.notCounted).toEqual([]);
  });

  it("counts 3 of 5 and not 2 of 5", () => {
    const three = countLocalProof({ ...proof, address: "", directions: "" }, page, [], []);
    expect(three.kinds).toBe(3);
    const two = countLocalProof({ ...proof, stats: [], address: "", directions: "" }, page, [], []);
    expect(two.kinds).toBe(2);
  });

  it("does not count proof that is also on a sibling", () => {
    const r = countLocalProof(proof, page, [htmlToText("<p>We also work along Rivonia Road in the next suburb.</p>")], []);
    expect(r.counted.roads).toEqual(["Katherine Street"]);
    expect(r.notCounted.find((n) => n.text === "Rivonia Road")?.why).toMatch(/sibling/);
    const sibling = countLocalProof({ ...proof, roads: ["Rivonia Road"] }, page, [htmlToText("<p>Rivonia Road is on our list.</p>")], []);
    expect(sibling.counted.roads).toBeUndefined();
  });

  it("does not count a string that is not in this page's text", () => {
    const r = countLocalProof({ ...proof, landmarks: ["Gold Reef City"] }, page, [], []);
    expect(r.counted.landmarks).toBeUndefined();
    expect(r.notCounted.find((n) => n.text === "Gold Reef City")?.why).toMatch(/not in this page/);
  });

  it("does not count a stat without a number or whose sentence fails the claims rule", () => {
    const noNumber = countLocalProof({ ...proof, stats: ["older wiring"] }, page, [], []);
    expect(noNumber.counted.stats).toBeUndefined();
    expect(noNumber.notCounted.find((n) => n.kind === "stats")?.why).toMatch(/number/);
    const claimText = htmlToText("<p>We guarantee a 100% refund on 3 jobs in the suburb.</p>");
    const claim = countLocalProof(parseLocalProof({ stats: ["a 100% refund on 3 jobs"] }), claimText, [], []);
    expect(claim.counted.stats).toBeUndefined();
    expect(claim.notCounted[0]?.why).toMatch(/claims rule/);
    // The same stat counts when the fact sheet approves the wording.
    const approved = countLocalProof(parseLocalProof({ stats: ["a 100% refund on 3 jobs"] }), claimText, [], [{ kind: "say", text: "We guarantee a 100% refund on 3 jobs in the suburb." }]);
    expect(approved.counted.stats).toHaveLength(1);
  });

  it("parseLocalProof drops non-strings and caps lists", () => {
    const p = parseLocalProof({ roads: ["a", 3, null, ...Array.from({ length: 30 }, (_, i) => `r${i}`)], address: 5, directions: " d " });
    expect(p.roads).toHaveLength(10);
    expect(p.address).toBe("");
    expect(p.directions).toBe("d");
    expect(parseLocalProof(null)).toEqual({ roads: [], landmarks: [], stats: [], address: "", directions: "" });
  });
});

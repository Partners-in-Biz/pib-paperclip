import { describe, expect, it } from "vitest";
import { normalizeKit } from "../src/video-edit/brand-kits.js";
import { appliable, applyAnswer, emptyForm, formProblem, formToKit, kitToForm, kitView, partFlags, scopeParam } from "../src/ui/video-brand-kit.js";

describe("video brand kit form", () => {
  it("an empty form saves an empty kit the worker accepts", () => {
    const kit = normalizeKit(formToKit(emptyForm()));
    expect(kit).toMatchObject({ name: null, logo: null, font: null, colors: { primary: null, secondary: null, accent: null } });
  });

  it("round-trips a full kit through the form and the worker's check", () => {
    const stored = { name: "Acme", handle: "@acme", cta: "Book now", font: "serif", captionStyle: "bold", look: "warm", logoCorner: "top-left", colors: { primary: "#112233", secondary: null, accent: "#aabbcc" }, logo: { assetId: "a1", version: 2 }, intro: null, outro: { assetId: "v1", version: 1 } };
    const form = kitToForm(stored as never);
    expect(form).toMatchObject({ name: "Acme", primary: "#112233", secondary: "", logo: { assetId: "a1", version: 2 } });
    expect(normalizeKit(formToKit(form))).toMatchObject({ ...stored });
  });

  it("trims boxes and turns blanks into cleared fields", () => {
    expect(formToKit({ ...emptyForm(), name: "  Acme ", cta: "   " })).toMatchObject({ name: "Acme", cta: null });
  });

  it("names a bad colour before saving", () => {
    expect(formProblem({ ...emptyForm(), accent: "red" })).toMatch(/Accent colour/);
    expect(formProblem({ ...emptyForm(), accent: "#AbCdEf" })).toBeNull();
  });

  it("reads only a real answer", () => {
    expect(kitView(null)).toBeNull();
    expect(kitView({ scope: "own" })).toBeNull();
    expect(kitView({ scope: "own", kit: {}, stored: null })).toMatchObject({ prefilled: [] });
  });

  it("scope param is own or kind:id", () => {
    expect(scopeParam(null)).toBe("own");
    expect(scopeParam({ kind: "company", id: "acme" })).toBe("company:acme");
  });
});

describe("apply brand kit", () => {
  it("lists the parts the kit has, in the worker's order", () => {
    expect(appliable({ outro: { assetId: "v", version: 1 }, logo: { assetId: "a", version: 1 }, colors: { primary: "#112233", secondary: null, accent: null }, look: "warm" } as never)).toEqual(["logo", "outro", "text", "look"]);
    expect(appliable(null)).toEqual([]);
  });

  it("sends a flag for every available part, true only when ticked", () => {
    expect(partFlags(["logo", "look"], new Set(["look"]))).toEqual({ logo: false, look: true });
  });

  it("reads the worker's answer and drops unknown parts", () => {
    expect(applyAnswer({ ops: [{ op: "x" }], undo: [{ op: "y" }], brandKit: { applied: ["logo", "bogus"] } })).toEqual({ ops: [{ op: "x" }], undo: [{ op: "y" }], applied: ["logo"] });
    expect(applyAnswer({ ops: [] })).toBeNull();
  });
});
